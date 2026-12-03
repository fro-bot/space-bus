import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { dirname, join } from "node:path";
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { registryPath } from "./registry";

// Diagnostics reaching an MCP response must never echo an invalid
// SPACE_BUS_CONFIG value (it may carry URL userinfo / secrets) or the raw
// contents of a malformed JSON file. Benign sentinels stand in for secrets;
// every assertion runs across the real in-memory MCP boundary. Selection stays
// terminal: a failed selected target never falls back to the registry default.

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

const USER = "SENTINEL_USER_7f3a";
const PASSWORD = "SENTINEL_PW_91bc";
const RAW = "SENTINEL_RAW_5d2e";
const LEAKS = [USER, PASSWORD, RAW];

let scratch: string;
let fetchCalls: string[];

beforeEach(() => {
  scratch = mkdtempSync(join(tmpdir(), "space-bus-mcp-redaction-"));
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

function textOf(result: unknown): string {
  const content = (result as { content: Array<{ text?: string }> }).content;
  return content.map((c) => c.text ?? "").join("\n");
}

function expectNoLeak(text: string): void {
  for (const leak of LEAKS) expect(text).not.toContain(leak);
  expect(text).not.toContain("user:");
  expect(text).not.toContain("@host.example");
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
    await client.close();
    await server.close();
  }
}

function registry(client: Client, args: Record<string, unknown>) {
  return client.callTool({ name: "bus_registry", arguments: args });
}

async function registerDefault(client: Client): Promise<void> {
  const good = roster("good", { baseUrl: "http://127.0.0.1:4096" });
  expect(
    (await registry(client, { action: "register", name: "good", path: good }))
      .isError,
  ).not.toBe(true);
  expect(
    (await registry(client, { action: "set-default", name: "good" })).isError,
  ).not.toBe(true);
}

for (const spawn of [undefined, "1"] as const) {
  describe(`MCP diagnostic redaction (SPACE_BUS_MCP_SPAWN ${spawn === undefined ? "unset" : "set"})`, () => {
    beforeEach(() => {
      if (spawn !== undefined) process.env["SPACE_BUS_MCP_SPAWN"] = spawn;
    });

    test("URL override with userinfo: fixed 'URL' diagnostic, nothing echoed, no fallback", async () => {
      process.env["SPACE_BUS_CONFIG"] =
        `https://${USER}:${PASSWORD}@host.example/${RAW}/spacebus.json`;
      await withMcp(async (client) => {
        await registerDefault(client);
        const res = await client.callTool({
          name: "bus_roster",
          arguments: {},
        });
        expect(res.isError).toBe(true);
        const text = textOf(res);
        expectNoLeak(text);
        expect(text).toContain("SPACE_BUS_CONFIG");
        expect(text).toMatch(/URL/);
        expect(text).toMatch(/absolute path or start with ~/);
        expect(text).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
    });

    test("relative override: fixed 'relative path' diagnostic, nothing echoed, no fallback", async () => {
      process.env["SPACE_BUS_CONFIG"] = `${RAW}/${PASSWORD}/spacebus.json`;
      await withMcp(async (client) => {
        await registerDefault(client);
        const res = await client.callTool({
          name: "bus_roster",
          arguments: {},
        });
        expect(res.isError).toBe(true);
        const text = textOf(res);
        expectNoLeak(text);
        expect(text).toMatch(/relative/);
        expect(text).toMatch(/absolute path or start with ~/);
        expect(text).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
    });

    test("malformed roster JSON via SPACE_BUS_CONFIG: categorized diagnostic, contents not echoed, no fallback", async () => {
      const bad = join(scratch, "bad.json");
      writeFileSync(bad, `{"server": ${RAW} ${PASSWORD}`);
      process.env["SPACE_BUS_CONFIG"] = bad;
      await withMcp(async (client) => {
        await registerDefault(client);
        const res = await client.callTool({
          name: "bus_roster",
          arguments: {},
        });
        expect(res.isError).toBe(true);
        const text = textOf(res);
        expectNoLeak(text);
        expect(text).toContain("not valid JSON");
        expect(text).toContain("bad.json");
        expect(text).not.toContain("roster: good");
      });
      expect(fetchCalls).toEqual([]);
    });

    test("a registered roster corrupted later: explicit roster param reports no raw contents", async () => {
      const victim = roster("victim", { baseUrl: "http://127.0.0.1:4096" });
      await withMcp(async (client) => {
        expect(
          (
            await registry(client, {
              action: "register",
              name: "victim",
              path: victim,
            })
          ).isError,
        ).not.toBe(true);
        writeFileSync(victim, `${RAW} ${PASSWORD}`);
        const res = await client.callTool({
          name: "bus_roster",
          arguments: { roster: "victim" },
        });
        expect(res.isError).toBe(true);
        expectNoLeak(textOf(res));
        expect(textOf(res)).toContain("not valid JSON");
      });
    });

    test("bus_registry register of a malformed roster file: no raw contents echoed", async () => {
      const bad = join(scratch, "bad-register.json");
      writeFileSync(bad, `{"server": ${RAW} ${PASSWORD}`);
      await withMcp(async (client) => {
        const res = await registry(client, {
          action: "register",
          name: "bad",
          path: bad,
        });
        expect(res.isError).toBe(true);
        expectNoLeak(textOf(res));
        expect(textOf(res)).toContain("not valid JSON");
      });
    });

    test("corrupted registry file: bus_registry list reports a category, not the raw contents", async () => {
      const file = registryPath();
      mkdirSync(dirname(file), { recursive: true });
      writeFileSync(file, `${RAW} ${PASSWORD}`);
      await withMcp(async (client) => {
        const res = await registry(client, { action: "list" });
        expect(res.isError).toBe(true);
        expectNoLeak(textOf(res));
        expect(textOf(res)).toContain("not valid JSON");
      });
    });

    test("control: a valid absolute SPACE_BUS_CONFIG still routes", async () => {
      process.env["SPACE_BUS_CONFIG"] = roster("ok", {
        baseUrl: "http://127.0.0.1:4096",
      });
      await withMcp(async (client) => {
        const res = await client.callTool({
          name: "bus_roster",
          arguments: {},
        });
        expect(res.isError).not.toBe(true);
      });
    });

    test("control: SPACE_BUS_CONFIG unset still falls back to the registry default", async () => {
      await withMcp(async (client) => {
        await registerDefault(client);
        const res = await client.callTool({
          name: "bus_roster",
          arguments: {},
        });
        expect(res.isError).not.toBe(true);
        expect(textOf(res)).toContain("roster: good");
      });
      expect(existsSync(registryPath())).toBe(true);
    });
  });
}
