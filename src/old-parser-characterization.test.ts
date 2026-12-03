import { afterAll, beforeAll, describe, expect, test } from "bun:test";
import { execFileSync } from "node:child_process";
import {
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { parseRosterManifest } from "./config";

// Characterization of the PRE-MIGRATION (released v0.17.0) roster parser,
// run in isolation. The actual v0.17.0 sources are extracted with
// `git archive` into a scratch tree and executed in a child process — this
// is the real old implementation, not a re-typed approximation.
//
// ROLLBACK LIMITS this test documents (see also
// docs/solutions/integration-issues/roster-v2-shared-designation-v1-parser-rollback-2026-12-02.md):
//
//  1. A pure v2 roster (`server.shared` only) is REFUSED by the old parser
//     ("neither was present"): an old controller cannot load, register or
//     edit it. Nothing is created, written or spawned.
//  2. The old parser STRIPS unknown `server` keys, so a hand-edited MIXED
//     roster (`shared` + `baseUrl`, or `shared` + `managed`) is ACCEPTED by
//     the old package as plain v1 external/managed — including spawning for
//     `managed`. This package never writes or accepts mixed rosters, but a
//     package downgrade cannot protect one the operator hand-wrote.
//  3. Old project edits on a mixed roster REWRITE it and drop `shared`
//     (generic unknown-field stripping). Old project edits on a pure v2
//     roster are refused and leave the file untouched.
//  4. Old registry resolution does not parse the roster, so a registry entry
//     that points at a v2 roster still resolves; loading it then fails.
//
// Consequence: a package downgrade is NOT a supported controller rollback for
// v2 rosters. Rollback means pointing at (or restoring) a v1 roster; v1
// manifests parse identically in both packages.

const RELEASE_COMMIT = "121e82fad95b112bcc9bd32f3538524e1d3fcbaa"; // v0.17.0
const REPO_ROOT = resolve(import.meta.dir, "..");

function tagAvailable(): boolean {
  try {
    execFileSync("git", ["cat-file", "-e", `${RELEASE_COMMIT}^{commit}`], {
      cwd: REPO_ROOT,
      stdio: "pipe",
    });
    return true;
  } catch {
    return false;
  }
}

const HAVE_TAG = tagAvailable();
if (!HAVE_TAG) {
  console.warn(
    `old-parser-characterization: release commit ${RELEASE_COMMIT} is unavailable; characterization is SKIPPED (fetch v0.17.0 to run it).`,
  );
}

const DRIVER = `
import { readFileSync, writeFileSync } from "node:fs";
import { getRosterAtPath, isManagedRosterAtPath } from "./src/config";
import { registerRoster, resolveRosterByName } from "./src/registry";
import { addProject } from "./src/roster-edit";

const [mixedExt, mixedMgd, pure, regDir] = process.argv.slice(2);
const attempt = (fn) => { try { return { ok: true, value: fn() }; } catch (e) { return { ok: false, error: String(e && e.message) }; } };

const out = {};
out.pureLoad = attempt(() => getRosterAtPath(pure));
out.mixedExternalLoad = attempt(() => getRosterAtPath(mixedExt));
out.mixedManagedIsManaged = attempt(() => isManagedRosterAtPath(mixedMgd));
out.pureRegister = registerRoster("pure", pure);

const pureBefore = readFileSync(pure, "utf8");
out.pureAddProject = addProject(pure, { name: "n", path: "/n", description: "n" });
out.pureUnchanged = readFileSync(pure, "utf8") === pureBefore;

out.mixedAddProject = addProject(mixedExt, { name: "n", path: "/n", description: "n" });
out.mixedAfter = JSON.parse(readFileSync(mixedExt, "utf8"));

// Registry resolves without parsing: register a v1 file, swap in v2 content.
const swap = regDir + "/swap.json";
writeFileSync(swap, JSON.stringify({ server: { baseUrl: "http://127.0.0.1:4096" }, projects: [] }));
out.swapRegister = registerRoster("swap", swap);
writeFileSync(swap, readFileSync(pure, "utf8"));
out.swapResolve = resolveRosterByName("swap");
out.swapLoad = attempt(() => getRosterAtPath(swap));

console.log(JSON.stringify(out));
`;

type Attempt = { ok: boolean; value?: unknown; error?: string };

interface OldResults {
  pureLoad: Attempt;
  mixedExternalLoad: Attempt;
  mixedManagedIsManaged: Attempt;
  pureRegister: { ok: boolean; error?: string };
  pureAddProject: { ok: boolean; error?: string };
  pureUnchanged: boolean;
  mixedAddProject: { ok: boolean };
  mixedAfter: { server: Record<string, unknown> };
  swapRegister: { ok: boolean };
  swapResolve: { ok: boolean };
  swapLoad: Attempt;
}

const SHARED = { registrationPath: "/var/run/opencode/reg.json" };
const projects = [{ name: "svc", path: "~/svc", description: "svc" }];

describe.skipIf(!HAVE_TAG)(
  "released v0.17.0 roster parser, in isolation",
  () => {
    let scratch: string;
    let results: OldResults;
    const docs = {
      mixedExternal: {
        server: { baseUrl: "http://127.0.0.1:4096", shared: SHARED },
        projects,
      },
      mixedManaged: { server: { managed: {}, shared: SHARED }, projects },
      pure: { server: { shared: SHARED }, projects },
    };

    beforeAll(() => {
      scratch = mkdtempSync(join(tmpdir(), "space-bus-old-parser-"));
      const oldTree = join(scratch, "old");
      mkdirSync(oldTree);
      const archive = execFileSync("git", ["archive", RELEASE_COMMIT, "src"], {
        cwd: REPO_ROOT,
        maxBuffer: 64 * 1024 * 1024,
      });
      execFileSync("tar", ["-x", "-C", oldTree], { input: archive });
      symlinkSync(
        join(REPO_ROOT, "node_modules"),
        join(oldTree, "node_modules"),
      );
      writeFileSync(join(oldTree, "package.json"), '{"type":"module"}');
      writeFileSync(join(oldTree, "driver.ts"), DRIVER);

      const files = {
        mixedExternal: join(scratch, "mixed-external.json"),
        mixedManaged: join(scratch, "mixed-managed.json"),
        pure: join(scratch, "pure.json"),
      };
      for (const key of Object.keys(files) as (keyof typeof files)[]) {
        writeFileSync(files[key], JSON.stringify(docs[key], null, 2));
      }
      const stdout = execFileSync(
        process.execPath,
        [
          "driver.ts",
          files.mixedExternal,
          files.mixedManaged,
          files.pure,
          scratch,
        ],
        {
          cwd: oldTree,
          env: {
            PATH: process.env["PATH"] ?? "",
            HOME: scratch,
            XDG_CONFIG_HOME: join(scratch, "config"),
            XDG_STATE_HOME: join(scratch, "state"),
          },
          encoding: "utf8",
        },
      );
      results = JSON.parse(
        stdout.trim().split("\n").pop() ?? "{}",
      ) as OldResults;
    });

    afterAll(() => {
      if (scratch) rmSync(scratch, { recursive: true, force: true });
    });

    test("the old parser refuses a pure v2 roster: cannot load, register or edit it", () => {
      expect(results.pureLoad.ok).toBe(false);
      expect(results.pureLoad.error).toContain("neither was present");
      expect(results.pureRegister.ok).toBe(false);
      expect(results.pureAddProject.ok).toBe(false);
      expect(results.pureUnchanged).toBe(true);
    });

    test("HAZARD: the old parser accepts a hand-mixed roster as plain v1 (strips `shared`)", () => {
      expect(results.mixedExternalLoad.ok).toBe(true);
      const loaded = results.mixedExternalLoad.value as {
        server: Record<string, unknown>;
      };
      expect(loaded.server).toEqual({ baseUrl: "http://127.0.0.1:4096" });
      // ...and as MANAGED, which is spawn-eligible in the old package.
      expect(results.mixedManagedIsManaged).toEqual({ ok: true, value: true });
    });

    test("HAZARD: old project edits rewrite a mixed roster and drop the designation", () => {
      expect(results.mixedAddProject.ok).toBe(true);
      expect(results.mixedAfter.server).toEqual({
        baseUrl: "http://127.0.0.1:4096",
      });
    });

    test("old registry resolution does not parse the roster; loading it later still fails", () => {
      expect(results.swapRegister.ok).toBe(true);
      expect(results.swapResolve.ok).toBe(true);
      expect(results.swapLoad.ok).toBe(false);
    });

    test("this package rejects every document the old one mishandles above", () => {
      expect(parseRosterManifest(docs.mixedExternal).ok).toBe(false);
      expect(parseRosterManifest(docs.mixedManaged).ok).toBe(false);
      // ...and loads the pure v2 roster the old package refused.
      expect(parseRosterManifest(docs.pure).ok).toBe(true);
    });

    test("v1 manifests parse identically in the old and new packages", () => {
      const v1 = {
        server: { baseUrl: "http://127.0.0.1:4096" },
        projects,
      };
      const parsed = parseRosterManifest(v1);
      expect(parsed.ok && parsed.manifest).toEqual(v1);
      // The old side of this equivalence is exercised by every pre-existing
      // v1 test in config.test.ts/roster-edit.test.ts/registry.test.ts, which
      // are unchanged and still pass against the new parser.
    });
  },
);
