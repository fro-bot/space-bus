import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { discoveryFilePath, stateDirFor } from "../discovery";
import { registerRoster, unregisterRoster } from "../registry";
import { ensureAndLoadContext, selectRosterTarget } from "./shared";

// Fix 2 pin: the registry name must be resolved to a path exactly ONCE per
// call — every subsequent step (ensureServer, context load) must use that
// SAME resolved path, never re-resolving the (mutable) registry name. This
// closes a TOCTOU window where the name could be re-registered to a
// different path between the ensureServer call and the context load.
//
// Honest seam: ensureAndLoadContext takes an injectable `ensure` function
// (defaulting to the real ensureServer). This test rebinds the registry
// entry mid-call, INSIDE the injected `ensure` callback — simulating a
// concurrent re-registration racing the resolved call — and asserts the
// context loaded afterward still reflects the roster at the ORIGINAL path
// (proving no second name-resolution happened after the rebind).
describe("ensureAndLoadContext: resolves the registry name exactly once (Fix 2)", () => {
  let perTestConfigHome: string;
  let scratchDir: string;

  beforeEach(() => {
    perTestConfigHome = mkdtempSync(
      join(tmpdir(), "space-bus-shared-toctou-config-"),
    );
    process.env["XDG_CONFIG_HOME"] = perTestConfigHome;
    scratchDir = mkdtempSync(join(tmpdir(), "space-bus-shared-toctou-"));
  });

  afterEach(() => {
    rmSync(perTestConfigHome, { recursive: true, force: true });
    rmSync(scratchDir, { recursive: true, force: true });
  });

  function writeRoster(baseUrl: string): string {
    const path = join(scratchDir, `${baseUrl.replace(/[^a-z0-9]/gi, "")}.json`);
    writeFileSync(path, JSON.stringify({ server: { baseUrl }, projects: [] }));
    return path;
  }

  test("loaded context reflects the path resolved BEFORE a mid-call re-registration, not after", async () => {
    const pathA = writeRoster("http://127.0.0.1:4096");
    const pathB = writeRoster("http://127.0.0.1:4097");
    expect(registerRoster("racer", pathA)).toEqual({ ok: true });

    // A managed roster is required to reach the `ensure` seam at all — an
    // externally-managed (baseUrl) roster skips ensure(). So flip pathA's
    // file to managed AFTER registering it (registerRoster validates at
    // registration time only) — actually simplest: register a managed
    // roster directly.
    const managedPath = join(scratchDir, "managed.json");
    writeFileSync(
      managedPath,
      JSON.stringify({ server: { managed: {} }, projects: [] }),
    );
    expect(registerRoster("managed-racer", managedPath)).toEqual({
      ok: true,
    });

    let sawEnsureCall = false;
    let ensurePath: string | undefined;
    let thrown: Error | undefined;
    try {
      await ensureAndLoadContext(
        undefined,
        "managed-racer",
        async (rosterPath: string) => {
          sawEnsureCall = true;
          ensurePath = rosterPath;
          // Simulate a concurrent unregister+re-register swapping the name
          // to a different path WHILE ensure() is in flight — if
          // ensureAndLoadContext re-resolved the name after this point, the
          // subsequent context load would follow pathB instead of the
          // already-resolved managed.json path.
          unregisterRoster("managed-racer");
          expect(registerRoster("managed-racer", pathB)).toEqual({ ok: true });
        },
      );
    } catch (e) {
      // No live managed server is actually running for managed.json, so the
      // context load after ensure() throws "managed server not running" —
      // expected. What matters is which PATH it complained about.
      thrown = e as Error;
    }

    expect(sawEnsureCall).toBe(true);
    expect(ensurePath).toContain("managed.json");
    // The error must name the ORIGINALLY resolved path (managed.json), not
    // pathB — proving no second name-resolution happened after the rebind.
    expect(thrown).toBeDefined();
    expect(thrown?.message).toContain("managed.json");
    expect(thrown?.message).not.toContain(pathB);
  });
});

// U3: exactly one target per call. A roster path is resolved once, read once
// to classify it, and a selected v2/invalid/mixed target is terminal — no
// ensure(), no discovery inspection, no credential access, no fallback.
describe("roster target selection (U3)", () => {
  const SHARED = {
    shared: { registrationPath: "/var/empty/space-bus/registration.json" },
  };
  const ENV_KEYS = [
    "SPACE_BUS_CONFIG",
    "XDG_CONFIG_HOME",
    "XDG_STATE_HOME",
  ] as const;
  const savedEnv = Object.fromEntries(ENV_KEYS.map((k) => [k, process.env[k]]));
  let scratch: string;

  beforeEach(() => {
    scratch = mkdtempSync(join(tmpdir(), "space-bus-target-selection-"));
    process.env["XDG_CONFIG_HOME"] = join(scratch, "config");
    process.env["XDG_STATE_HOME"] = join(scratch, "state");
    delete process.env["SPACE_BUS_CONFIG"];
  });

  afterEach(() => {
    for (const k of ENV_KEYS) {
      const v = savedEnv[k];
      if (v === undefined) delete process.env[k];
      else process.env[k] = v;
    }
    rmSync(scratch, { recursive: true, force: true });
  });

  function roster(name: string, server: unknown): string {
    const path = join(scratch, `${name}.json`);
    writeFileSync(path, JSON.stringify({ server, projects: [] }));
    return path;
  }

  /** A stale v1-style discovery artifact: must survive untouched. */
  function plantStaleArtifact(rosterPath: string): {
    file: string;
    content: string;
  } {
    const file = discoveryFilePath(rosterPath);
    mkdirSync(dirname(file), { recursive: true });
    const content = JSON.stringify({ pid: 2147483646, stale: true });
    writeFileSync(file, content);
    return { file, content };
  }

  function expectUntouched(artifact: { file: string; content: string }): void {
    expect(existsSync(artifact.file)).toBe(true);
    expect(readFileSync(artifact.file, "utf8")).toBe(artifact.content);
  }

  describe("selectRosterTarget", () => {
    test("v1 external: not managed; v1 managed: managed", () => {
      const external = roster("ext", { baseUrl: "http://127.0.0.1:4096" });
      const managed = roster("mgd", { managed: {} });
      expect(selectRosterTarget(external, "v1")).toEqual({ managed: false });
      expect(selectRosterTarget(managed, "v1")).toEqual({ managed: true });
    });

    test("shared v2: the v1 controller gets a controller-first refusal", () => {
      const path = roster("shared", SHARED);
      expect(() => selectRosterTarget(path, "v1")).toThrow(
        /OpenCode v1 controller cannot use/,
      );
    });

    test("shared v2: v2 controller and MCP get a distinct not-yet-supported response", () => {
      const path = roster("shared", SHARED);
      expect(() => selectRosterTarget(path, "v2")).toThrow(
        /OpenCode v2 controller does not support shared-service targets yet/,
      );
      expect(() => selectRosterTarget(path, "mcp")).toThrow(
        /MCP facade does not support shared-service targets yet/,
      );
      let v1Message = "";
      try {
        selectRosterTarget(path, "v1");
      } catch (e) {
        v1Message = (e as Error).message;
      }
      expect(v1Message).not.toContain("does not support shared-service");
    });

    test("refusals never echo the registration path", () => {
      const path = roster("shared", SHARED);
      for (const controller of ["v1", "v2", "mcp"] as const) {
        try {
          selectRosterTarget(path, controller);
        } catch (e) {
          expect((e as Error).message).not.toContain("registration.json");
        }
      }
    });

    test("mixed and invalid shared designations throw instead of falling back to v1", () => {
      const mixed = roster("mixed", {
        baseUrl: "http://127.0.0.1:4096",
        ...SHARED,
      });
      const invalid = roster("invalid", {
        shared: { registrationPath: "relative/path.json" },
      });
      expect(() => selectRosterTarget(mixed, "v1")).toThrow(/mixes|validation/);
      expect(() => selectRosterTarget(invalid, "v2")).toThrow(/validation/);
    });
  });

  describe("ensureAndLoadContext: one target, terminal refusals", () => {
    test("valid v1 external via directory loads with no ensure", async () => {
      const dir = join(scratch, "ws");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "spacebus.json"),
        JSON.stringify({
          server: { baseUrl: "http://127.0.0.1:4096" },
          projects: [],
        }),
      );
      let ensured = 0;
      const resolved = await ensureAndLoadContext(dir, undefined, async () => {
        ensured += 1;
      });
      expect(ensured).toBe(0);
      expect(resolved.context.roster.server.baseUrl).toBe(
        "http://127.0.0.1:4096",
      );
      expect(resolved.rosterPath).toBe(
        realpathSync(join(dir, "spacebus.json")),
      );
    });

    test("explicit SPACE_BUS_CONFIG beats the workspace directory (precedence unchanged)", async () => {
      const dir = join(scratch, "ws");
      mkdirSync(dir);
      writeFileSync(
        join(dir, "spacebus.json"),
        JSON.stringify({
          server: { baseUrl: "http://127.0.0.1:4096" },
          projects: [],
        }),
      );
      const envPath = roster("env", { baseUrl: "http://127.0.0.1:4097" });
      process.env["SPACE_BUS_CONFIG"] = envPath;
      const resolved = await ensureAndLoadContext(dir);
      expect(resolved.context.roster.server.baseUrl).toBe(
        "http://127.0.0.1:4097",
      );
    });

    test("the roster path is resolved once: an env change mid-ensure cannot repoint the load", async () => {
      const managedPath = roster("managed", { managed: {} });
      const otherPath = roster("other", { baseUrl: "http://127.0.0.1:4099" });
      process.env["SPACE_BUS_CONFIG"] = managedPath;
      let thrown: Error | undefined;
      try {
        await ensureAndLoadContext(undefined, undefined, async () => {
          process.env["SPACE_BUS_CONFIG"] = otherPath;
        });
      } catch (e) {
        thrown = e as Error;
      }
      // No live managed server exists for managedPath; the load must still
      // be about managedPath, never silently follow the swapped env.
      expect(thrown?.message).toContain("managed.json");
      expect(thrown?.message).not.toContain("other.json");
    });

    for (const via of ["directory", "env", "name"] as const) {
      test(`shared v2 selected via ${via}: refused before ensure/inspect, stale artifacts untouched`, async () => {
        const path = roster("spacebus", SHARED);
        const real = realpathSync(path);
        const artifact = plantStaleArtifact(real);
        let ensured = 0;
        const ensure = async () => {
          ensured += 1;
        };
        let thrown: Error | undefined;
        try {
          if (via === "directory") {
            const dir = join(scratch, "ws");
            mkdirSync(dir);
            writeFileSync(
              join(dir, "spacebus.json"),
              JSON.stringify({
                server: SHARED,
                projects: [],
              }),
            );
            plantStaleArtifact(realpathSync(join(dir, "spacebus.json")));
            await ensureAndLoadContext(dir, undefined, ensure);
          } else if (via === "env") {
            process.env["SPACE_BUS_CONFIG"] = path;
            await ensureAndLoadContext(undefined, undefined, ensure);
          } else {
            expect(registerRoster("v2-target", path)).toEqual({ ok: true });
            await ensureAndLoadContext(undefined, "v2-target", ensure);
          }
        } catch (e) {
          thrown = e as Error;
        }
        expect(thrown?.message).toMatch(/OpenCode v1 controller cannot use/);
        expect(ensured).toBe(0);
        expectUntouched(artifact);
      });
    }

    test("v2 controller flavour of the refusal is the not-yet-supported response", async () => {
      process.env["SPACE_BUS_CONFIG"] = roster("spacebus", SHARED);
      let thrown: Error | undefined;
      try {
        await ensureAndLoadContext(undefined, undefined, undefined, "v2");
      } catch (e) {
        thrown = e as Error;
      }
      expect(thrown?.message).toMatch(/does not support shared-service/);
    });

    test("a managed roster replaced by shared v2 mid-ensure is refused without inspecting discovery", async () => {
      const path = roster("swap", { managed: {} });
      const real = realpathSync(path);
      process.env["SPACE_BUS_CONFIG"] = path;
      const artifact = plantStaleArtifact(real);
      let thrown: Error | undefined;
      try {
        await ensureAndLoadContext(undefined, undefined, async () => {
          writeFileSync(path, JSON.stringify({ server: SHARED, projects: [] }));
        });
      } catch (e) {
        thrown = e as Error;
      }
      expect(thrown?.message).toMatch(/v2 shared service/);
      expectUntouched(artifact);
    });

    test("an invalid or mixed designation is terminal and never reaches ensure", async () => {
      const mixed = roster("mixed", {
        baseUrl: "http://127.0.0.1:4096",
        ...SHARED,
      });
      const mixedManaged = roster("mixed-managed", { managed: {}, ...SHARED });
      let ensured = 0;
      for (const path of [mixed, mixedManaged]) {
        process.env["SPACE_BUS_CONFIG"] = path;
        await expect(
          ensureAndLoadContext(undefined, undefined, async () => {
            ensured += 1;
          }),
        ).rejects.toThrow();
      }
      expect(ensured).toBe(0);
      expect(existsSync(stateDirFor(realpathSync(mixedManaged)))).toBe(false);
    });
  });
});
