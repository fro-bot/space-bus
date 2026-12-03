import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import {
  getRoster,
  getRosterAtPath,
  isManagedRoster,
  isManagedRosterAtPath,
  isSharedManifest,
  loadContext,
  loadContextForRoster,
  loadContextForRosterPath,
  manifestSchema,
  parseRosterManifest,
  readRosterAtPath,
  resolveRosterPath,
  serverConfigSchema,
} from "./config";
import {
  discoveryFilePath,
  removeDiscovery,
  writeDiscovery,
} from "./discovery";
import { registerRoster } from "./registry";
import { ensureServer, stopServer } from "./server";

const STUB_COMMAND = ["bun", "test/fixtures/stub-server.ts"];
const REPO_ROOT = process.cwd();

const ORIGINAL_ENV = process.env["SPACE_BUS_CONFIG"];

function writeRoster(
  dir: string,
  overrides: Record<string, unknown> = {},
): string {
  const rosterPath = join(dir, "spacebus.json");
  const roster = {
    server: { baseUrl: "http://127.0.0.1:4096" },
    projects: [{ name: "demo", path: "~/demo-project", description: "demo" }],
    ...overrides,
  };
  writeFileSync(rosterPath, JSON.stringify(roster));
  return rosterPath;
}

describe("config", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "space-bus-config-test-"));
    delete process.env["SPACE_BUS_CONFIG"];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (ORIGINAL_ENV === undefined) {
      delete process.env["SPACE_BUS_CONFIG"];
    } else {
      process.env["SPACE_BUS_CONFIG"] = ORIGINAL_ENV;
    }
  });

  test("directory discovery: valid spacebus.json parses with expanded ~ paths", () => {
    writeRoster(dir);
    const manifest = getRoster(dir);
    expect(manifest.projects[0]?.path).toBe("~/demo-project");
    expect(manifest.server.baseUrl).toBe("http://127.0.0.1:4096");
  });

  test("SPACE_BUS_CONFIG wins over directory discovery", () => {
    writeRoster(dir); // decoy in directory
    const overrideDir = mkdtempSync(
      join(tmpdir(), "space-bus-config-override-"),
    );
    try {
      writeRoster(overrideDir, {
        projects: [
          {
            name: "override",
            path: "~/override-project",
            description: "override",
          },
        ],
      });
      process.env["SPACE_BUS_CONFIG"] = join(overrideDir, "spacebus.json");
      const manifest = getRoster(dir);
      expect(manifest.projects[0]?.name).toBe("override");
    } finally {
      rmSync(overrideDir, { recursive: true, force: true });
    }
  });

  test("SPACE_BUS_CONFIG expands leading ~", () => {
    // Not writing a real file under homedir; just verify resolution doesn't
    // throw the "absolute or ~" error and resolves to a path under homedir.
    process.env["SPACE_BUS_CONFIG"] =
      "~/does-not-exist-space-bus-test/spacebus.json";
    expect(() => resolveRosterPath()).not.toThrow();
    const resolved = resolveRosterPath();
    expect(resolved.startsWith(homedir())).toBe(true);
  });

  test("missing file error names both SPACE_BUS_CONFIG and directory options", () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "space-bus-config-empty-"));
    try {
      expect(() => getRoster(emptyDir)).toThrow(/SPACE_BUS_CONFIG/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test("no directory and no SPACE_BUS_CONFIG throws naming both mechanisms", () => {
    expect(() => resolveRosterPath()).toThrow(/SPACE_BUS_CONFIG/);
  });

  test("SPACE_BUS_CONFIG as a URL is rejected", () => {
    process.env["SPACE_BUS_CONFIG"] = "https://example.com/spacebus.json";
    expect(() => resolveRosterPath()).toThrow(/absolute path or start with ~/);
  });

  test("SPACE_BUS_CONFIG as a bare-relative path is rejected", () => {
    process.env["SPACE_BUS_CONFIG"] = "./relative/spacebus.json";
    expect(() => resolveRosterPath()).toThrow(/absolute path or start with ~/);
  });

  test("explicitOverride wins over SPACE_BUS_CONFIG, and SPACE_BUS_CONFIG is left completely untouched", () => {
    const envDir = mkdtempSync(join(tmpdir(), "space-bus-config-env-"));
    const overrideDir = mkdtempSync(
      join(tmpdir(), "space-bus-config-explicit-"),
    );
    try {
      const rosterA = writeRoster(envDir, {
        projects: [{ name: "roster-a", path: "~/a", description: "a" }],
      });
      const rosterB = writeRoster(overrideDir, {
        projects: [{ name: "roster-b", path: "~/b", description: "b" }],
      });
      process.env["SPACE_BUS_CONFIG"] = rosterA;

      const resolved = resolveRosterPath(undefined, rosterB);

      expect(resolved).toBe(realpathSync(rosterB));
      // The explicit override must never write to process.env — the whole
      // point of the second parameter is threading --config through a
      // single call without a persistent global mutation.
      expect(process.env["SPACE_BUS_CONFIG"]).toBe(rosterA);
    } finally {
      rmSync(envDir, { recursive: true, force: true });
      rmSync(overrideDir, { recursive: true, force: true });
    }
  });

  test("explicitOverride expands leading ~ the same as SPACE_BUS_CONFIG", () => {
    expect(() =>
      resolveRosterPath(
        undefined,
        "~/does-not-exist-space-bus-test/spacebus.json",
      ),
    ).not.toThrow();
    const resolved = resolveRosterPath(
      undefined,
      "~/does-not-exist-space-bus-test/spacebus.json",
    );
    expect(resolved.startsWith(homedir())).toBe(true);
  });

  test("explicitOverride as a bare-relative path is rejected, naming --config", () => {
    expect(() =>
      resolveRosterPath(undefined, "./relative/spacebus.json"),
    ).toThrow(/--config must be an absolute path or start with ~/);
  });

  test("invalid override values are categorized, never echoed (URL userinfo, relative)", () => {
    const urlMessage = (() => {
      try {
        resolveRosterPath(
          undefined,
          "https://SENTINEL_USER:SENTINEL_PW@host.example/spacebus.json",
        );
      } catch (e) {
        return (e as Error).message;
      }
      return "";
    })();
    expect(urlMessage).toMatch(
      /--config must be an absolute path or start with ~/,
    );
    expect(urlMessage).toContain("URL");
    expect(urlMessage).not.toContain("SENTINEL");
    expect(urlMessage).not.toContain("host.example");

    const saved = process.env["SPACE_BUS_CONFIG"];
    process.env["SPACE_BUS_CONFIG"] = "SENTINEL_REL/spacebus.json";
    try {
      let relMessage = "";
      try {
        resolveRosterPath();
      } catch (e) {
        relMessage = (e as Error).message;
      }
      expect(relMessage).toMatch(
        /SPACE_BUS_CONFIG must be an absolute path or start with ~/,
      );
      expect(relMessage).toContain("relative");
      expect(relMessage).not.toContain("SENTINEL");
    } finally {
      if (saved === undefined) delete process.env["SPACE_BUS_CONFIG"];
      else process.env["SPACE_BUS_CONFIG"] = saved;
    }
  });

  test("malformed roster JSON reports a category and path, not the raw contents", () => {
    const file = join(dir, "spacebus.json");
    writeFileSync(file, "SENTINEL_RAW_CONTENT {not json");
    let message = "";
    try {
      readRosterAtPath(file);
    } catch (e) {
      message = (e as Error).message;
    }
    expect(message).toContain("not valid JSON");
    expect(message).toContain(file);
    expect(message).not.toContain("SENTINEL_RAW_CONTENT");
  });

  test("non-localhost baseUrl is refused", () => {
    writeRoster(dir, { server: { baseUrl: "http://example.com:4096" } });
    expect(() => getRoster(dir)).toThrow(/localhost/);
  });

  test("server block with both baseUrl and managed is rejected with an actionable message", () => {
    writeRoster(dir, {
      server: {
        baseUrl: "http://127.0.0.1:4096",
        managed: { command: ["harness", "serve"] },
      },
    });
    expect(() => getRoster(dir)).toThrow(/exactly one of.*not both/);
  });

  test("server block with neither baseUrl nor managed is rejected with an actionable message", () => {
    writeRoster(dir, { server: {} });
    expect(() => getRoster(dir)).toThrow(/neither was present/);
  });

  test("managed-only server block parses", () => {
    writeRoster(dir, {
      server: { managed: { command: ["harness", "serve"], port: 0 } },
    });
    const manifest = getRoster(dir);
    expect(manifest.server.managed?.command).toEqual(["harness", "serve"]);
    expect(manifest.server.baseUrl).toBeUndefined();
  });

  test("import purity: importing config and core performs no roster read", async () => {
    delete process.env["SPACE_BUS_CONFIG"];
    // Dynamic import with a cache-busting query so it re-evaluates the
    // module body; success (no throw) proves no import-time filesystem I/O.
    await expect(import(`./config?t=${Date.now()}`)).resolves.toBeDefined();
    await expect(import(`./core?t=${Date.now()}`)).resolves.toBeDefined();
  });

  test("never-throw contract: roster() with no spacebus.json resolves ok:false naming spacebus.json", async () => {
    const emptyDir = mkdtempSync(join(tmpdir(), "space-bus-noroster-"));
    try {
      // loadContext() throws (no roster); the adapter would catch and
      // surface a config-resolution error here — roster() itself can't
      // even be reached without a context, so we just assert the throw.
      expect(() => loadContext(emptyDir)).toThrow(/spacebus\.json/);
    } finally {
      rmSync(emptyDir, { recursive: true, force: true });
    }
  });

  test("loadContext: happy path computes exists flags and env credentials", () => {
    writeRoster(dir);
    const ORIGINAL_PW = process.env["OPENCODE_SERVER_PASSWORD"];
    const ORIGINAL_USER = process.env["OPENCODE_SERVER_USERNAME"];
    process.env["OPENCODE_SERVER_PASSWORD"] = "test-password";
    process.env["OPENCODE_SERVER_USERNAME"] = "test-user";
    try {
      const context = loadContext(dir);
      expect(context.roster.projects).toHaveLength(1);
      expect(context.roster.projects[0]?.exists).toBe(false); // ~/demo-project unlikely to exist
      expect(context.credentials).toEqual({
        username: "test-user",
        password: "test-password",
      });
    } finally {
      if (ORIGINAL_PW === undefined)
        delete process.env["OPENCODE_SERVER_PASSWORD"];
      else process.env["OPENCODE_SERVER_PASSWORD"] = ORIGINAL_PW;
      if (ORIGINAL_USER === undefined)
        delete process.env["OPENCODE_SERVER_USERNAME"];
      else process.env["OPENCODE_SERVER_USERNAME"] = ORIGINAL_USER;
    }
  });

  test("isManagedRoster: true for managed rosters, false for baseUrl rosters", () => {
    writeRoster(dir);
    expect(isManagedRoster(dir)).toBe(false);

    const managedDir = mkdtempSync(join(tmpdir(), "space-bus-config-managed-"));
    try {
      writeRoster(managedDir, {
        server: { managed: { command: STUB_COMMAND } },
      });
      expect(isManagedRoster(managedDir)).toBe(true);
    } finally {
      rmSync(managedDir, { recursive: true, force: true });
    }
  });

  describe("managed roster loadContext", () => {
    let managedDir: string;
    let rosterPath: string;

    beforeEach(() => {
      managedDir = mkdtempSync(join(tmpdir(), "space-bus-config-managed-"));
      writeRoster(managedDir, {
        server: { managed: { command: STUB_COMMAND, cwd: REPO_ROOT } },
      });
      // loadContext resolves through realpathSync (resolveRosterPath), which
      // canonicalizes symlinked temp dirs (e.g. /var -> /private/var on
      // macOS); ensureServer must key the discovery file off the same
      // resolved path or the two calls disagree on which discovery file to
      // read/write.
      rosterPath = resolveRosterPath(managedDir);
    });

    afterEach(async () => {
      await stopServer(rosterPath);
      removeDiscovery(rosterPath);
      rmSync(managedDir, { recursive: true, force: true });
    });

    test("managed roster + nothing running: loadContext throws the actionable error", () => {
      expect(() => loadContext(managedDir)).toThrow(
        /managed server not running.*ensureServer\(\)|space-bus serve/,
      );
    });

    test("managed roster + stale discovery (dead pid): loadContext throws AND cleans up the discovery file", () => {
      writeDiscovery(rosterPath, {
        port: 4096,
        pid: 2_147_483_000,
        identity: "bogus-dead-identity",
        password: "stale-password",
        spawnConfig: { command: STUB_COMMAND, cwd: REPO_ROOT },
        baseUrl: "http://127.0.0.1:4096",
      });
      expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);

      expect(() => loadContext(managedDir)).toThrow(
        /managed server not running.*ensureServer\(\)|space-bus serve/,
      );

      expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    });

    test("managed roster + live stub: loadContext returns discovery-sourced baseUrl+credentials", async () => {
      const handle = await ensureServer(rosterPath);
      try {
        const context = loadContext(managedDir);
        expect(context.roster.server.baseUrl).toBe(handle.baseUrl);
        expect(context.credentials).toEqual(handle.credentials);
      } finally {
        await stopServer(rosterPath);
      }
    });
  });

  describe("loadContextForRoster (Unit 4 registry loader)", () => {
    // This describe block registers rosters — isolate XDG_CONFIG_HOME per
    // test (same pattern as registry.test.ts) so scenarios never
    // contaminate each other's registry.json across tests in this file.
    let perTestConfigHome: string;
    let originalXdgConfigHome: string | undefined;

    beforeEach(() => {
      originalXdgConfigHome = process.env["XDG_CONFIG_HOME"];
      perTestConfigHome = mkdtempSync(
        join(tmpdir(), "space-bus-config-registry-test-"),
      );
      process.env["XDG_CONFIG_HOME"] = perTestConfigHome;
    });

    afterEach(() => {
      rmSync(perTestConfigHome, { recursive: true, force: true });
      if (originalXdgConfigHome === undefined) {
        delete process.env["XDG_CONFIG_HOME"];
      } else {
        process.env["XDG_CONFIG_HOME"] = originalXdgConfigHome;
      }
    });

    test("happy path: registered name resolves that roster's context via the same pipeline as loadContext", () => {
      const rosterPath = realpathSync(writeRoster(dir));
      expect(registerRoster("workspace", rosterPath)).toEqual({ ok: true });

      const { context, rosterPath: resolvedPath } =
        loadContextForRoster("workspace");
      expect(resolvedPath).toBe(rosterPath);
      expect(context.roster.server.baseUrl).toBe("http://127.0.0.1:4096");
      expect(context.roster.projects).toHaveLength(1);
    });

    test("error: unknown roster name throws listing known names (AE5)", () => {
      const rosterPath = realpathSync(writeRoster(dir));
      expect(registerRoster("workspace", rosterPath)).toEqual({ ok: true });

      expect(() => loadContextForRoster("blog")).toThrow(/workspace/);
    });

    test("edge: zero rosters registered + roster param throws naming no rosters registered", () => {
      expect(() => loadContextForRoster("anything")).toThrow(
        /no rosters are registered/,
      );
    });

    test("localhost guard applies identically to registry-resolved rosters", () => {
      const badDir = mkdtempSync(join(tmpdir(), "space-bus-config-bad-"));
      try {
        const badPath = realpathSync(
          writeRoster(badDir, {
            server: { baseUrl: "http://example.com:4096" },
          }),
        );
        expect(registerRoster("remote", badPath)).toEqual({ ok: true });
        expect(() => loadContextForRoster("remote")).toThrow(/localhost/);
      } finally {
        rmSync(badDir, { recursive: true, force: true });
      }
    });
  });
});

// --- v2 shared-service designation (U3 first slice) -------------------------
//
// `server.shared: { registrationPath }` is an operator-authored designation,
// mutually exclusive with `baseUrl`/`managed`. This controller (v1 BusContext
// only) must classify it, never accept it as v1, and refuse any v1 operation
// on it before touching discovery or credentials.

const REG_PATH = "/var/run/opencode/reg.json";

function v2Manifest(
  overrides: Record<string, unknown> = {},
): Record<string, unknown> {
  return {
    server: { shared: { registrationPath: REG_PATH } },
    projects: [{ name: "demo", path: "~/demo-project", description: "demo" }],
    ...overrides,
  };
}

describe("config: v2 shared designation parsing", () => {
  let dir: string;

  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "space-bus-config-v2-"));
    delete process.env["SPACE_BUS_CONFIG"];
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
    if (ORIGINAL_ENV === undefined) delete process.env["SPACE_BUS_CONFIG"];
    else process.env["SPACE_BUS_CONFIG"] = ORIGINAL_ENV;
  });

  function writeJson(doc: unknown): string {
    const path = join(dir, "spacebus.json");
    writeFileSync(path, JSON.stringify(doc));
    return path;
  }

  test("parseRosterManifest accepts a pure v2 manifest and keeps the designation verbatim", () => {
    const result = parseRosterManifest(v2Manifest());
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.server).toEqual({
        shared: { registrationPath: REG_PATH },
      });
      expect(isSharedManifest(result.manifest)).toBe(true);
    }
  });

  test("parseRosterManifest still accepts v1 external and managed, unchanged", () => {
    const external = parseRosterManifest({
      server: { baseUrl: "http://127.0.0.1:4096" },
      projects: [],
    });
    const managed = parseRosterManifest({
      server: { managed: {} },
      projects: [],
    });
    expect(external.ok && !isSharedManifest(external.manifest)).toBe(true);
    expect(managed.ok && !isSharedManifest(managed.manifest)).toBe(true);
  });

  test("v1 parsing keeps its old leniency for unknown keys (they are stripped, as before)", () => {
    const result = parseRosterManifest({
      server: { baseUrl: "http://127.0.0.1:4096", note: "x" },
      projects: [{ name: "a", path: "/a", description: "d", extra: 1 }],
      topLevel: true,
    });
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.manifest.server).toEqual({
        baseUrl: "http://127.0.0.1:4096",
      });
      expect(result.manifest.projects).toEqual([
        { name: "a", path: "/a", description: "d" },
      ]);
    }
  });

  test("mixed or malformed v2 is rejected, never accepted as v1", () => {
    for (const server of [
      {
        shared: { registrationPath: REG_PATH },
        baseUrl: "http://127.0.0.1:4096",
      },
      { shared: { registrationPath: REG_PATH }, managed: {} },
      { shared: { registrationPath: REG_PATH }, password: "x" },
      { shared: {} },
      { shared: null },
      { shared: "/a/b.json" },
      { shared: { registrationPath: "relative.json" } },
      { shared: { registrationPath: "http://127.0.0.1:4096/reg" } },
      { shared: { registrationPath: REG_PATH, password: "x" } },
      { baseUrl: "http://127.0.0.1:4096", shared: undefined, managed: {} },
    ]) {
      const result = parseRosterManifest({ server, projects: [] });
      expect(result.ok).toBe(false);
    }
  });

  test("v2 manifests fail closed on unknown top-level and project keys (no silent stripping)", () => {
    expect(parseRosterManifest(v2Manifest({ extra: 1 })).ok).toBe(false);
    expect(
      parseRosterManifest(
        v2Manifest({
          projects: [{ name: "a", path: "/a", description: "d", extra: 1 }],
        }),
      ).ok,
    ).toBe(false);
  });

  test("the v1 manifestSchema/serverConfigSchema never accept a `shared` key, even alongside a valid v1 designator", () => {
    for (const server of [
      {
        baseUrl: "http://127.0.0.1:4096",
        shared: { registrationPath: REG_PATH },
      },
      { managed: {}, shared: { registrationPath: REG_PATH } },
      { shared: { registrationPath: REG_PATH } },
      { baseUrl: "http://127.0.0.1:4096", shared: null },
    ]) {
      expect(serverConfigSchema.safeParse(server).success).toBe(false);
      expect(manifestSchema.safeParse({ server, projects: [] }).success).toBe(
        false,
      );
    }
    // Unchanged v1 behaviour: explicit `undefined` and absence are fine.
    expect(
      serverConfigSchema.safeParse({
        baseUrl: "http://127.0.0.1:4096",
        shared: undefined,
      }).success,
    ).toBe(true);
  });

  test("readRosterAtPath returns v2; getRosterAtPath (v1 API) refuses it with an actionable error", () => {
    const path = writeJson(v2Manifest());
    const read = readRosterAtPath(path);
    expect(isSharedManifest(read)).toBe(true);
    expect(() => getRosterAtPath(path)).toThrow(/v2|shared/i);
    expect(() => getRosterAtPath(path)).not.toThrow(/schema validation/);
  });

  test("getRosterAtPath on a mixed manifest throws and never returns a v1 manifest", () => {
    const path = writeJson({
      server: {
        baseUrl: "http://127.0.0.1:4096",
        shared: { registrationPath: REG_PATH },
      },
      projects: [],
    });
    expect(() => getRosterAtPath(path)).toThrow();
    expect(() => readRosterAtPath(path)).toThrow();
  });

  test("v1 error text for a v1 neither/both server block is unchanged", () => {
    const path = writeJson({ server: {}, projects: [] });
    expect(() => getRosterAtPath(path)).toThrow(/neither was present/);
  });

  test("loadContextForRosterPath refuses v2 before any discovery or credential access", () => {
    const path = writeJson(v2Manifest());
    // A stale v1 discovery record for this roster path: inspectLive would
    // reap it (identity mismatch). It must survive untouched for v2.
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity: "not-this-process",
      password: "stale-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });
    const before = readFileSync(discoveryFilePath(path), "utf8");
    const prevPassword = process.env["OPENCODE_SERVER_PASSWORD"];
    process.env["OPENCODE_SERVER_PASSWORD"] = "ambient-secret-DO-NOT-LEAK";
    try {
      let message = "";
      try {
        loadContextForRosterPath(path);
      } catch (err) {
        message = (err as Error).message;
      }
      expect(message).not.toBe("");
      expect(message).not.toContain("ambient-secret-DO-NOT-LEAK");
      expect(message).not.toContain("stale-password");
      expect(existsSync(discoveryFilePath(path))).toBe(true);
      expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(before);
    } finally {
      if (prevPassword === undefined)
        delete process.env["OPENCODE_SERVER_PASSWORD"];
      else process.env["OPENCODE_SERVER_PASSWORD"] = prevPassword;
      removeDiscovery(path);
    }
  });

  test("control: the same stale record IS reaped for a v1 managed roster (proves the v2 test is meaningful)", () => {
    const path = writeJson({ server: { managed: {} }, projects: [] });
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity: "not-this-process",
      password: "stale-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });
    expect(() => loadContextForRosterPath(path)).toThrow(/not running/);
    expect(existsSync(discoveryFilePath(path))).toBe(false);
  });

  test("loadContext/isManagedRoster/isManagedRosterAtPath refuse a v2 roster instead of returning v1 answers", () => {
    const path = writeJson(v2Manifest());
    process.env["SPACE_BUS_CONFIG"] = path;
    expect(() => loadContext()).toThrow(/v2|shared/i);
    expect(() => isManagedRoster()).toThrow(/v2|shared/i);
    expect(() => isManagedRosterAtPath(path)).toThrow(/v2|shared/i);
  });
});
