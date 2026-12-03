import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import type { AttachSeams } from "./attach";
import { posixJoin, resolveManagedServer } from "./attach";
import { manifestSchema } from "./config";
import { discoveryFilePath } from "./discovery";

async function sha256Hex16(input: string): Promise<string> {
  const bytes = new TextEncoder().encode(input);
  const digest = await crypto.subtle.digest("SHA-256", bytes);
  const hex = Array.from(new Uint8Array(digest))
    .map((b) => b.toString(16).padStart(2, "0"))
    .join("");
  return hex.slice(0, 16);
}

const ROSTER_PATH = "/home/marcus/proj/spacebus.json";
const DISCOVERY_JSON = JSON.stringify({
  port: 4096,
  pid: 1234,
  identity: "test-identity",
  password: "test-password",
  spawnConfig: { command: ["harness", "serve"] },
  baseUrl: "http://127.0.0.1:4096",
});

function stubFetch(fn: (url: string) => Promise<Response>): void {
  // biome-ignore lint/suspicious/noExplicitAny: test stub, full fetch surface not needed
  globalThis.fetch = fn as any;
}

// A realistic managed-roster document: the resolver must classify THIS
// before it reads any discovery record.
const MANAGED_ROSTER = JSON.stringify({
  server: { managed: { command: ["harness", "serve"] } },
  projects: [],
});

type SeamOverrides = Partial<AttachSeams> & {
  /** Raw text of the roster file (null = unreadable). Default: managed roster. */
  roster?: string | null;
};

/**
 * `readTextFile` in `overrides` is the DISCOVERY reader (only called for
 * `.../discovery.json`); the roster file is served separately so existing
 * discovery fixtures keep their shape and path-recording assertions.
 */
function makeSeams(overrides: SeamOverrides = {}): AttachSeams {
  const { roster, readTextFile, ...rest } = overrides;
  const rosterText = roster === undefined ? MANAGED_ROSTER : roster;
  const readDiscovery = readTextFile ?? (async () => DISCOVERY_JSON);
  return {
    realpath: async (p) => p,
    readTextFile: async (p) =>
      p.endsWith("/discovery.json") ? readDiscovery(p) : rosterText,
    env: async () => null,
    homeDir: async () => "/home/marcus",
    ...rest,
  };
}

let originalFetch: typeof fetch;

beforeEach(() => {
  originalFetch = globalThis.fetch;
});

afterEach(() => {
  globalThis.fetch = originalFetch;
});

describe("resolveManagedServer", () => {
  test("happy path: valid discovery + 200 on /session -> ok, alive:true", async () => {
    stubFetch(async (url) => {
      expect(String(url)).toContain("/session");
      return new Response(null, { status: 200 });
    });

    const seams = makeSeams({
      realpath: async (p) => (p.endsWith("spacebus.json") ? ROSTER_PATH : null),
    });

    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(true);
    if (result.ok) {
      expect(result.baseUrl).toBe("http://127.0.0.1:4096");
      expect(result.credentials).toEqual({
        username: "opencode",
        password: "test-password",
      });
      expect(result.alive).toBe(true);
    }
  });

  test("no discovery file -> ok:false, actionable 'not running' message", async () => {
    const seams = makeSeams({ readTextFile: async () => null });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not running");
    }
  });

  test("malformed discovery JSON -> ok:false", async () => {
    const seams = makeSeams({ readTextFile: async () => "{not json" });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
  });

  test("schema-invalid discovery JSON -> ok:false", async () => {
    const seams = makeSeams({
      readTextFile: async () => JSON.stringify({ foo: "bar" }),
    });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
  });

  test("non-loopback baseUrl -> ok:false, off-machine refusal", async () => {
    const seams = makeSeams({
      readTextFile: async () =>
        JSON.stringify({
          port: 4096,
          pid: 1234,
          identity: "x",
          password: "p",
          spawnConfig: {},
          baseUrl: "http://example.com:4096",
        }),
    });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("off-machine");
    }
  });

  function discoveryWith(baseUrl: string, port: number): string {
    return JSON.stringify({
      port,
      pid: 1234,
      identity: "test-identity",
      password: "test-password",
      spawnConfig: { command: ["harness", "serve"] },
      baseUrl,
    });
  }

  test.each([
    ["http://[::1]:5000", 5000],
    ["http://localhost:6001", 6001],
    ["http://127.0.0.1:4096", 4096],
  ] as const)(
    "attaches to the legitimate loopback form %s with the URL unchanged",
    async (baseUrl, port) => {
      const seen: string[] = [];
      stubFetch(async (url) => {
        seen.push(String(url));
        return new Response(null, { status: 200 });
      });
      const result = await resolveManagedServer(
        "/home/marcus/proj",
        makeSeams({ readTextFile: async () => discoveryWith(baseUrl, port) }),
      );
      expect(result.ok).toBe(true);
      if (result.ok) expect(result.baseUrl).toBe(baseUrl);
      expect(seen).toEqual([`${baseUrl}/session?limit=1`]);
    },
  );

  test.each([
    ["URL port differs from the recorded port", "http://127.0.0.1:4097", 4096],
    ["userinfo in the URL", "http://u:p@127.0.0.1:4096", 4096],
    ["https scheme", "https://127.0.0.1:4096", 4096],
    ["path component", "http://127.0.0.1:4096/other", 4096],
    ["query component", "http://127.0.0.1:4096?x=1", 4096],
    ["non-canonical host spelling", "http://0x7f.1:4096", 4096],
  ] as const)(
    "fails closed with NO request when %s",
    async (_name, baseUrl, port) => {
      let fetchCalls = 0;
      stubFetch(async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      });
      const result = await resolveManagedServer(
        "/home/marcus/proj",
        makeSeams({ readTextFile: async () => discoveryWith(baseUrl, port) }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("refusing to send credentials");
        expect(result.error).not.toContain("test-password");
        expect(result.error).not.toContain("u:p"); // never echo URL userinfo
      }
      expect(fetchCalls).toBe(0);
    },
  );

  test.each([
    ["http://127.0.0.1:4096/", 4096, "http://127.0.0.1:4096/session?limit=1"],
    ["http://[::1]:5000/", 5000, "http://[::1]:5000/session?limit=1"],
  ] as const)(
    "accepted terminal-slash %s requests exactly %s",
    async (baseUrl, port, expected) => {
      const seen: string[] = [];
      stubFetch(async (url) => {
        seen.push(String(url));
        return new Response(null, { status: 200 });
      });
      const result = await resolveManagedServer(
        "/home/marcus/proj",
        makeSeams({ readTextFile: async () => discoveryWith(baseUrl, port) }),
      );
      expect(result.ok).toBe(true);
      expect(seen).toEqual([expected]);
      // The returned (and requested) endpoint is the canonical origin, not the
      // recorded spelling; the record itself is not rewritten.
      if (result.ok) {
        expect(result.baseUrl).toBe(expected.replace("/session?limit=1", ""));
      }
    },
  );

  // Parity with discovery.ts: Zod's url() trims these into a valid URL, but the
  // RAW recorded spelling is what must be canonical (checked before Zod's
  // normalization), so both readers refuse them identically.
  test.each([
    ["leading whitespace", " http://127.0.0.1:4096"],
    ["trailing tab", "http://127.0.0.1:4096\t"],
    ["embedded newline", "http://127.0.0.1:4096/\n"],
  ] as const)(
    "raw spelling with %s is refused before any request",
    async (_name, rawBaseUrl) => {
      let fetchCalls = 0;
      stubFetch(async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      });
      const result = await resolveManagedServer(
        "/home/marcus/proj",
        makeSeams({
          readTextFile: async () => discoveryWith(rawBaseUrl, 4096),
        }),
      );
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("refusing to send credentials");
        expect(result.error).not.toContain("test-password");
      }
      expect(fetchCalls).toBe(0);
    },
  );

  test("a differently-spelled but accepted record resolves to the canonical origin in the result and the request", async () => {
    const seen: string[] = [];
    stubFetch(async (url) => {
      seen.push(String(url));
      return new Response(null, { status: 200 });
    });
    const result = await resolveManagedServer(
      "/home/marcus/proj",
      makeSeams({
        readTextFile: async () => discoveryWith("http://LOCALHOST:6001/", 6001),
      }),
    );
    expect(result.ok && result.baseUrl).toBe("http://localhost:6001");
    expect(seen).toEqual(["http://localhost:6001/session?limit=1"]);
  });

  test("the authenticated liveness probe does not follow redirects", async () => {
    const inits: RequestInit[] = [];
    globalThis.fetch = (async (_url: unknown, init?: RequestInit) => {
      inits.push(init ?? {});
      return new Response(null, {
        status: 302,
        headers: { location: "http://203.0.113.9/steal" }, // TEST-NET-3, synthetic
      });
    }) as unknown as typeof fetch;
    const result = await resolveManagedServer("/home/marcus/proj", makeSeams());
    expect(inits).toHaveLength(1);
    expect(inits[0]?.redirect).toBe("manual");
    expect(result.ok).toBe(false); // a redirect is not "alive"
  });

  test("stale/mismatched creds: fetch->401 -> ok:false, rejected credentials", async () => {
    stubFetch(async () => new Response(null, { status: 401 }));
    const seams = makeSeams();
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("rejected credentials");
    }
  });

  test("dead daemon: fetch throws -> ok:false, 'not answering' message", async () => {
    stubFetch(async () => {
      throw new Error("ECONNREFUSED");
    });
    const seams = makeSeams();
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not answering");
    }
  });

  test("SPACE_BUS_CONFIG override: resolver hashes that path", async () => {
    stubFetch(async () => new Response(null, { status: 200 }));
    const overridePath = "/custom/roster.json";
    const seenPaths: string[] = [];
    const seams = makeSeams({
      env: async (name) => (name === "SPACE_BUS_CONFIG" ? overridePath : null),
      realpath: async (p) => p,
      readTextFile: async (p) => {
        seenPaths.push(p);
        return DISCOVERY_JSON;
      },
    });

    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(true);

    const expectedHash = await sha256Hex16(overridePath);
    expect(seenPaths).toHaveLength(1);
    expect(seenPaths[0]).toContain(expectedHash);
    expect(seenPaths[0]).not.toContain(
      await sha256Hex16("/home/marcus/proj/spacebus.json"),
    );
  });

  test("hash correctness: discovery path uses first-16-hex-of-sha256(rosterPath) layout", async () => {
    const readPaths: string[] = [];
    stubFetch(async () => new Response(null, { status: 200 }));
    const seams = makeSeams({
      realpath: async () => ROSTER_PATH,
      readTextFile: async (p) => {
        readPaths.push(p);
        return DISCOVERY_JSON;
      },
      env: async (name) =>
        name === "XDG_STATE_HOME" ? "/home/marcus/.state" : null,
    });

    await resolveManagedServer("/home/marcus/proj", seams);

    const expectedHash = await sha256Hex16(ROSTER_PATH);
    expect(readPaths[0]).toBe(
      `/home/marcus/.state/space-bus/${expectedHash}/discovery.json`,
    );
  });

  test("SPACE_BUS_CONFIG override: '~/foo/spacebus.json' expands to <home>/foo/... and hashes the expanded path", async () => {
    stubFetch(async () => new Response(null, { status: 200 }));
    const seenPaths: string[] = [];
    const expandedRosterPath = "/home/marcus/foo/spacebus.json";
    const seams = makeSeams({
      env: async (name) =>
        name === "SPACE_BUS_CONFIG" ? "~/foo/spacebus.json" : null,
      homeDir: async () => "/home/marcus",
      realpath: async (p) => p,
      readTextFile: async (p) => {
        seenPaths.push(p);
        return DISCOVERY_JSON;
      },
    });

    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(true);

    const expectedHash = await sha256Hex16(expandedRosterPath);
    expect(seenPaths).toHaveLength(1);
    expect(seenPaths[0]).toContain(expectedHash);
  });

  test("SPACE_BUS_CONFIG override: a URL value -> actionable error", async () => {
    const seams = makeSeams({
      env: async (name) =>
        name === "SPACE_BUS_CONFIG" ? "https://example.com/roster.json" : null,
    });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("absolute filesystem path");
      expect(result.error).toContain("URL");
    }
  });

  test("SPACE_BUS_CONFIG override: a relative value -> actionable error", async () => {
    const seams = makeSeams({
      env: async (name) =>
        name === "SPACE_BUS_CONFIG" ? "relative/roster.json" : null,
    });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("absolute filesystem path");
    }
  });

  test("no spacebus.json at candidate path -> ok:false, actionable error", async () => {
    const seams = makeSeams({ realpath: async () => null });
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("no spacebus.json");
    }
  });

  test("non-401 non-2xx probe response -> ok:false, 'not answering' message", async () => {
    stubFetch(async () => new Response(null, { status: 500 }));
    const seams = makeSeams();
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("not answering");
    }
  });
});

describe("resolveManagedServer roster target gate", () => {
  const LIVE_STALE_DISCOVERY = DISCOVERY_JSON; // a perfectly live-looking record

  /** Seams that record every read and every fetch. */
  function recording(roster: string | null) {
    const reads: string[] = [];
    let fetchCalls = 0;
    stubFetch(async () => {
      fetchCalls += 1;
      return new Response(null, { status: 200 });
    });
    const seams: AttachSeams = {
      realpath: async (p) => p,
      readTextFile: async (p) => {
        reads.push(p);
        return p.endsWith("/discovery.json") ? LIVE_STALE_DISCOVERY : roster;
      },
      env: async () => null,
      homeDir: async () => "/home/marcus",
    };
    return { seams, reads, fetches: () => fetchCalls };
  }

  const REG = "/srv/space-bus/registration.json";

  test("valid v1 managed roster: roster read first, then discovery, then attach", async () => {
    const { seams, reads, fetches } = recording(MANAGED_ROSTER);
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result).toEqual({
      ok: true,
      baseUrl: "http://127.0.0.1:4096",
      credentials: { username: "opencode", password: "test-password" },
      alive: true,
    });
    expect(reads).toHaveLength(2);
    expect(reads[0]).toBe("/home/marcus/proj/spacebus.json");
    expect(reads[1]?.endsWith("/discovery.json")).toBe(true);
    expect(fetches()).toBe(1);
  });

  test("managed roster keeps v1's lenient unknown sibling keys", async () => {
    const { seams } = recording(
      JSON.stringify({ server: { managed: {}, note: "x" }, projects: [] }),
    );
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(true);
  });

  test.each([
    [
      "external (baseUrl) roster",
      { server: { baseUrl: "http://127.0.0.1:4096" }, projects: [] },
      "externally managed",
    ],
    [
      "valid v2 shared roster",
      { server: { shared: { registrationPath: REG } }, projects: [] },
      "shared",
    ],
    [
      "shared mixed with managed",
      {
        server: { shared: { registrationPath: REG }, managed: {} },
        projects: [],
      },
      "mixes",
    ],
    [
      "shared mixed with baseUrl",
      {
        server: {
          shared: { registrationPath: REG },
          baseUrl: "http://127.0.0.1:4096",
        },
        projects: [],
      },
      "mixes",
    ],
    [
      "baseUrl and managed together",
      {
        server: { baseUrl: "http://127.0.0.1:4096", managed: {} },
        projects: [],
      },
      "not both",
    ],
    ["empty server block", { server: {}, projects: [] }, "none was present"],
    [
      "non-object server",
      { server: "nope", projects: [] },
      "must be an object",
    ],
    ["missing server block", { projects: [] }, "must be an object"],
    [
      "invalid shared designation",
      { server: { shared: { registrationPath: "relative/x" } }, projects: [] },
      "invalid v2 shared-service designation",
    ],
    [
      "shared with extra keys",
      {
        server: { shared: { registrationPath: REG, password: "hunter2" } },
        projects: [],
      },
      "invalid v2 shared-service designation",
    ],
    ["non-object roster document", ["x"], "must be an object"],
  ] as const)(
    "%s fails closed before any discovery read, even with a live stale record",
    async (_name, doc, expected) => {
      const { seams, reads, fetches } = recording(JSON.stringify(doc));
      const result = await resolveManagedServer("/home/marcus/proj", seams);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain(expected);
        expect(result.error).not.toContain("test-password");
        expect(result.error).not.toContain("hunter2");
        expect(result.error).not.toContain(REG);
      }
      // Only the roster itself was read: no discovery record, no v2
      // registration file, no probe.
      expect(reads).toEqual(["/home/marcus/proj/spacebus.json"]);
      expect(fetches()).toBe(0);
    },
  );

  // The v1 `managed` value is validated against the SAME shape config.ts's
  // serverConfigSchema uses (managedServerConfigSchema ≡ contract's
  // managedSpawnConfigSchema), not merely key presence.
  test.each([
    ["managed: null", null],
    ["managed: a string", "harness serve"],
    ["managed: a number", 1],
    ["managed: true", true],
    ["managed: an array", []],
    ["command is a string", { command: "harness serve" }],
    ["command has a non-string entry", { command: ["harness", 1] }],
    ["command is null", { command: null }],
    ["cwd is a number", { cwd: 7 }],
    ["port is negative", { port: -1 }],
    ["port is fractional", { port: 1.5 }],
    ["port is a string", { port: "4096" }],
  ] as const)(
    "invalid v1 managed value (%s) fails closed before any discovery read",
    async (_name, managed) => {
      const { seams, reads, fetches } = recording(
        JSON.stringify({ server: { managed }, projects: [] }),
      );
      const result = await resolveManagedServer("/home/marcus/proj", seams);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error).toContain("invalid `managed`");
        expect(result.error).not.toContain("test-password");
        expect(result.error).not.toContain("harness");
      }
      expect(reads).toEqual(["/home/marcus/proj/spacebus.json"]);
      expect(fetches()).toBe(0);
    },
  );

  test.each([
    ["empty managed block", {}],
    ["command only", { command: ["harness", "serve"] }],
    ["cwd and port 0", { cwd: "/srv/w", port: 0 }],
    ["unknown sibling keys inside managed (v1 leniency)", { extra: true }],
  ] as const)(
    "legitimate v1 managed value (%s) still attaches",
    async (_name, managed) => {
      const { seams, reads } = recording(
        JSON.stringify({ server: { managed }, projects: [] }),
      );
      const result = await resolveManagedServer("/home/marcus/proj", seams);
      expect(result.ok).toBe(true);
      expect(reads).toHaveLength(2);
    },
  );

  test.each([
    [
      "rejected promise",
      async () => {
        throw new Error("EACCES /secret/path password=hunter2");
      },
    ],
    [
      "synchronous throw",
      (() => {
        throw new Error("EACCES /secret/path password=hunter2");
      }) as unknown as AttachSeams["readTextFile"],
    ],
    ["non-Error rejection", async () => Promise.reject("hunter2 raw string")],
  ] as const)(
    "a roster read that throws (%s) is a fixed ok:false result, never a throw or a leak",
    async (_name, readTextFile) => {
      let discoveryReads = 0;
      let fetchCalls = 0;
      stubFetch(async () => {
        fetchCalls += 1;
        return new Response(null, { status: 200 });
      });
      const seams: AttachSeams = {
        realpath: async (p) => p,
        readTextFile: async (p) => {
          if (p.endsWith("/discovery.json")) {
            discoveryReads += 1;
            return LIVE_STALE_DISCOVERY;
          }
          return readTextFile(p);
        },
        env: async () => null,
        homeDir: async () => "/home/marcus",
      };
      const result = await resolveManagedServer("/home/marcus/proj", seams);
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(Object.keys(result).sort()).toEqual(["error", "ok"]);
        expect(result.error).toContain("could not read");
        expect(result.error).not.toContain("hunter2");
        expect(result.error).not.toContain("/secret/path");
        expect(result.error).not.toContain("EACCES");
      }
      expect(discoveryReads).toBe(0);
      expect(fetchCalls).toBe(0);
    },
  );

  test("unreadable roster fails closed before any discovery read", async () => {
    const { seams, reads, fetches } = recording(null);
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("could not read");
    expect(reads).toEqual(["/home/marcus/proj/spacebus.json"]);
    expect(fetches()).toBe(0);
  });

  test("malformed roster JSON fails closed before any discovery read", async () => {
    const { seams, reads, fetches } = recording("{not json");
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("not valid JSON");
    expect(reads).toEqual(["/home/marcus/proj/spacebus.json"]);
    expect(fetches()).toBe(0);
  });

  test("absent roster: error with no reads at all", async () => {
    const { seams, reads, fetches } = recording(MANAGED_ROSTER);
    const result = await resolveManagedServer("/home/marcus/proj", {
      ...seams,
      realpath: async () => null,
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).toContain("no spacebus.json");
    expect(reads).toEqual([]);
    expect(fetches()).toBe(0);
  });

  test("failure results carry only { ok:false, error } (no credentials/baseUrl leak)", async () => {
    const { seams } = recording(
      JSON.stringify({ server: { baseUrl: "http://127.0.0.1:4096" } }),
    );
    const result = await resolveManagedServer("/home/marcus/proj", seams);
    expect(Object.keys(result).sort()).toEqual(["error", "ok"]);
  });
});

describe("attach managed gate <-> config.ts serverConfigSchema parity", () => {
  test.each([
    null,
    "x",
    1,
    [],
    {},
    { command: ["a"] },
    { command: "a" },
    { command: [1] },
    { cwd: 1 },
    { port: -1 },
    { port: 1.5 },
    { port: 0 },
    { extra: true },
  ] as const)(
    "accepts/rejects `managed: %p` exactly as the v1 config schema does",
    async (managed) => {
      const doc = { server: { managed }, projects: [] };
      const configAccepts = manifestSchema.safeParse(doc).success;
      stubFetch(async () => new Response(null, { status: 200 }));
      const result = await resolveManagedServer(
        "/home/marcus/proj",
        makeSeams({ roster: JSON.stringify(doc) }),
      );
      expect(result.ok).toBe(configAccepts);
    },
  );
});

describe("attach.ts <-> discovery.ts discovery-path parity", () => {
  test("attach's computed discovery path matches discoveryFilePath() for sample roster paths", async () => {
    const homeDir = "/home/marcus";
    const xdgStateHome = "/home/marcus/.state-home";
    const originalXdgStateHome = process.env["XDG_STATE_HOME"];
    const originalHome = process.env["HOME"];
    process.env["XDG_STATE_HOME"] = xdgStateHome;
    process.env["HOME"] = homeDir;

    try {
      const samplePaths = [
        "/home/marcus/proj/spacebus.json",
        "/home/marcus/other-proj/spacebus.json",
        "/tmp/weird path/spacebus.json",
      ];

      for (const rosterPath of samplePaths) {
        const readPaths: string[] = [];
        const testSeams = makeSeams({
          homeDir: async () => homeDir,
          env: async (name) =>
            name === "XDG_STATE_HOME" ? xdgStateHome : null,
          realpath: async () => rosterPath,
          readTextFile: async (p) => {
            readPaths.push(p);
            return DISCOVERY_JSON;
          },
        });
        stubFetch(async () => new Response(null, { status: 200 }));

        await resolveManagedServer("/irrelevant", testSeams);

        expect(readPaths).toHaveLength(1);
        expect(readPaths[0]).toBe(discoveryFilePath(rosterPath));
      }
    } finally {
      if (originalXdgStateHome === undefined) {
        delete process.env["XDG_STATE_HOME"];
      } else {
        process.env["XDG_STATE_HOME"] = originalXdgStateHome;
      }
      if (originalHome === undefined) {
        delete process.env["HOME"];
      } else {
        process.env["HOME"] = originalHome;
      }
    }
  });
});

describe("posixJoin", () => {
  test("preserves leading slash from first part, strips trailing slashes", () => {
    expect(posixJoin("/home/marcus", ".local", "state")).toBe(
      "/home/marcus/.local/state",
    );
  });

  test("strips leading and trailing slashes on non-first parts", () => {
    expect(posixJoin("/a/", "/b/", "c")).toBe("/a/b/c");
  });

  test("collapses runs of slashes without regex backtracking", () => {
    expect(posixJoin("/a///", "//b//c", "d")).toBe("/a/b/c/d");
  });

  test("filters out empty segments", () => {
    expect(posixJoin("/a", "", "/b", "///", "c")).toBe("/a/b/c");
  });

  test("produces relative path when first part has no leading slash", () => {
    expect(posixJoin("a", "b/", "/c")).toBe("a/b/c");
  });

  test("matches discovery.json path shape", () => {
    expect(
      posixJoin(
        "/home/marcus/.state",
        "space-bus",
        "deadbeefcafef00d",
        "discovery.json",
      ),
    ).toBe("/home/marcus/.state/space-bus/deadbeefcafef00d/discovery.json");
  });
});
