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
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { discoveryFilePath, stateDirFor } from "./discovery";

// U3, MCP surface: once a target is SELECTED (explicit roster param, session
// active roster, SPACE_BUS_CONFIG, or the registry default) and it is v2 /
// invalid / mixed / failed, the call is terminal — no fallback to another
// roster, no ensure/spawn (with or without SPACE_BUS_MCP_SPAWN), no discovery
// inspection. Driven through the real in-memory MCP round-trip.

const ENV_KEYS = [
  "SPACE_BUS_CONFIG",
  "SPACE_BUS_MCP_SPAWN",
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
const NOT_YET = /MCP facade does not support shared-service targets yet/;

let scratch: string;
let fetchCalls: string[];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "space-bus-mcp-shared-target-"));
  process.env["XDG_CONFIG_HOME"] = join(scratch, "xdg-config");
  process.env["XDG_STATE_HOME"] = join(scratch, "xdg-state");
  delete process.env["SPACE_BUS_CONFIG"];
  delete process.env["SPACE_BUS_MCP_SPAWN"];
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

function roster(name: string, server: unknown): string {
  const path = join(scratch, `${name}.json`);
  writeFileSync(path, JSON.stringify({ server, projects: [] }));
  return path;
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

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ text?: string }> }).content;
  return content[0]?.text ?? "";
}

async function withMcp<T>(fn: (client: Client) => Promise<T>): Promise<T> {
  const { server } = await import("./mcp");
  const [clientTransport, serverTransport] =
    InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test-client", version: "0.0.0" });
  await Promise.all([
    client.connect(clientTransport),
    server.connect(serverTransport),
  ]);
  try {
    return await fn(client);
  } finally {
    // Session state is module-scoped: clear the active roster.
    await client.callTool({
      name: "bus_registry",
      arguments: { action: "list" },
    });
    await client.close();
    await server.close();
  }
}

function call(client: Client, args: Record<string, unknown> = {}) {
  return client.callTool({ name: "bus_roster", arguments: args });
}

async function register(client: Client, name: string, path: string) {
  const res = await client.callTool({
    name: "bus_registry",
    arguments: { action: "register", name, path },
  });
  expect(res.isError).not.toBe(true);
}

for (const spawn of [undefined, "1"] as const) {
  describe(`MCP shared-target gate (SPACE_BUS_MCP_SPAWN ${spawn === undefined ? "unset" : "set"})`, () => {
    beforeEach(() => {
      if (spawn === undefined) delete process.env["SPACE_BUS_MCP_SPAWN"];
      else process.env["SPACE_BUS_MCP_SPAWN"] = spawn;
    });

    test("SPACE_BUS_CONFIG selecting shared v2: not-yet-supported, no fallback to the registry default, no I/O", async () => {
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      const shared = roster("shared", SHARED);
      const artifact = plantStaleArtifact(shared);
      process.env["SPACE_BUS_CONFIG"] = shared;
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toMatch(NOT_YET);
        expect(textOf(res)).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
      expectUntouched(artifact);
    });

    test("mixed designation via SPACE_BUS_CONFIG is terminal (no fallback), and never spawns", async () => {
      const marker = join(scratch, "spawned");
      const mixed = roster("mixed", {
        ...SHARED,
        managed: {
          command: [
            "bun",
            "-e",
            `require("fs").writeFileSync(${JSON.stringify(marker)}, "x")`,
          ],
        },
      });
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      process.env["SPACE_BUS_CONFIG"] = mixed;
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toMatch(/mixes|validation/);
        expect(textOf(res)).not.toContain("roster: good");
      });
      expect(existsSync(marker)).toBe(false);
      expect(existsSync(stateDirFor(realpathSync(mixed)))).toBe(false);
      expect(fetchCalls).toEqual([]);
    });

    test("invalid shared designation is terminal, no fallback", async () => {
      const invalid = roster("invalid", {
        shared: { registrationPath: "relative.json" },
      });
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      process.env["SPACE_BUS_CONFIG"] = invalid;
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toMatch(/validation/);
        expect(textOf(res)).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
    });

    test("an unreadable SPACE_BUS_CONFIG target is a failed target: no fallback to the registry default", async () => {
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      process.env["SPACE_BUS_CONFIG"] = join(scratch, "does-not-exist.json");
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toContain("does-not-exist.json");
        expect(textOf(res)).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
    });

    test("a malformed SPACE_BUS_CONFIG is a selected-but-failed target: no fallback", async () => {
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      process.env["SPACE_BUS_CONFIG"] = "relative/not-absolute.json";
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).not.toContain("roster: good");
      });
    });

    test("SPACE_BUS_CONFIG unset: the registry default still resolves (valid v1 fallback preserved)", async () => {
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      await withMcp(async (client) => {
        await register(client, "good", good);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "good" },
        });
        const res = await call(client);
        expect(res.isError).not.toBe(true);
        expect(textOf(res)).toContain("roster: good");
      });
    });

    test("registry default that is shared v2 (env unset): refused, no further fallback", async () => {
      const shared = roster("shared", SHARED);
      await withMcp(async (client) => {
        await register(client, "shared-one", shared);
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "set-default", name: "shared-one" },
        });
        const res = await call(client);
        expect(res.isError).toBe(true);
        expect(textOf(res)).toMatch(NOT_YET);
      });
      expect(fetchCalls).toEqual([]);
    });

    test("explicit roster param and session-active roster naming v2 are refused, not overridden by a valid SPACE_BUS_CONFIG", async () => {
      const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
      const shared = roster("shared", SHARED);
      const artifact = plantStaleArtifact(shared);
      process.env["SPACE_BUS_CONFIG"] = good;
      await withMcp(async (client) => {
        await register(client, "shared-one", shared);
        const viaParam = await call(client, { roster: "shared-one" });
        expect(viaParam.isError).toBe(true);
        expect(textOf(viaParam)).toMatch(NOT_YET);

        const use = await client.callTool({
          name: "bus_registry",
          arguments: { action: "use", roster: "shared-one" },
        });
        expect(use.isError).not.toBe(true);
        const viaSession = await call(client);
        expect(viaSession.isError).toBe(true);
        expect(textOf(viaSession)).toMatch(NOT_YET);
        expect(textOf(viaSession)).not.toContain(good);
        // Module-scoped session state: unregistering clears the active roster.
        await client.callTool({
          name: "bus_registry",
          arguments: { action: "unregister", name: "shared-one" },
        });
      });
      expect(fetchCalls).toEqual([]);
      expectUntouched(artifact);
    });

    test("all five roster-bearing tools refuse a shared target identically", async () => {
      const shared = roster("shared", SHARED);
      process.env["SPACE_BUS_CONFIG"] = shared;
      const args: Record<string, Record<string, unknown>> = {
        bus_roster: {},
        bus_task: { project: "p", prompt: "x" },
        bus_status: { sessionId: "s" },
        bus_result: { sessionId: "s" },
        bus_wait: { sessionIds: ["s"], timeoutMs: 1 },
      };
      await withMcp(async (client) => {
        for (const [name, a] of Object.entries(args)) {
          const res = await client.callTool({ name, arguments: a });
          expect(res.isError).toBe(true);
          expect(textOf(res)).toMatch(NOT_YET);
        }
      });
      expect(fetchCalls).toEqual([]);
    });

    test("offline registry operations still work while a v2 roster is registered and selected", async () => {
      const shared = roster("shared", SHARED);
      const artifact = plantStaleArtifact(shared);
      await withMcp(async (client) => {
        await register(client, "shared-one", shared);
        const listed = await client.callTool({
          name: "bus_registry",
          arguments: { action: "list" },
        });
        expect(listed.isError).not.toBe(true);
        expect(textOf(listed)).toContain("shared-one");
        const unregistered = await client.callTool({
          name: "bus_registry",
          arguments: { action: "unregister", name: "shared-one" },
        });
        expect(unregistered.isError).not.toBe(true);
      });
      expectUntouched(artifact);
      expect(fetchCalls).toEqual([]);
    });

    test("valid v1 external via SPACE_BUS_CONFIG is unchanged", async () => {
      process.env["SPACE_BUS_CONFIG"] = roster("good", {
        baseUrl: "http://127.0.0.1:4096",
      });
      await withMcp(async (client) => {
        const res = await call(client);
        expect(res.isError).not.toBe(true);
      });
    });
  });
}
