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
import { discoveryFilePath, stateDirFor } from "./discovery";
import { serverV1 } from "./plugin-v1";
import { setupV2, type V2SetupContext } from "./plugin-v2";
import { registerRoster, setDefaultRoster } from "./registry";

// U3, plugin adapters: the real v1 (`serverV1`) and v2 (`setupV2`) entries
// resolve ONE target per tool call. A selected v2/invalid/mixed target is
// refused before ensure/inspect/credentials, with a controller-specific
// message: the v1 controller gets a controller-first refusal, the v2
// controller the distinct not-yet-supported response (U4/U6 pending).

const ENV_KEYS = [
  "SPACE_BUS_CONFIG",
  "XDG_CONFIG_HOME",
  "XDG_STATE_HOME",
] as const;
const ORIGINAL_ENV = Object.fromEntries(
  ENV_KEYS.map((k) => [k, process.env[k]]),
);
const ORIGINAL_FETCH = globalThis.fetch;

const SHARED = {
  shared: { registrationPath: "/var/empty/space-bus/registration.json" },
};
const V1_REFUSAL = /OpenCode v1 controller cannot use/;
const V2_NOT_YET =
  /OpenCode v2 controller does not support shared-service targets yet/;

let scratch: string;
let fetchCalls: string[];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "space-bus-plugin-target-"));
  process.env["XDG_CONFIG_HOME"] = join(scratch, "xdg-config");
  process.env["XDG_STATE_HOME"] = join(scratch, "xdg-state");
  delete process.env["SPACE_BUS_CONFIG"];
  fetchCalls = [];
  globalThis.fetch = (async (input: string | URL | Request) => {
    fetchCalls.push(typeof input === "string" ? input : input.toString());
    return new Response(JSON.stringify([]), { status: 200 });
  }) as typeof fetch;
});

afterEach(() => {
  globalThis.fetch = ORIGINAL_FETCH;
  rmSync(scratch, { recursive: true, force: true });
  for (const k of ENV_KEYS) {
    const v = ORIGINAL_ENV[k];
    if (v === undefined) delete process.env[k];
    else process.env[k] = v;
  }
});

function workspace(name: string, server: unknown): string {
  const dir = join(scratch, name);
  mkdirSync(dir, { recursive: true });
  writeFileSync(
    join(dir, "spacebus.json"),
    JSON.stringify({ server, projects: [] }),
  );
  return dir;
}

function plantStaleArtifact(rosterPath: string) {
  const file = discoveryFilePath(realpathSync(rosterPath));
  mkdirSync(dirname(file), { recursive: true });
  const content = JSON.stringify({ pid: 2147483646, stale: true });
  writeFileSync(file, content);
  return { file, content };
}

function expectUntouched(artifact: { file: string; content: string }): void {
  expect(existsSync(artifact.file)).toBe(true);
  expect(readFileSync(artifact.file, "utf8")).toBe(artifact.content);
}

type Outcome = { threw: boolean; text: string };

/** Runs a roster-bearing tool through the REAL v1 adapter. */
async function runV1(
  directory: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Outcome> {
  const hooks = await serverV1({ directory });
  try {
    const out = await hooks.tool[tool]?.execute(args, { directory });
    return {
      threw: false,
      text: typeof out === "string" ? (out ?? "") : (out?.output ?? ""),
    };
  } catch (e) {
    return { threw: true, text: (e as Error).message };
  }
}

/** Runs a roster-bearing tool through the REAL v2 adapter. */
async function runV2(
  directory: string,
  tool: string,
  args: Record<string, unknown>,
): Promise<Outcome> {
  const tools = new Map<
    string,
    (input: unknown) => Promise<{ content: string }>
  >();
  const ctx = {
    location: { directory },
    tool: {
      async transform(cb: (editor: { add(t: never): void }) => void) {
        cb({
          add: (t: {
            name: string;
            execute: (i: unknown) => Promise<{ content: string }>;
          }) => tools.set(t.name, (i) => t.execute(i)),
        } as never);
        return { dispose: async () => {} };
      },
    },
  } as unknown as V2SetupContext;
  await setupV2(ctx);
  try {
    const out = await tools.get(tool)?.(args);
    return { threw: false, text: out?.content ?? "" };
  } catch (e) {
    return { threw: true, text: (e as Error).message };
  }
}

const TOOL_ARGS: Record<string, Record<string, unknown>> = {
  bus_roster: {},
  bus_task: { project: "p", prompt: "x" },
  bus_status: { sessionId: "s" },
  bus_result: { sessionId: "s" },
  bus_wait: { sessionIds: ["s"], timeoutMs: 1 },
};

describe("plugin adapters: shared v2 selected via the workspace directory", () => {
  for (const tool of Object.keys(TOOL_ARGS)) {
    test(`${tool}: v1 controller refuses controller-first; v2 controller says not yet supported; stale artifacts untouched`, async () => {
      const dir = workspace("ws", SHARED);
      const artifact = plantStaleArtifact(join(dir, "spacebus.json"));

      const v1 = await runV1(dir, tool, TOOL_ARGS[tool] ?? {});
      expect(v1.threw).toBe(true);
      expect(v1.text).toMatch(V1_REFUSAL);

      const v2 = await runV2(dir, tool, TOOL_ARGS[tool] ?? {});
      expect(v2.threw).toBe(true);
      expect(v2.text).toMatch(V2_NOT_YET);
      expect(v2.text).not.toMatch(V1_REFUSAL);

      expect(fetchCalls).toEqual([]);
      expectUntouched(artifact);
    });
  }
});

describe("plugin adapters: terminal, no fallback", () => {
  test("a shared workspace roster is refused even when a valid registry default exists", async () => {
    const good = workspace("good", { baseUrl: "http://127.0.0.1:4096" });
    expect(registerRoster("good", join(good, "spacebus.json"))).toEqual({
      ok: true,
    });
    expect(setDefaultRoster("good")).toEqual({ ok: true });
    const dir = workspace("ws", SHARED);
    const v1 = await runV1(dir, "bus_roster", {});
    expect(v1.threw).toBe(true);
    expect(v1.text).toMatch(V1_REFUSAL);
    expect(fetchCalls).toEqual([]);
  });

  test("an explicit roster name resolving to shared v2 is refused (both controllers)", async () => {
    const shared = workspace("shared", SHARED);
    const good = workspace("good", { baseUrl: "http://127.0.0.1:4096" });
    expect(registerRoster("shared-one", join(shared, "spacebus.json"))).toEqual(
      {
        ok: true,
      },
    );
    const artifact = plantStaleArtifact(join(shared, "spacebus.json"));
    const v1 = await runV1(good, "bus_roster", { roster: "shared-one" });
    expect(v1.threw && V1_REFUSAL.test(v1.text)).toBe(true);
    const v2 = await runV2(good, "bus_roster", { roster: "shared-one" });
    expect(v2.threw && V2_NOT_YET.test(v2.text)).toBe(true);
    expect(fetchCalls).toEqual([]);
    expectUntouched(artifact);
  });

  test("mixed designation in a workspace roster is refused without spawning", async () => {
    const marker = join(scratch, "spawned");
    const dir = workspace("mixed", {
      ...SHARED,
      managed: {
        command: [
          "bun",
          "-e",
          `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
        ],
      },
    });
    for (const run of [runV1, runV2]) {
      const out = await run(dir, "bus_roster", {});
      expect(out.threw).toBe(true);
      expect(out.text).toMatch(/mixes|validation/);
    }
    expect(existsSync(marker)).toBe(false);
    expect(
      existsSync(stateDirFor(realpathSync(join(dir, "spacebus.json")))),
    ).toBe(false);
  });

  test("valid v1 external roster is unchanged on both controllers (SPACE_BUS_CONFIG beats the directory)", async () => {
    const dir = workspace("ws", SHARED); // would be refused if selected
    const envDir = workspace("env", { baseUrl: "http://127.0.0.1:4096" });
    process.env["SPACE_BUS_CONFIG"] = join(envDir, "spacebus.json");
    for (const run of [runV1, runV2]) {
      const out = await run(dir, "bus_roster", {});
      expect(out.threw).toBe(false);
    }
  });
});
