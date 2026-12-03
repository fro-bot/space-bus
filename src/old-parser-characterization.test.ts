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

// Parity driver: runs the SAME valid v1 documents through whichever source
// tree it is pointed at (argv[2] = tree root) and reports what each package's
// read path produces — the parsed manifest (defaults/unknown-field handling),
// the managed predicate, and `getProjects` (home expansion + `exists`). Run
// once against the extracted v0.17.0 tree and once against this checkout.
const PARITY_DRIVER = `
const [root, ...files] = process.argv.slice(2);
const { getRosterAtPath, getProjects, isManagedRosterAtPath } = await import(root + "/src/config.ts");
const out = files.map((file) => {
  const manifest = getRosterAtPath(file);
  return {
    manifest,
    managed: isManagedRosterAtPath(file),
    projects: getProjects(manifest),
  };
});
console.log(JSON.stringify(out));
`;

interface ParityResult {
  manifest: { server: Record<string, unknown>; projects: unknown[] };
  managed: boolean;
  projects: { expandedPath: string; exists: boolean }[];
}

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

// Valid v1 documents carrying unknown fields at every object level (top,
// server, managed, project): v0.17.0 strips them, and so must this package.
const V1_PARITY_DOCS = {
  external: {
    futureTop: { keep: false },
    server: { baseUrl: "http://127.0.0.1:4096", futureServer: 1 },
    projects: [
      { name: "home", path: "~/svc", description: "~ expands", owner: "x" },
      { name: "abs", path: "/abs/missing", description: "absolute path" },
    ],
  },
  managedDefaults: {
    server: { managed: {} },
    projects: [{ name: "home", path: "~/missing", description: "d" }],
  },
  managedFull: {
    server: {
      managed: {
        command: ["opencode", "serve"],
        cwd: "/srv",
        port: 0,
        futureManaged: true,
      },
      futureServer: [1],
    },
    projects: [],
  },
};

describe.skipIf(!HAVE_TAG)(
  "released v0.17.0 roster parser, in isolation",
  () => {
    let scratch: string;
    let results: OldResults;
    let parityFiles: string[];
    let parityOld: ParityResult[];
    let parityNew: ParityResult[];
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

      // Parity: identical documents and identical env through the extracted
      // v0.17.0 tree and through this checkout. `~/svc` exists (HOME is the
      // scratch dir), `~/missing` and `/abs/missing` do not.
      mkdirSync(join(scratch, "svc"));
      writeFileSync(join(scratch, "parity-driver.ts"), PARITY_DRIVER);
      parityFiles = Object.entries(V1_PARITY_DOCS).map(([name, doc]) => {
        const file = join(scratch, `parity-${name}.json`);
        writeFileSync(file, JSON.stringify(doc, null, 2));
        return file;
      });
      const runParity = (root: string): ParityResult[] =>
        JSON.parse(
          execFileSync(
            process.execPath,
            [join(scratch, "parity-driver.ts"), root, ...parityFiles],
            {
              cwd: root,
              env: {
                PATH: process.env["PATH"] ?? "",
                HOME: scratch,
                XDG_CONFIG_HOME: join(scratch, "config"),
                XDG_STATE_HOME: join(scratch, "state"),
              },
              encoding: "utf8",
            },
          )
            .trim()
            .split("\n")
            .pop() ?? "[]",
        ) as ParityResult[];
      parityOld = runParity(oldTree);
      parityNew = runParity(REPO_ROOT);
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

    test("valid v1 external + managed manifests read identically in the old and new packages", () => {
      // Anti-vacuity: both sides actually produced one result per document.
      expect(parityOld).toHaveLength(Object.keys(V1_PARITY_DOCS).length);
      expect(parityNew).toHaveLength(parityOld.length);

      // The whole read path agrees: parsed manifest (defaults + unknown-field
      // stripping), managed predicate, and `~` expansion / `exists`.
      expect(parityNew).toEqual(parityOld);

      // Pin what "identical" means so a vacuous match can't pass: unknown
      // fields are stripped at every level, `managed: {}` stays empty (no
      // injected defaults), and expansion/exists reflect the shared HOME.
      const [external, managedDefaults, managedFull] = parityOld as [
        ParityResult,
        ParityResult,
        ParityResult,
      ];
      expect(external.manifest.server).toEqual({
        baseUrl: "http://127.0.0.1:4096",
      });
      expect(external.manifest).not.toHaveProperty("futureTop");
      expect(external.manifest.projects[0]).toEqual({
        name: "home",
        path: "~/svc",
        description: "~ expands",
      });
      expect(external.managed).toBe(false);
      expect(external.projects.map((p) => [p.expandedPath, p.exists])).toEqual([
        [join(scratch, "svc"), true],
        ["/abs/missing", false],
      ]);
      expect(managedDefaults.manifest.server).toEqual({ managed: {} });
      expect(managedDefaults.managed).toBe(true);
      expect(managedDefaults.projects[0]).toMatchObject({
        expandedPath: join(scratch, "missing"),
        exists: false,
      });
      expect(managedFull.manifest.server).toEqual({
        managed: { command: ["opencode", "serve"], cwd: "/srv", port: 0 },
      });
      expect(managedFull.managed).toBe(true);

      // In-process: the new pure parser agrees with the old package's read of
      // the same documents, document by document.
      for (const [i, doc] of Object.values(V1_PARITY_DOCS).entries()) {
        const parsed = parseRosterManifest(doc);
        expect(parsed.ok).toBe(true);
        expect<unknown>(parsed.ok ? parsed.manifest : undefined).toEqual(
          parityOld[i]?.manifest,
        );
      }
    });

    test("negative control: the parity comparison fails when the new side diverges", () => {
      const [external] = parityNew as [ParityResult];
      // A new package that stopped stripping unknown fields would differ...
      const unstripped = {
        ...external,
        manifest: {
          ...external.manifest,
          server: { ...external.manifest.server, futureServer: 1 },
        },
      };
      expect([unstripped]).not.toEqual([parityOld[0]]);
      // ...as would a changed `~` expansion.
      const reexpanded = {
        ...external,
        projects: external.projects.map((p) => ({ ...p, expandedPath: "/" })),
      };
      expect([reexpanded]).not.toEqual([parityOld[0]]);
    });
  },
);
