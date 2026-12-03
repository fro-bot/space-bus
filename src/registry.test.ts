import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import {
  readRegistry,
  registerRoster,
  registryPath,
  resolveRosterByName,
  setDefaultRoster,
  unregisterRoster,
} from "./registry";

// Each test in this file gets its OWN fresh XDG_CONFIG_HOME (in addition to
// test/setup.ts's suite-wide preload) so scenarios never contaminate each
// other's registry.json — e.g. the corrupted-JSON test must not leak into
// the "absent registry" test that runs elsewhere in the file.
let perTestConfigHome: string;

beforeEach(() => {
  perTestConfigHome = mkdtempSync(join(tmpdir(), "space-bus-registry-test-"));
  process.env["XDG_CONFIG_HOME"] = perTestConfigHome;
});

// Every scratch dir a test creates goes through makeScratchDir so afterEach
// can remove it; bare mkdtempSync calls leaked hundreds of dirs into $TMPDIR.
const scratchDirs: string[] = [];

function makeScratchDir(prefix: string): string {
  const dir = mkdtempSync(join(tmpdir(), prefix));
  scratchDirs.push(dir);
  return dir;
}

function removeScratchDirs(): void {
  for (const dir of scratchDirs.splice(0)) {
    rmSync(dir, { recursive: true, force: true });
  }
}

afterEach(() => {
  rmSync(perTestConfigHome, { recursive: true, force: true });
  removeScratchDirs();
});

function makeRosterFile(): string {
  const dir = makeScratchDir("space-bus-roster-fixture-");
  const path = join(dir, "spacebus.json");
  writeFileSync(
    path,
    JSON.stringify({
      server: { baseUrl: "http://127.0.0.1:4000" },
      projects: [],
    }),
  );
  return path;
}

describe("registry: test isolation", () => {
  test("XDG_CONFIG_HOME is redirected to a temp dir (never the real user config)", () => {
    const value = process.env["XDG_CONFIG_HOME"];
    expect(value).toBeDefined();
    expect(value).not.toBe(join(process.env["HOME"] ?? "", ".config"));
    expect(value).toContain(tmpdir());
  });
});

describe("registry: happy path", () => {
  test("register two rosters, list both, default flagged, resolve returns canonical path", () => {
    const rosterA = realpathSync(makeRosterFile());
    const rosterB = realpathSync(makeRosterFile());

    expect(registerRoster("alpha", rosterA)).toEqual({ ok: true });
    expect(registerRoster("beta", rosterB)).toEqual({ ok: true });

    const listed = readRegistry();
    expect(listed.ok).toBe(true);
    if (!listed.ok) return;
    expect(listed.registry.rosters.map((r) => r.name).sort()).toEqual([
      "alpha",
      "beta",
    ]);

    expect(setDefaultRoster("alpha")).toEqual({ ok: true });
    const afterDefault = readRegistry();
    expect(afterDefault.ok).toBe(true);
    if (!afterDefault.ok) return;
    expect(afterDefault.registry.default).toBe("alpha");

    const resolved = resolveRosterByName("beta");
    expect(resolved).toEqual({ ok: true, path: rosterB, name: "beta" });
  });
});

describe("registry: edge cases", () => {
  test("absent registry file is an empty, ok registry (not an error)", () => {
    const result = readRegistry();
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.registry).toEqual({ version: 1, rosters: [] });
    }
  });

  test("duplicate name is rejected naming the collision (schema enforces lowercase, so uniqueness is inherently case-insensitive)", () => {
    const rosterA = makeRosterFile();
    const rosterB = makeRosterFile();
    expect(registerRoster("gamma", rosterA)).toEqual({ ok: true });

    const collision = registerRoster("gamma", rosterB);
    expect(collision.ok).toBe(false);
    if (!collision.ok) {
      expect(collision.error).toContain("gamma");
    }
  });

  test("unregister keeps the roster file on disk", () => {
    const rosterA = makeRosterFile();
    expect(registerRoster("delta", rosterA)).toEqual({ ok: true });
    expect(unregisterRoster("delta")).toEqual({ ok: true });

    // roster file itself must still exist
    expect(() => statSync(rosterA)).not.toThrow();

    const listed = readRegistry();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(
        listed.registry.rosters.find((r) => r.name === "delta"),
      ).toBeUndefined();
    }
  });

  test("unregistering the default clears the default pointer", () => {
    const rosterA = makeRosterFile();
    expect(registerRoster("epsilon", rosterA)).toEqual({ ok: true });
    expect(setDefaultRoster("epsilon")).toEqual({ ok: true });
    expect(unregisterRoster("epsilon")).toEqual({ ok: true });

    const listed = readRegistry();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      expect(listed.registry.default).toBeUndefined();
    }
  });
});

describe("registry: integration", () => {
  test("register -> set-default -> resolve round-trip; file mode 0600, dir mode 0700", () => {
    const rosterA = realpathSync(makeRosterFile());
    expect(registerRoster("iota", rosterA)).toEqual({ ok: true });
    expect(setDefaultRoster("iota")).toEqual({ ok: true });
    expect(resolveRosterByName("iota")).toEqual({
      ok: true,
      path: rosterA,
      name: "iota",
    });

    const path = registryPath();
    const fileStat = statSync(path);
    expect(fileStat.mode & 0o777).toBe(0o600);
    const dirStat = statSync(join(path, ".."));
    expect(dirStat.mode & 0o777).toBe(0o700);
  });
});

describe("registry: R3 ENOENT-only empty-registry semantics", () => {
  test("registry path being a directory (not ENOENT) is ok:false, not treated as empty", () => {
    const path = registryPath();
    const dir = join(path, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    // Make the target itself a directory instead of a file.
    mkdirSync(path, { recursive: true });

    const result = readRegistry();
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toContain("empty");
    }
  });
});

describe("registry: R5 resolution revalidation", () => {
  test("resolve fails after the registered roster file is deleted", () => {
    const rosterA = realpathSync(makeRosterFile());
    expect(registerRoster("resolve-deleted", rosterA)).toEqual({ ok: true });
    rmSync(rosterA, { force: true });

    const result = resolveRosterByName("resolve-deleted");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("no longer exists");
    }
  });

  test("resolve fails after the registered roster file is replaced with a symlink", () => {
    const rosterA = realpathSync(makeRosterFile());
    expect(registerRoster("resolve-symlinked", rosterA)).toEqual({
      ok: true,
    });

    const target = makeRosterFile();
    rmSync(rosterA, { force: true });
    symlinkSync(target, rosterA);

    const result = resolveRosterByName("resolve-symlinked");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("symlink");
    }
  });
});

describe("registry: R7 lock — concurrent mutation lost-update regression", () => {
  test("two concurrent registerRoster calls with different names both persist", async () => {
    const rosterA = realpathSync(makeRosterFile());
    const rosterB = realpathSync(makeRosterFile());

    const [resultA, resultB] = await Promise.all([
      Promise.resolve().then(() => registerRoster("concurrent-a", rosterA)),
      Promise.resolve().then(() => registerRoster("concurrent-b", rosterB)),
    ]);
    expect(resultA).toEqual({ ok: true });
    expect(resultB).toEqual({ ok: true });

    const listed = readRegistry();
    expect(listed.ok).toBe(true);
    if (listed.ok) {
      const names = listed.registry.rosters.map((r) => r.name).sort();
      expect(names).toEqual(["concurrent-a", "concurrent-b"]);
    }
  });
});

describe("registry: error cases", () => {
  test("registering a nonexistent roster path fails", () => {
    const missing = join(tmpdir(), "space-bus-does-not-exist", "spacebus.json");
    const result = registerRoster("zeta", missing);
    expect(result.ok).toBe(false);
  });

  test("registering a symlinked roster path is rejected naming the path", () => {
    const rosterA = makeRosterFile();
    const dir = makeScratchDir("space-bus-symlink-fixture-");
    const linkPath = join(dir, "spacebus-link.json");
    symlinkSync(rosterA, linkPath);

    const result = registerRoster("eta", linkPath);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(linkPath);
      expect(result.error).toContain("symlink");
    }
  });

  test("invalid name charset is rejected", () => {
    const rosterA = makeRosterFile();
    const invalidNames = [
      "Uppercase",
      "has space",
      "has/slash",
      "a".repeat(65),
    ];
    for (const name of invalidNames) {
      const result = registerRoster(name, rosterA);
      expect(result.ok).toBe(false);
    }
  });

  test("corrupted registry JSON: readRegistry ok:false actionable; registerRoster does not clobber it (byte-identical)", () => {
    const path = registryPath();
    const dir = join(path, "..");
    mkdirSync(dir, { recursive: true, mode: 0o700 });
    const corruptContent = "{ this is not valid json";
    writeFileSync(path, corruptContent);

    const read = readRegistry();
    expect(read.ok).toBe(false);
    if (!read.ok) {
      expect(read.error).toContain("not valid JSON");
    }

    const before = readFileSync(path);

    const rosterA = makeRosterFile();
    const register = registerRoster("theta", rosterA);
    expect(register.ok).toBe(false);

    // The corrupt file must not have been clobbered by the failed register
    // — assert byte-identical, not just "still fails to parse".
    const after = readFileSync(path);
    expect(Buffer.compare(before, after)).toBe(0);
    expect(after.toString("utf8")).toBe(corruptContent);
  });

  test("registering a directory path is rejected (not a regular file)", () => {
    const dir = makeScratchDir("space-bus-dir-as-roster-");
    const result = registerRoster("dirtest", dir);
    expect(result.ok).toBe(false);
  });

  test("registering a non-roster JSON file is rejected by manifest validation", () => {
    const dir = makeScratchDir("space-bus-nonroster-");
    const path = join(dir, "notaroster.json");
    writeFileSync(path, JSON.stringify({ nonsense: true }));
    const result = registerRoster("nonroster", path);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not a valid spacebus.json");
    }
  });
});

// Self-contained (runs the same with `-t`): exercises the helper afterEach
// calls, rather than relying on a previous test having left a fixture behind.
describe("registry: scratch fixtures do not outlive their test", () => {
  test("removeScratchDirs removes every dir the helpers handed out", () => {
    const dirs = [
      dirname(makeRosterFile()),
      makeScratchDir("space-bus-symlink-fixture-"),
    ];
    for (const dir of dirs) expect(existsSync(dir)).toBe(true);

    removeScratchDirs();

    for (const dir of dirs) expect(existsSync(dir)).toBe(false);
    expect(scratchDirs).toEqual([]);
  });
});

describe("registry: v2 shared designation is metadata-only", () => {
  const V2 = {
    server: { shared: { registrationPath: "/var/run/opencode/reg.json" } },
    projects: [{ name: "svc", path: "~/svc", description: "svc" }],
  };

  function makeFile(doc: unknown): string {
    const dir = makeScratchDir("space-bus-v2-roster-");
    const path = join(dir, "spacebus.json");
    writeFileSync(path, JSON.stringify(doc));
    return path;
  }

  test("an existing v2 roster registers, resolves and lists offline without rewriting the roster", () => {
    const path = makeFile(V2);
    const before = readFileSync(path, "utf8");
    expect(registerRoster("shared", path)).toEqual({ ok: true });
    const resolved = resolveRosterByName("shared");
    expect(resolved.ok).toBe(true);
    if (resolved.ok) expect(resolved.path).toBe(realpathSync(path));
    expect(setDefaultRoster("shared")).toEqual({ ok: true });
    expect(unregisterRoster("shared")).toEqual({ ok: true });
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("mixed or malformed v2 rosters are refused at registration (never accepted as v1)", () => {
    for (const server of [
      {
        shared: { registrationPath: "/a/b.json" },
        baseUrl: "http://127.0.0.1:4096",
      },
      { shared: { registrationPath: "/a/b.json" }, managed: {} },
      { shared: {} },
      { shared: { registrationPath: "rel.json" } },
      { shared: { registrationPath: "/a/b.json", password: "x" } },
    ]) {
      const path = makeFile({ ...V2, server });
      const result = registerRoster("bad", path);
      expect(result.ok).toBe(false);
    }
    const read = readRegistry();
    expect(read.ok && read.registry.rosters.length).toBe(0);
  });
});
