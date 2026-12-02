import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { loadContext } from "./config";
import {
  answerQuestion,
  type CoreOpts,
  createDispatchMessageId,
  type DispatchArgs,
  deriveSessionState,
  dispatch,
  messages,
  questions,
  result,
  roster,
  snapshot,
  status,
  toDispatchArgs,
  wait,
} from "./core";

const ORIGINAL_ENV = process.env["SPACE_BUS_CONFIG"];
const ORIGINAL_FETCH = globalThis.fetch;

let dirA: string;
let dirB: string;
let configDir: string;

function writeRoster(): void {
  const rosterPath = join(configDir, "spacebus.json");
  writeFileSync(
    rosterPath,
    JSON.stringify({
      server: { baseUrl: "http://127.0.0.1:4096" },
      projects: [
        { name: "alpha", path: dirA, description: "Alpha project" },
        { name: "beta", path: dirB, description: "Beta project" },
      ],
    }),
  );
  process.env["SPACE_BUS_CONFIG"] = rosterPath;
}

/** Fresh per-call context built from the current test roster (mirrors what
 * an adapter would get from config's loadContext per call). */
function ctx(): CoreOpts {
  return { context: loadContext() };
}

async function callRoster() {
  return roster(ctx());
}

async function callDispatch(args: DispatchArgs) {
  return dispatch(args, ctx());
}

async function callStatus(sessionId: string) {
  return status(sessionId, ctx());
}

async function callResult(sessionId: string) {
  return result(sessionId, ctx());
}

/** Route table keyed by "METHOD path" (path is whatever follows baseUrl). Values
 * are either a Response-shaping descriptor or a function producing one, so
 * individual tests can special-case by call count / body. */
type RouteHandler = (init?: RequestInit) => {
  status?: number;
  body?: unknown;
};

function mockFetch(routes: Record<string, RouteHandler>): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const url = typeof input === "string" ? input : input.toString();
    const path = url.replace("http://127.0.0.1:4096", "");
    const method = (init?.method ?? "GET").toUpperCase();
    const key = `${method} ${path}`;
    const handler =
      routes[key] ??
      routes[path] ?? // fallback: method-agnostic match
      undefined;
    if (!handler) {
      return new Response(JSON.stringify([]), { status: 404 });
    }
    const { status: s = 200, body } = handler(init);
    if (s === 204) return new Response(null, { status: 204 });
    return new Response(JSON.stringify(body ?? []), { status: s });
  }) as unknown as typeof fetch;
}

function rejectingFetch(message: string): typeof fetch {
  return (async () => {
    throw new Error(message);
  }) as unknown as typeof fetch;
}

beforeEach(() => {
  dirA = mkdtempSync(join(tmpdir(), "space-bus-core-alpha-"));
  dirB = mkdtempSync(join(tmpdir(), "space-bus-core-beta-"));
  configDir = mkdtempSync(join(tmpdir(), "space-bus-core-config-"));
  writeRoster();
});

afterEach(() => {
  rmSync(dirA, { recursive: true, force: true });
  rmSync(dirB, { recursive: true, force: true });
  rmSync(configDir, { recursive: true, force: true });
  globalThis.fetch = ORIGINAL_FETCH;
  if (ORIGINAL_ENV === undefined) {
    delete process.env["SPACE_BUS_CONFIG"];
  } else {
    process.env["SPACE_BUS_CONFIG"] = ORIGINAL_ENV;
  }
});

describe("roster()", () => {
  test("ok:true with project entries on success", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/status": () => ({ body: { ses_1: { type: "busy" } } }),
      "GET /session?limit=101": () => ({
        body: [{ id: "ses_1" }, { id: "ses_2" }],
      }),
    });
    const res = await callRoster();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.projects).toHaveLength(2);
    const alpha = res.projects.find((p) => p.name === "alpha");
    expect(alpha?.pathExists).toBe(true);
    expect(alpha?.busyCount).toBe(1);
    expect(alpha?.sessionCount).toBe(2);
    expect(alpha?.sessionCountCapped).toBe(false);
  });

  test("network refused: still ok:true, statusError set per-project (fail soft)", async () => {
    globalThis.fetch = rejectingFetch("connect ECONNREFUSED 127.0.0.1:4096");
    const res = await callRoster();
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.projects).toHaveLength(2);
    for (const p of res.projects) {
      expect(p.pathExists).toBe(true);
      expect(p.statusError).toBe("status=599/599");
      expect(p.busyCount).toBeUndefined();
    }
  });
});

describe("toDispatchArgs", () => {
  test("empty-string sessionId -> ok:false, distinct from missing project", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "",
      project: "alpha",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe("space-bus: sessionId must be a non-empty string");
  });

  test("neither project nor sessionId -> ok:false, project-required error", () => {
    const res = toDispatchArgs({ prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe(
      "space-bus: project is required when starting a new session",
    );
  });

  test("valid new-session shape ({prompt, project}) -> ok:true, project narrowed", () => {
    const res = toDispatchArgs({ prompt: "hi", project: "alpha" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.project).toBe("alpha");
    expect(res.prompt).toBe("hi");
  });

  test("valid steer shape ({prompt, sessionId}) -> ok:true", () => {
    const res = toDispatchArgs({ prompt: "hi", sessionId: "ses_1" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessionId).toBe("ses_1");
  });

  test("sessionId + project both present -> ok:true (mismatch guard is dispatch's job, not the validator's)", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "ses_1",
      project: "beta",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessionId).toBe("ses_1");
    expect(res.project).toBe("beta");
  });
});

describe("dispatch() new-session", () => {
  test("ok:true mode new on successful create + prompt_async", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_new_1" } }),
      "POST /session/ses_new_1/prompt_async": () => ({ status: 204 }),
    });
    const res = await callDispatch({ project: "alpha", prompt: "hello" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessionId).toBe("ses_new_1");
    expect(res.project).toBe("alpha");
    expect(res.mode).toBe("new");
  });

  test("unknown project: ok:false naming valid projects", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callDispatch({ project: "nonexistent", prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain('unknown project "nonexistent"');
    expect(res.error).toContain("alpha");
    expect(res.error).toContain("beta");
  });

  test("empty-string sessionId: ok:false distinct from missing project", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callDispatch({
      project: "alpha",
      sessionId: "",
      prompt: "hi",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toBe("space-bus: sessionId must be a non-empty string");
  });
});

describe("dispatch() steering", () => {
  function mockSessionLookup(owner: "alpha" | "beta"): RouteHandler {
    const directory = owner === "alpha" ? dirA : dirB;
    return () => ({ body: { id: "ses_steer", directory } });
  }

  test("pending question present -> question-reply mode", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": mockSessionLookup("alpha"),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
      "POST /question/q_1/reply": () => ({ status: 200, body: {} }),
    });
    const res = await callDispatch({ sessionId: "ses_steer", prompt: "yes" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("question-reply");
    expect(res.sessionId).toBe("ses_steer");
    expect(res.project).toBe("alpha");
  });

  test("no pending question -> follow-up mode", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": mockSessionLookup("alpha"),
      "GET /question": () => ({ body: [] }),
      "POST /session/ses_steer/prompt_async": () => ({ status: 204 }),
    });
    const res = await callDispatch({ sessionId: "ses_steer", prompt: "more" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("follow-up");
  });

  test("project mismatch guard: ok:false naming both projects", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": mockSessionLookup("alpha"),
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      project: "beta",
      prompt: "hi",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("alpha");
    expect(res.error).toContain("beta");
    expect(res.error).toContain("ses_steer");
  });
});

describe("deriveSessionState()", () => {
  test("busy -> running", () => {
    expect(deriveSessionState({ busy: true, resolved: true })).toBe("running");
  });

  test("not-busy + resolved -> complete", () => {
    expect(deriveSessionState({ busy: false, resolved: true })).toBe(
      "complete",
    );
  });

  test("pendingQuestion present -> blocked", () => {
    expect(
      deriveSessionState({
        busy: false,
        resolved: true,
        pendingQuestion: { preview: "q", options: [] },
      }),
    ).toBe("blocked");
  });

  test("unresolved -> not_found", () => {
    expect(deriveSessionState({ busy: false, resolved: false })).toBe(
      "not_found",
    );
  });

  test("failed -> failed", () => {
    expect(
      deriveSessionState({ busy: false, resolved: true, failed: true }),
    ).toBe("failed");
  });

  test("busy AND pendingQuestion -> blocked (not running)", () => {
    expect(
      deriveSessionState({
        busy: true,
        resolved: true,
        pendingQuestion: { preview: "q", options: [] },
      }),
    ).toBe("blocked");
  });

  test("not-busy AND pendingQuestion -> blocked (not complete)", () => {
    expect(
      deriveSessionState({
        busy: false,
        resolved: true,
        pendingQuestion: { preview: "q", options: [] },
      }),
    ).toBe("blocked");
  });

  test("unresolved AND busy -> not_found (unresolved wins)", () => {
    expect(deriveSessionState({ busy: true, resolved: false })).toBe(
      "not_found",
    );
  });

  test("failed AND busy -> failed (failed wins over running)", () => {
    expect(
      deriveSessionState({ busy: true, resolved: true, failed: true }),
    ).toBe("failed");
  });

  test("resultAvailable-equivalent: state is complete only when not busy, no question, resolved, not failed", () => {
    const complete = deriveSessionState({ busy: false, resolved: true });
    const running = deriveSessionState({ busy: true, resolved: true });
    const blocked = deriveSessionState({
      busy: false,
      resolved: true,
      pendingQuestion: { preview: "q", options: [] },
    });
    expect(complete).toBe("complete");
    expect(running).not.toBe("complete");
    expect(blocked).not.toBe("complete");
  });
});

describe("status()", () => {
  test("busy session with pendingQuestion populated", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA, title: "My session" },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "busy" } } }),
      "GET /session/ses_1/todo": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /question": () => ({
        body: [
          {
            id: "q_1",
            sessionID: "ses_1",
            questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }],
          },
        ],
      }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callStatus("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.busy).toBe(true);
    expect(res.pendingQuestion?.preview).toBe("Proceed?");
    expect(res.pendingQuestion?.options).toEqual(["Yes"]);
  });

  test("fetch throwing resolves ok:false (never rejects)", async () => {
    globalThis.fetch = rejectingFetch("network down");
    await expect(callStatus("ses_1")).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );
  });

  test("busy session: state is running, existing fields unchanged", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA, title: "My session" },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "busy" } } }),
      "GET /session/ses_1/todo": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /question": () => ({ body: [] }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callStatus("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state).toBe("running");
    expect(res.busy).toBe(true);
    expect(res.title).toBe("My session");
    expect(res.pendingQuestion).toBeUndefined();
  });

  test("idle session: state is complete, existing fields unchanged", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA, title: "My session" },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/todo": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /question": () => ({ body: [] }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callStatus("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state).toBe("complete");
    expect(res.resultAvailable).toBe(true);
    expect(res.busy).toBe(false);
    expect(res.diff).toEqual({ files: 0, additions: 0, deletions: 0 });
  });

  test("blocked session (pendingQuestion): state is blocked, existing fields unchanged", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA, title: "My session" },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "busy" } } }),
      "GET /session/ses_1/todo": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /question": () => ({
        body: [
          {
            id: "q_1",
            sessionID: "ses_1",
            questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }],
          },
        ],
      }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callStatus("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.state).toBe("blocked");
    expect(res.resultAvailable).toBe(false);
    expect(res.busy).toBe(true);
    expect(res.pendingQuestion?.preview).toBe("Proceed?");
  });
});

describe("result()", () => {
  test("busy session -> ok:false 'still running'", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "busy" } } }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("still running");
  });

  test("idle session: assistant text extracted from /message", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/message?limit=50": () => ({
        body: [
          {
            info: { role: "user" },
            parts: [{ type: "text", text: "hi" }],
          },
          {
            info: { role: "assistant" },
            parts: [{ type: "text", text: "Done!" }],
          },
        ],
      }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.text).toBe("Done!");
  });

  test("diff tier (a): non-empty /diff -> diffSource session", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/message?limit=50": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({
        body: [{ file: "a.ts", additions: 1, deletions: 0 }],
      }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.diffSource).toBe("session");
    expect(res.diff).toEqual([{ file: "a.ts", additions: 1, deletions: 0 }]);
  });

  test("diff tier (b): empty bare diff, session.summary.diffs populated -> session", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": (init) => {
        // this route is hit twice: once via findSessionDirectory, once via
        // fetchDiffWithFallback's sessionRes fetch. Both need the same shape
        // but the summary is only relevant for the second use — return it
        // regardless since findSessionDirectory only reads .directory.
        void init;
        return {
          body: {
            id: "ses_1",
            directory: dirA,
            summary: {
              diffs: [{ file: "b.ts", additions: 2, deletions: 1 }],
            },
          },
        };
      },
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/message?limit=50": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.diffSource).toBe("session");
    expect(res.diff).toEqual([{ file: "b.ts", additions: 2, deletions: 1 }]);
  });

  test("diff tier (c): both empty, per-turn diffs aggregate with last-turn-wins", async () => {
    const turnMessages = [
      {
        info: {
          role: "user",
          summary: {
            diffs: [{ file: "c.ts", additions: 1, deletions: 0 }],
          },
        },
        parts: [],
      },
      {
        info: {
          role: "user",
          summary: {
            diffs: [{ file: "c.ts", additions: 5, deletions: 2 }],
          },
        },
        parts: [],
      },
    ];
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/message?limit=50": () => ({ body: turnMessages }),
      "GET /session/ses_1/message?limit=100": () => ({ body: turnMessages }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /vcs/status": () => ({ body: [] }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.diffSource).toBe("turns");
    expect(res.diff).toEqual([{ file: "c.ts", additions: 5, deletions: 2 }]);
  });

  test("diff tier (d): all empty, falls back to /vcs/status -> working-tree", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_1": () => ({
        body: { id: "ses_1", directory: dirA },
      }),
      "GET /session/status": () => ({ body: { ses_1: { type: "idle" } } }),
      "GET /session/ses_1/message?limit=50": () => ({ body: [] }),
      "GET /session/ses_1/diff": () => ({ body: [] }),
      "GET /vcs/status": () => ({
        body: [{ file: "d.ts", additions: 1, deletions: 1, status: "M" }],
      }),
    });
    const res = await callResult("ses_1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.diffSource).toBe("working-tree");
    expect(res.diff).toEqual([
      { file: "d.ts", additions: 1, deletions: 1, status: "M" },
    ]);
  });
});

describe("DispatchArgs type-level exclusivity", () => {
  test("bare {prompt} is a compile error (neither project nor sessionId)", () => {
    // @ts-expect-error — DispatchArgs requires project or sessionId.
    const bad: Parameters<typeof dispatch>[0] = { prompt: "hi" };
    expect(bad).toBeDefined();
  });
});

describe("never-throw contract", () => {
  test("every exported function resolves {ok:false} when fetch hard-rejects", async () => {
    globalThis.fetch = rejectingFetch("hard rejection");

    await expect(callRoster()).resolves.toEqual(
      expect.objectContaining({ ok: true }), // roster fails soft per-project
    );
    await expect(
      callDispatch({ project: "alpha", prompt: "hi" }),
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
    await expect(callStatus("ses_x")).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );
    await expect(callResult("ses_x")).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );
  });
});

describe("context validation boundary", () => {
  test("non-localhost baseUrl -> ok:false citing the localhost rule, no fetch attempted", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const badContext = {
      roster: {
        server: { baseUrl: "http://example.com:4096" },
        projects: [
          {
            name: "alpha",
            path: dirA,
            description: "Alpha",
            expandedPath: dirA,
            exists: true,
          },
        ],
      },
    };

    const res = await roster({ context: badContext });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("localhost");
    expect(fetchCalled).toBe(false);
  });

  test("malformed roster (missing projects, wrong types) -> ok:false, never throws", async () => {
    const malformed = {
      roster: {
        server: { baseUrl: "http://127.0.0.1:4096" },
        // projects omitted entirely, and later a wrong-typed variant
      },
    };
    await expect(roster({ context: malformed as never })).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );

    const wrongTypes = {
      roster: {
        server: { baseUrl: "http://127.0.0.1:4096" },
        projects: "not-an-array",
      },
    };
    await expect(roster({ context: wrongTypes as never })).resolves.toEqual(
      expect.objectContaining({ ok: false }),
    );
  });

  test("validate-then-mutate: mutating the roster object after passing it does not affect core's behavior", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/status": () => ({ body: {} }),
      "GET /session?limit=101": () => ({ body: [] }),
    });

    const context = loadContext();
    const call = roster({ context }); // core parses (copies) synchronously at entry
    // Mutate the caller's object immediately after passing it in.
    context.roster.projects = [];
    (context.roster.server as { baseUrl: string }).baseUrl =
      "http://evil.example.com";

    const res = await call;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.projects).toHaveLength(2); // unaffected by post-call mutation
  });

  test("sentinel credential leak check: no error string anywhere contains the sentinel password", async () => {
    const SENTINEL = "SENTINEL_XYZ";
    const context = loadContext();
    context.credentials = { username: "opencode", password: SENTINEL };

    // Bad project name (arg-shape error path).
    globalThis.fetch = mockFetch({});
    const r1 = await dispatch(
      { project: "nonexistent", prompt: "hi" },
      {
        context,
      },
    );
    expect(r1.ok).toBe(false);
    if (!r1.ok) expect(r1.error).not.toContain(SENTINEL);

    // Fetch rejection (never-throw / hard failure path).
    globalThis.fetch = rejectingFetch("network down");
    const r2 = await dispatch({ project: "alpha", prompt: "hi" }, { context });
    expect(r2.ok).toBe(false);
    if (!r2.ok) expect(r2.error).not.toContain(SENTINEL);

    const r3 = await status("ses_x", { context });
    expect(r3.ok).toBe(false);
    if (!r3.ok) expect(r3.error).not.toContain(SENTINEL);

    const r4 = await result("ses_x", { context });
    expect(r4.ok).toBe(false);
    if (!r4.ok) expect(r4.error).not.toContain(SENTINEL);

    // Non-localhost context error path.
    const localhostViolation = {
      roster: {
        server: { baseUrl: "http://example.com:4096" },
        projects: [],
      },
      credentials: { username: "opencode", password: SENTINEL },
    };
    const r5 = await roster({ context: localhostViolation });
    expect(r5.ok).toBe(false);
    if (!r5.ok) expect(r5.error).not.toContain(SENTINEL);
  });

  test("project with exists:false behaves as the old existsSync-miss did", async () => {
    const context = loadContext();
    const missing = context.roster.projects.find((p) => p.name === "alpha");
    if (missing) missing.exists = false;

    globalThis.fetch = mockFetch({
      "GET /session/status": () => ({ body: {} }),
      "GET /session?limit=101": () => ({ body: [] }),
    });

    // roster(): skipped in probing, reported as pathExists:false.
    const rosterRes = await roster({ context });
    expect(rosterRes.ok).toBe(true);
    if (!rosterRes.ok) return;
    const alpha = rosterRes.projects.find((p) => p.name === "alpha");
    expect(alpha?.pathExists).toBe(false);
    expect(alpha?.busyCount).toBeUndefined();

    // dispatch(): actionable error naming the missing path.
    const dispatchRes = await dispatch(
      { project: "alpha", prompt: "hi" },
      { context },
    );
    expect(dispatchRes.ok).toBe(false);
    if (!dispatchRes.ok) {
      expect(dispatchRes.error).toContain("does not exist on disk");
    }
  });
});

describe("snapshot()", () => {
  let dirC: string;

  beforeEach(() => {
    dirC = mkdtempSync(join(tmpdir(), "space-bus-core-gamma-"));
  });

  afterEach(() => {
    rmSync(dirC, { recursive: true, force: true });
  });

  function threeProjectContext(): CoreOpts {
    const context = loadContext();
    context.roster.projects.push({
      name: "gamma",
      path: dirC,
      description: "Gamma project",
      expandedPath: dirC,
      exists: true,
    });
    return { context };
  }

  test("happy path: 3-project roster, all present with counts + a pending question on one", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/status": (init) => {
        void init;
        return { body: { ses_1: { type: "busy" } } };
      },
      "GET /session?limit=101": () => ({
        body: [{ id: "ses_1" }, { id: "ses_2" }],
      }),
      "GET /question": () => ({
        body: [
          {
            id: "q1",
            sessionID: "ses_1",
            questions: [
              {
                question: "pick one",
                options: [{ label: "a" }, { label: "b" }],
              },
            ],
          },
        ],
      }),
    });
    const res = await snapshot(threeProjectContext());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.projects).toHaveLength(3);
    for (const name of ["alpha", "beta", "gamma"]) {
      const p = res.projects.find((pr) => pr.name === name);
      expect(p?.exists).toBe(true);
      expect(p?.busyCount).toBe(1);
      expect(p?.sessionCount).toBe(2);
      expect(p?.sessionCountCapped).toBe(false);
      expect(p?.pendingQuestions).toEqual([
        { sessionId: "ses_1", preview: "pick one", options: ["a", "b"] },
      ]);
      expect(p?.sessions).toEqual([
        { sessionId: "ses_1", state: "blocked", resultAvailable: false },
        { sessionId: "ses_2", state: "complete", resultAvailable: true },
      ]);
    }
  });

  test("per-session state: busy, idle, and blocked sessions each report the correct normalized state", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/status": () => ({
        body: {
          ses_busy: { type: "busy" },
          ses_blocked: { type: "busy" },
        },
      }),
      "GET /session?limit=101": () => ({
        body: [{ id: "ses_busy" }, { id: "ses_idle" }, { id: "ses_blocked" }],
      }),
      "GET /question": () => ({
        body: [
          {
            id: "q1",
            sessionID: "ses_blocked",
            questions: [
              {
                question: "pick one",
                options: [{ label: "a" }],
              },
            ],
          },
        ],
      }),
    });
    const res = await snapshot(threeProjectContext());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const alpha = res.projects.find((p) => p.name === "alpha");
    expect(alpha?.sessions).toEqual([
      { sessionId: "ses_busy", state: "running", resultAvailable: false },
      { sessionId: "ses_idle", state: "complete", resultAvailable: true },
      { sessionId: "ses_blocked", state: "blocked", resultAvailable: false },
    ]);
  });

  test("parity: snapshot()'s per-session state matches status()'s state for the same session (blocked and complete)", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/status": () => ({
        body: {},
      }),
      "GET /session?limit=101": () => ({
        body: [{ id: "ses_blocked" }, { id: "ses_idle" }],
      }),
      "GET /session/ses_blocked": () => ({
        body: { id: "ses_blocked", title: "t", directory: dirA },
      }),
      "GET /session/ses_idle": () => ({
        body: { id: "ses_idle", title: "t", directory: dirA },
      }),
      "GET /session/ses_blocked/todo": () => ({ body: [] }),
      "GET /session/ses_idle/todo": () => ({ body: [] }),
      "GET /question": () => ({
        body: [
          {
            id: "q1",
            sessionID: "ses_blocked",
            questions: [
              {
                question: "pick one",
                options: [{ label: "a" }],
              },
            ],
          },
        ],
      }),
    });
    const context = threeProjectContext().context;
    const snapshotRes = await snapshot({ context });
    expect(snapshotRes.ok).toBe(true);
    if (!snapshotRes.ok) return;
    const alpha = snapshotRes.projects.find((p) => p.name === "alpha");
    const blockedFromSnapshot = alpha?.sessions?.find(
      (s) => s.sessionId === "ses_blocked",
    );
    const idleFromSnapshot = alpha?.sessions?.find(
      (s) => s.sessionId === "ses_idle",
    );

    const blockedStatusRes = await status("ses_blocked", { context });
    const idleStatusRes = await status("ses_idle", { context });
    expect(blockedStatusRes.ok).toBe(true);
    expect(idleStatusRes.ok).toBe(true);
    if (!blockedStatusRes.ok || !idleStatusRes.ok) return;

    expect(blockedFromSnapshot?.state).toBe(blockedStatusRes.state);
    expect(blockedFromSnapshot?.state).toBe("blocked");
    expect(idleFromSnapshot?.state).toBe(idleStatusRes.state);
    expect(idleFromSnapshot?.state).toBe("complete");
  });

  test("error path: one project's status fetch rejects, others intact, overall ok:true", async () => {
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const url = typeof input === "string" ? input : input.toString();
      const directory = (init?.headers as Record<string, string> | undefined)?.[
        "x-opencode-directory"
      ];
      if (directory === dirA) {
        throw new Error("connect ECONNREFUSED 127.0.0.1:4096");
      }
      const path = url.replace("http://127.0.0.1:4096", "");
      if (path === "/session/status") {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (path === "/session?limit=101") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/question") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 404 });
    }) as unknown as typeof fetch;

    const res = await snapshot(threeProjectContext());
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const alpha = res.projects.find((p) => p.name === "alpha");
    expect(alpha?.error).toBe("status=599/599");
    const beta = res.projects.find((p) => p.name === "beta");
    expect(beta?.error).toBeUndefined();
    expect(beta?.exists).toBe(true);
    const gamma = res.projects.find((p) => p.name === "gamma");
    expect(gamma?.error).toBeUndefined();
  });

  test("edge: exists:false project reported with zero fetches, no requests made for it", async () => {
    const requestedDirs: string[] = [];
    globalThis.fetch = (async (input, init) => {
      const directory = (init?.headers as Record<string, string> | undefined)?.[
        "x-opencode-directory"
      ];
      if (directory) requestedDirs.push(directory);
      void input;
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace("http://127.0.0.1:4096", "");
      if (path === "/session/status") {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      if (path === "/session?limit=101") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path === "/question") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify([]), { status: 404 });
    }) as typeof fetch;

    const context = loadContext();
    const alpha = context.roster.projects.find((p) => p.name === "alpha");
    if (alpha) alpha.exists = false;

    const res = await snapshot({ context });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    const alphaEntry = res.projects.find((p) => p.name === "alpha");
    expect(alphaEntry?.exists).toBe(false);
    expect(alphaEntry?.busyCount).toBeUndefined();
    expect(alphaEntry?.sessionCount).toBeUndefined();
    expect(requestedDirs).not.toContain(dirA);
  });

  function emptyRouteResponse(url: string): Response {
    const path = url.replace("http://127.0.0.1:4096", "");
    const okPaths = new Set([
      "/session/status",
      "/session?limit=101",
      "/question",
    ]);
    const body = path === "/session/status" ? {} : [];
    return new Response(JSON.stringify(body), {
      status: okPaths.has(path) ? 200 : 404,
    });
  }

  test("edge: concurrency bound honored (max in-flight projects <= 2 when concurrency:2)", async () => {
    const inFlightDirs = new Set<string>();
    let maxInFlightProjects = 0;
    globalThis.fetch = (async (
      input: string | URL | Request,
      init?: RequestInit,
    ) => {
      const directory = (init?.headers as Record<string, string> | undefined)?.[
        "x-opencode-directory"
      ];
      if (directory) {
        inFlightDirs.add(directory);
        maxInFlightProjects = Math.max(maxInFlightProjects, inFlightDirs.size);
      }
      await new Promise((r) => setTimeout(r, 10));
      if (directory) inFlightDirs.delete(directory);
      const url = typeof input === "string" ? input : input.toString();
      return emptyRouteResponse(url);
    }) as unknown as typeof fetch;

    const opts = threeProjectContext();
    const res = await snapshot({ ...opts, concurrency: 2 });
    expect(res.ok).toBe(true);
    expect(maxInFlightProjects).toBeLessThanOrEqual(2);
  });

  test("sentinel: credential value never appears in any error entry", async () => {
    const SENTINEL = "SENTINEL_SNAPSHOT";
    const context = loadContext();
    context.credentials = { username: "opencode", password: SENTINEL };
    context.roster.projects.push({
      name: "gamma",
      path: dirC,
      description: "Gamma project",
      expandedPath: dirC,
      exists: true,
    });
    globalThis.fetch = rejectingFetch("network down");
    const res = await snapshot({ context });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    for (const p of res.projects) {
      if (p.error) expect(p.error).not.toContain(SENTINEL);
    }
  });
});

describe("wait()", () => {
  type WaitFetchOpts = {
    sessionDirs: Record<string, string>;
    statuses: Record<string, { type: string }>;
    questions?: Record<
      string,
      { id: string; sessionID: string; questions: unknown[] }
    >;
    /** Per-session /message body. Omitted sessions default to a finished
     * turn so pre-existing idle->complete scenarios keep their meaning. A
     * raw body models an unreadable read; a function is evaluated per read
     * so a test can script the turn's progression. */
    messages?: Record<
      string,
      unknown[] | { raw: string; status: number } | (() => unknown[])
    >;
  };

  const finishedTurn = (id = "u1"): unknown[] => [
    { info: { id, role: "user" }, parts: [{ type: "text", text: "go" }] },
    assistantMsg(`a_${id}`, id, { completed: 2, finish: "stop" }),
  ];

  function assistantMsg(
    id: string,
    parentID: string,
    extra: { completed?: number; finish?: string; error?: unknown } = {},
  ): unknown {
    return {
      info: {
        id,
        role: "assistant",
        parentID,
        time: {
          created: 1,
          ...(extra.completed !== undefined
            ? { completed: extra.completed }
            : {}),
        },
        ...(extra.finish !== undefined ? { finish: extra.finish } : {}),
        ...(extra.error !== undefined ? { error: extra.error } : {}),
      },
      parts: [{ type: "text", text: "reply" }],
    };
  }

  function waitFetchMessagesResponse(
    opts: WaitFetchOpts,
    path: string,
  ): Response {
    const id = decodeURIComponent(
      path.slice("/session/".length, path.indexOf("/message?")),
    );
    const scripted = opts.messages?.[id];
    if (scripted && !Array.isArray(scripted) && "raw" in scripted) {
      return new Response(scripted.raw, { status: scripted.status });
    }
    const body = typeof scripted === "function" ? scripted() : scripted;
    return new Response(JSON.stringify(body ?? finishedTurn()), {
      status: 200,
    });
  }

  function waitFetchSessionResponse(
    opts: WaitFetchOpts,
    path: string,
  ): Response {
    const id = decodeURIComponent(path.slice("/session/".length));
    const dir = opts.sessionDirs[id];
    if (!dir) return new Response(JSON.stringify({}), { status: 404 });
    return new Response(JSON.stringify({ id, directory: dir }), {
      status: 200,
    });
  }

  /** Mutable in-test session registry: sessionId -> owning directory, plus
   * mutable status/question maps so tests (esp. the real-elapsed transition
   * test) can flip state mid-wait via setTimeout. */
  function waitFetchRoute(opts: WaitFetchOpts, path: string): Response {
    if (path === "/session/status") {
      return new Response(JSON.stringify(opts.statuses), { status: 200 });
    }
    if (path === "/question") {
      return new Response(JSON.stringify(Object.values(opts.questions ?? {})), {
        status: 200,
      });
    }
    if (path.startsWith("/session/") && path.includes("/message?")) {
      return waitFetchMessagesResponse(opts, path);
    }
    if (path.startsWith("/session/") && !path.includes("?")) {
      return waitFetchSessionResponse(opts, path);
    }
    return new Response(JSON.stringify([]), { status: 404 });
  }

  function makeWaitFetch(opts: WaitFetchOpts): typeof fetch {
    return (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      return waitFetchRoute(opts, url.replace("http://127.0.0.1:4096", ""));
    }) as unknown as typeof fetch;
  }

  async function callWait(
    sessionIds: string[],
    extra?: { timeoutMs?: number; pollIntervalMs?: number },
  ) {
    return wait(sessionIds, { ...ctx(), ...extra });
  }

  test("happy path: 3 sessions, one already complete at entry -> immediate return, waker=[that id]", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirA, ses_3: dirA },
      statuses: {
        ses_1: { type: "busy" },
        ses_2: { type: "idle" },
        ses_3: { type: "busy" },
      },
    });
    const start = Date.now();
    const res = await callWait(["ses_1", "ses_2", "ses_3"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(false);
    expect(res.waker).toEqual(["ses_2"]);
    expect(res.sessions).toHaveLength(3);
    expect(res.sessions.find((s) => s.sessionId === "ses_2")?.state).toBe(
      "complete",
    );
    expect(res.sessions.find((s) => s.sessionId === "ses_1")?.state).toBe(
      "running",
    );
    // Should return on the first poll, well under the timeout.
    expect(elapsed).toBeLessThan(300);
  });

  test("level-triggered: one already blocked at entry -> immediate return", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirA },
      statuses: { ses_1: { type: "busy" }, ses_2: { type: "busy" } },
      questions: {
        q1: {
          id: "q1",
          sessionID: "ses_2",
          questions: [{ question: "pick", options: [{ label: "a" }] }],
        },
      },
    });
    const res = await callWait(["ses_1", "ses_2"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(false);
    expect(res.waker).toEqual(["ses_2"]);
    expect(
      res.sessions.find((s) => s.sessionId === "ses_2")?.pendingQuestion
        ?.preview,
    ).toBe("pick");
  });

  test("real-elapsed transition: all running at entry, one flips to complete after a delay -> wakes before timeout", async () => {
    const statuses: Record<string, { type: string }> = {
      ses_1: { type: "busy" },
      ses_2: { type: "busy" },
    };
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirA },
      statuses,
    });
    const FLIP_MS = 100;
    const TIMEOUT_MS = 500;
    setTimeout(() => {
      statuses["ses_2"] = { type: "idle" };
    }, FLIP_MS);

    const start = Date.now();
    const res = await callWait(["ses_1", "ses_2"], {
      timeoutMs: TIMEOUT_MS,
      pollIntervalMs: 30,
    });
    const elapsed = Date.now() - start;

    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(false);
    expect(res.waker).toEqual(["ses_2"]);
    expect(res.sessions.find((s) => s.sessionId === "ses_1")?.state).toBe(
      "running",
    );
    expect(res.sessions.find((s) => s.sessionId === "ses_2")?.state).toBe(
      "complete",
    );
    // Real elapsed time: it must have genuinely waited for the flip (not an
    // instant/mocked return) but woken up well before the timeout.
    expect(elapsed).toBeGreaterThanOrEqual(90);
    expect(elapsed).toBeLessThan(TIMEOUT_MS);
  });

  test("timeout: all stay running past timeoutMs -> timedOut:true, ok:true, all-running snapshot", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirA },
      statuses: { ses_1: { type: "busy" }, ses_2: { type: "busy" } },
    });
    const res = await callWait(["ses_1", "ses_2"], {
      timeoutMs: 150,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(true);
    expect(res.waker).toEqual([]);
    expect(res.sessions.every((s) => s.state === "running")).toBe(true);
  });

  test("not_found: one unresolvable id -> inline not_found, wait proceeds on the rest and wakes immediately", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA },
      statuses: { ses_1: { type: "busy" } },
    });
    const res = await callWait(["ses_1", "ses_missing"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(false);
    expect(res.waker).toEqual(["ses_missing"]);
    expect(res.sessions.find((s) => s.sessionId === "ses_missing")?.state).toBe(
      "not_found",
    );
    expect(res.sessions.find((s) => s.sessionId === "ses_1")?.state).toBe(
      "running",
    );
  });

  test("cross-directory: sessions in two directories -> both groups polled, both represented", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirB },
      statuses: { ses_1: { type: "idle" }, ses_2: { type: "busy" } },
    });
    const res = await callWait(["ses_1", "ses_2"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessions.map((s) => s.sessionId).sort()).toEqual([
      "ses_1",
      "ses_2",
    ]);
    expect(res.sessions.find((s) => s.sessionId === "ses_1")?.project).toBe(
      "alpha",
    );
    expect(res.sessions.find((s) => s.sessionId === "ses_2")?.project).toBe(
      "beta",
    );
    expect(res.waker).toEqual(["ses_1"]);
  });

  test("invalid context fails closed: ok:false, never throws", async () => {
    const badContext = {
      roster: { server: { baseUrl: "http://evil.example.com" }, projects: [] },
    };
    await expect(
      // biome-ignore lint/suspicious/noExplicitAny: intentionally malformed context for the fail-closed test
      wait(["ses_1"], { context: badContext as any, timeoutMs: 100 }),
    ).resolves.toEqual(expect.objectContaining({ ok: false }));
  });

  test("deadline independent of api's 30s: loop performs more than one poll before waking (proves it isn't a single 30s-bounded request)", async () => {
    const statuses: Record<string, { type: string }> = {
      ses_1: { type: "busy" },
    };
    let pollCount = 0;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace("http://127.0.0.1:4096", "");
      if (path === "/session/status") pollCount += 1;
      return makeWaitFetch({ sessionDirs: { ses_1: dirA }, statuses })(input);
    }) as unknown as typeof fetch;

    setTimeout(() => {
      statuses["ses_1"] = { type: "idle" };
    }, 80);

    const res = await callWait(["ses_1"], {
      timeoutMs: 500,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(false);
    // At ~30ms intervals with an 80ms flip, several polls must have happened
    // before wake — proving the loop repeats independently of api()'s
    // per-request 30s abort rather than treating one request as the bound.
    expect(pollCount).toBeGreaterThan(1);
  });

  test("poll failure degrades gracefully: a directory's request failing keeps sessions at last-known state without throwing", async () => {
    let callCount = 0;
    const sessionOpts: WaitFetchOpts = {
      sessionDirs: { ses_1: dirA },
      statuses: {},
    };
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace("http://127.0.0.1:4096", "");
      if (path === "/session/status") {
        callCount += 1;
        return new Response("boom", { status: 500 });
      }
      if (path === "/question") {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      if (path.startsWith("/session/") && !path.includes("?")) {
        return waitFetchSessionResponse(sessionOpts, path);
      }
      return new Response(JSON.stringify([]), { status: 404 });
    }) as unknown as typeof fetch;

    const res = await callWait(["ses_1"], {
      timeoutMs: 150,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(true);
    expect(res.sessions[0]?.state).toBe("running");
    expect(callCount).toBeGreaterThan(0);
  });

  test("dedupe: same sessionId passed twice -> sessions and waker each have length 1", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_x: dirA },
      statuses: { ses_x: { type: "idle" } },
    });
    const res = await callWait(["ses_x", "ses_x"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessions).toHaveLength(1);
    expect(res.waker).toHaveLength(1);
  });

  test("empty sessionIds -> returns immediately with empty sessions/waker and timedOut:true", async () => {
    const start = Date.now();
    const res = await callWait([], { timeoutMs: 5000, pollIntervalMs: 30 });
    const elapsed = Date.now() - start;
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessions).toEqual([]);
    expect(res.waker).toEqual([]);
    expect(res.timedOut).toBe(true);
    expect(elapsed).toBeLessThan(1000);
  });

  test("retry status -> state 'running' (exercises isStatusBusy retry branch)", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA },
      statuses: { ses_1: { type: "retry" } },
    });
    const res = await callWait(["ses_1"], {
      timeoutMs: 150,
      pollIntervalMs: 30,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.timedOut).toBe(true);
    expect(res.sessions.find((s) => s.sessionId === "ses_1")?.state).toBe(
      "running",
    );
  });

  test("cross-surface consistency: wait()-derived state equals status()-derived state for the same scenario", async () => {
    globalThis.fetch = makeWaitFetch({
      sessionDirs: { ses_1: dirA, ses_2: dirA, ses_3: dirA },
      statuses: {
        ses_1: { type: "busy" },
        ses_2: { type: "busy" },
        ses_3: { type: "idle" },
      },
      questions: {
        q1: {
          id: "q1",
          sessionID: "ses_1",
          questions: [{ question: "pick", options: [{ label: "a" }] }],
        },
      },
    });
    // A known waker (blocked ses_1) returns without confirming the idle
    // candidate, so the idle session is waited on separately.
    const waitRes = await callWait(["ses_1", "ses_2"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    const idleRes = await callWait(["ses_3"], {
      timeoutMs: 300,
      pollIntervalMs: 30,
    });
    expect(waitRes.ok).toBe(true);
    expect(idleRes.ok).toBe(true);
    if (!waitRes.ok || !idleRes.ok) return;

    const status1 = await status("ses_1", ctx());
    const status2 = await status("ses_2", ctx());
    const status3 = await status("ses_3", ctx());
    expect(status1.ok).toBe(true);
    expect(status2.ok).toBe(true);
    expect(status3.ok).toBe(true);
    if (!status1.ok || !status2.ok || !status3.ok) return;

    expect(waitRes.sessions.find((s) => s.sessionId === "ses_1")?.state).toBe(
      status1.state,
    );
    expect(waitRes.sessions.find((s) => s.sessionId === "ses_2")?.state).toBe(
      status2.state,
    );
    expect(idleRes.sessions.find((s) => s.sessionId === "ses_3")?.state).toBe(
      status3.state,
    );
  });

  describe("dispatched-turn evidence (idle is not proof of completion)", () => {
    const FAST = { timeoutMs: 120, pollIntervalMs: 10 };

    function stateOf(
      res: Awaited<ReturnType<typeof callWait>>,
      id: string,
    ): string | undefined {
      if (!res.ok) return undefined;
      return res.sessions.find((s) => s.sessionId === id)?.state;
    }

    /** Wraps a fetch so a test can mutate fixtures on the Nth
     * /session/status poll (1-based) — deterministic, no wall-clock flips. */
    function pollScripted(
      base: typeof fetch,
      onPoll: (n: number) => unknown,
    ): { fetch: typeof fetch; polls: () => number } {
      let n = 0;
      const wrapped = (async (input: string | URL | Request) => {
        const url = typeof input === "string" ? input : input.toString();
        if (url.endsWith("/session/status")) {
          n += 1;
          onPoll(n);
        }
        return base(input);
      }) as unknown as typeof fetch;
      return { fetch: wrapped, polls: () => n };
    }

    test("accepted dispatch: absent/idle before the turn starts -> running, then busy, then genuine completion", async () => {
      // Scripted by /session/status poll count so the progression is
      // deterministic: the 204 from prompt_async has been returned, but the
      // host has not yet persisted the user message (polls 1-2), runs the
      // turn (3-4, partial assistant, then idle-but-unfinished), and only
      // finishes at poll 6.
      const statuses: Record<string, { type: string }> = {};
      const messages: unknown[] = [];
      const user = { info: { id: "u1", role: "user" }, parts: [] };
      const script: Record<number, () => void> = {
        2: () => messages.push(user),
        3: () => {
          statuses["ses_new"] = { type: "busy" };
          messages.push(assistantMsg("a1", "u1", {}));
        },
        4: () => delete statuses["ses_new"], // idle, assistant still partial
        6: () => {
          messages.splice(
            0,
            messages.length,
            user,
            assistantMsg("a1", "u1", { completed: 9, finish: "stop" }),
          );
        },
      };
      const polled = pollScripted(
        makeWaitFetch({
          sessionDirs: { ses_new: dirA },
          statuses,
          messages: { ses_new: () => messages },
        }),
        (n) => script[n]?.(),
      );
      globalThis.fetch = polled.fetch;

      const res = await callWait(["ses_new"], {
        timeoutMs: 2000,
        pollIntervalMs: 5,
      });
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(false);
      expect(stateOf(res, "ses_new")).toBe("complete");
      // Never woke on the idle polls 1, 2, 4 or the busy poll 3, 5.
      // Poll 6 sees the finished turn; poll 7 is the post-history recheck.
      expect(polled.polls()).toBe(7);
    });

    test("already-finished session completes on the first poll without ever being observed busy", async () => {
      const polled = pollScripted(
        makeWaitFetch({
          sessionDirs: { ses_done: dirA },
          statuses: {},
          // multi-step turn: tool-call step then the terminal step
          messages: {
            ses_done: [
              { info: { id: "u1", role: "user" }, parts: [] },
              assistantMsg("a1", "u1", { completed: 2, finish: "tool-calls" }),
              assistantMsg("a2", "u1", { completed: 3, finish: "stop" }),
            ],
          },
        }),
        () => undefined,
      );
      globalThis.fetch = polled.fetch;
      const res = await callWait(["ses_done"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(false);
      expect(stateOf(res, "ses_done")).toBe("complete");
      expect(res.sessions[0]?.resultAvailable).toBe(true);
      // First poll finds the candidate, one recheck confirms it; no second cycle.
      expect(polled.polls()).toBe(2);
    });

    test("aborted/errored terminal assistant still counts as an ended turn (matches status())", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_err: dirA },
        statuses: {},
        messages: {
          ses_err: [
            { info: { id: "u1", role: "user" }, parts: [] },
            assistantMsg("a1", "u1", {
              completed: 2,
              error: { name: "MessageAbortedError" },
            }),
          ],
        },
      });
      const res = await callWait(["ses_err"], FAST);
      expect(stateOf(res, "ses_err")).toBe("complete");
    });

    test("a session with no messages yet is not complete (timeout, bounded)", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_1: dirA },
        statuses: {},
        messages: { ses_1: [] },
      });
      const res = await callWait(["ses_1"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(true);
      expect(res.waker).toEqual([]);
      expect(stateOf(res, "ses_1")).toBe("running");
      expect(res.sessions[0]?.resultAvailable).toBe(false);
    });

    test("stale assistant reply from an earlier turn does not complete newer work", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_follow: dirA, ses_reordered: dirA },
        statuses: {},
        messages: {
          // follow-up user message persisted, new reply not started
          ses_follow: [
            ...finishedTurn("u1"),
            { info: { id: "u2", role: "user" }, parts: [] },
          ],
          // an earlier turn's reply sorts last but belongs to u1, not u2
          ses_reordered: [
            ...finishedTurn("u1"),
            { info: { id: "u2", role: "user" }, parts: [] },
            assistantMsg("a_late", "u1", { completed: 5, finish: "stop" }),
          ],
        },
      });
      const res = await callWait(["ses_follow", "ses_reordered"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(true);
      expect(res.waker).toEqual([]);
      expect(stateOf(res, "ses_follow")).toBe("running");
      expect(stateOf(res, "ses_reordered")).toBe("running");
    });

    test("partial or mid-loop assistant is not complete", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_partial: dirA, ses_midloop: dirA },
        statuses: {},
        messages: {
          ses_partial: [
            { info: { id: "u1", role: "user" }, parts: [] },
            assistantMsg("a1", "u1", {}),
          ],
          ses_midloop: [
            { info: { id: "u1", role: "user" }, parts: [] },
            assistantMsg("a1", "u1", { completed: 2, finish: "tool-calls" }),
          ],
        },
      });
      const res = await callWait(["ses_partial", "ses_midloop"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(true);
      expect(res.sessions.map((s) => s.state)).toEqual(["running", "running"]);
    });

    describe("a completed timestamp alone is not an ended turn", () => {
      test.each([
        ["no finish and no error", { completed: 2 }],
        ["an empty finish", { completed: 2, finish: "" }],
      ])(
        "%s stays running while the host status remains idle",
        async (_label, extra) => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_c: dirA },
            statuses: {},
            messages: {
              ses_c: [
                { info: { id: "u1", role: "user" }, parts: [] },
                assistantMsg("a1", "u1", extra),
              ],
            },
          });
          const res = await callWait(["ses_c"], FAST);
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.timedOut).toBe(true);
          expect(res.waker).toEqual([]);
          expect(stateOf(res, "ses_c")).toBe("running");
        },
      );

      test("completes once the step records a real finish", async () => {
        const step = assistantMsg("a1", "u1", { completed: 2 }) as {
          info: Record<string, unknown>;
        };
        const polled = pollScripted(
          makeWaitFetch({
            sessionDirs: { ses_c: dirA },
            statuses: {},
            messages: {
              ses_c: () => [
                { info: { id: "u1", role: "user" }, parts: [] },
                step,
              ],
            },
          }),
          (n) => {
            if (n === 3) step.info["finish"] = "stop";
          },
        );
        globalThis.fetch = polled.fetch;
        const res = await callWait(["ses_c"], {
          timeoutMs: 2000,
          pollIntervalMs: 5,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_c")).toBe("complete");
        // polls 1-2 unfinished; poll 3 sees the finish; poll 4 is the recheck.
        expect(polled.polls()).toBe(4);
      });
    });

    test("unreadable evidence never fabricates completion", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_500: dirA, ses_junk: dirA, ses_shape: dirA },
        statuses: {},
        messages: {
          ses_500: { raw: "boom", status: 500 },
          ses_junk: { raw: "not json", status: 200 },
          ses_shape: { raw: JSON.stringify({ nope: true }), status: 200 },
        },
      });
      const res = await callWait(["ses_500", "ses_junk", "ses_shape"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(true);
      expect(res.waker).toEqual([]);
      expect(res.sessions.every((s) => s.state === "running")).toBe(true);
    });

    test("blocked on a question wakes without needing turn evidence", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_q: dirA },
        statuses: {},
        questions: {
          q1: {
            id: "q1",
            sessionID: "ses_q",
            questions: [{ question: "pick", options: [{ label: "a" }] }],
          },
        },
        messages: { ses_q: [] },
      });
      const res = await callWait(["ses_q"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.waker).toEqual(["ses_q"]);
      expect(stateOf(res, "ses_q")).toBe("blocked");
    });

    test("multi-session: only the session with finished-turn evidence wakes the wait", async () => {
      globalThis.fetch = makeWaitFetch({
        sessionDirs: { ses_a: dirA, ses_b: dirB, ses_c: dirA },
        statuses: { ses_c: { type: "busy" } },
        messages: {
          ses_a: [],
          ses_b: finishedTurn("u7"),
          ses_c: finishedTurn("u1"),
        },
      });
      const res = await callWait(["ses_a", "ses_b", "ses_c"], FAST);
      expect(res.ok).toBe(true);
      if (!res.ok) return;
      expect(res.timedOut).toBe(false);
      expect(res.waker).toEqual(["ses_b"]);
      expect(stateOf(res, "ses_a")).toBe("running");
      expect(stateOf(res, "ses_b")).toBe("complete");
      // busy wins over any finished evidence from a prior turn
      expect(stateOf(res, "ses_c")).toBe("running");
    });

    describe("status is re-read after history", () => {
      test("a turn that starts while history is read does not wake the wait", async () => {
        // Status sampled idle (turn not started yet); by the time the history
        // read answers, the turn has started and a finished step is visible.
        const statuses: Record<string, { type: string }> = {};
        const calls: string[] = [];
        const base = makeWaitFetch({
          sessionDirs: { ses_race: dirA },
          statuses,
          messages: {
            ses_race: () => {
              statuses["ses_race"] = { type: "busy" };
              return finishedTurn("u1");
            },
          },
        });
        globalThis.fetch = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          calls.push(String(input).replace("http://127.0.0.1:4096", ""));
          return base(input, init);
        }) as unknown as typeof fetch;

        const res = await callWait(["ses_race"], FAST);
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(true);
        expect(res.waker).toEqual([]);
        expect(stateOf(res, "ses_race")).toBe("running");
        expect(res.sessions[0]?.resultAvailable).toBe(false);
        // A status read happens after the history read that produced the
        // candidate verdict.
        const firstHistory = calls.findIndex((c) => c.includes("/message?"));
        expect(firstHistory).toBeGreaterThan(-1);
        expect(
          calls.slice(firstHistory + 1).some((c) => c === "/session/status"),
        ).toBe(true);
      });

      test("completes on a later cycle once the host is genuinely idle again", async () => {
        const statuses: Record<string, { type: string }> = {};
        let flipped = false;
        const polled = pollScripted(
          makeWaitFetch({
            sessionDirs: { ses_race: dirA },
            statuses,
            messages: {
              ses_race: () => {
                if (!flipped) {
                  flipped = true;
                  statuses["ses_race"] = { type: "busy" };
                }
                return finishedTurn("u1");
              },
            },
          }),
          (n) => {
            // cycle 1: poll 1 idle, recheck poll 2 busy; cycle 2 starts at poll 3
            if (n === 3) delete statuses["ses_race"];
          },
        );
        globalThis.fetch = polled.fetch;
        const res = await callWait(["ses_race"], {
          timeoutMs: 2000,
          pollIntervalMs: 5,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_race")).toBe("complete");
        expect(polled.polls()).toBe(4);
      });
    });

    describe("host terminal-step criteria (tool parts)", () => {
      const toolPart = (
        state: Record<string, unknown>,
        extra: Record<string, unknown> = {},
      ) => ({ type: "tool", tool: "bash", callID: "c1", state, ...extra });

      function turnWithTool(
        part: unknown,
        extra: { finish?: string; error?: unknown } = { finish: "stop" },
      ): unknown[] {
        const step = assistantMsg("a1", "u1", { completed: 2, ...extra }) as {
          parts: unknown[];
        };
        step.parts = [{ type: "text", text: "reply" }, part];
        return [{ info: { id: "u1", role: "user" }, parts: [] }, step];
      }

      test.each([
        ["completed", { status: "completed" }],
        ["running", { status: "running" }],
        ["pending", { status: "pending" }],
        ["error without the interrupted marker", { status: "error" }],
        [
          "error with a falsy interrupted marker",
          { status: "error", metadata: { interrupted: false } },
        ],
      ])(
        "a completed stop step that still has a %s tool call is not terminal",
        async (_label, state) => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: turnWithTool(toolPart(state)) },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.timedOut).toBe(true);
          expect(res.waker).toEqual([]);
          expect(stateOf(res, "ses_tool")).toBe("running");
        },
      );

      test.each([
        [
          "an interrupted-orphan error tool",
          toolPart({ status: "error", metadata: { interrupted: true } }),
        ],
        [
          "a provider-executed tool",
          toolPart(
            { status: "completed" },
            { metadata: { providerExecuted: true } },
          ),
        ],
      ])(
        "%s does not block a stop step from ending the turn",
        async (_l, part) => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: turnWithTool(part) },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.timedOut).toBe(false);
          expect(stateOf(res, "ses_tool")).toBe("complete");
        },
      );

      test("an errored terminal step ends the turn even with a leftover tool part", async () => {
        globalThis.fetch = makeWaitFetch({
          sessionDirs: { ses_tool: dirA },
          statuses: {},
          messages: {
            ses_tool: turnWithTool(toolPart({ status: "error" }), {
              error: { name: "MessageAbortedError" },
            }),
          },
        });
        const res = await callWait(["ses_tool"], FAST);
        expect(stateOf(res, "ses_tool")).toBe("complete");
      });

      // Host v1.17.13 (session/processor.ts failToolCall): a rejected
      // permission or dismissed question marks the turn blocked, so the loop
      // stops with no assistant-level error. The only thing on the wire is the
      // tool part's `state.error` string (errorMessage(error)); there is no
      // type tag. The two blocking messages are fixed strings.
      const REJECTED_PERMISSION =
        "The user rejected permission to use this specific tool call.";
      const DISMISSED_QUESTION = "The user dismissed this question";
      const rejectedTool = (error: unknown) =>
        toolPart({
          status: "error",
          input: {},
          error,
          time: { start: 1, end: 2 },
        });

      describe("a terminal permission rejection or question dismissal ends the turn", () => {
        test.each([
          ["rejected permission", REJECTED_PERMISSION],
          ["dismissed question", DISMISSED_QUESTION],
        ])(
          "%s with finish tool-calls and no assistant error",
          async (_l, msg) => {
            globalThis.fetch = makeWaitFetch({
              sessionDirs: { ses_tool: dirA },
              statuses: {},
              messages: {
                ses_tool: turnWithTool(rejectedTool(msg), {
                  finish: "tool-calls",
                }),
              },
            });
            const res = await callWait(["ses_tool"], FAST);
            expect(res.ok).toBe(true);
            if (!res.ok) return;
            expect(res.timedOut).toBe(false);
            expect(res.waker).toEqual(["ses_tool"]);
            expect(stateOf(res, "ses_tool")).toBe("complete");
          },
        );

        test("also when the provider reported a non-tool-calls finish", async () => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: {
              ses_tool: turnWithTool(rejectedTool(REJECTED_PERMISSION), {
                finish: "stop",
              }),
            },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(stateOf(res, "ses_tool")).toBe("complete");
        });

        test("alongside a completed sibling tool in the same step", async () => {
          const messages = turnWithTool(rejectedTool(REJECTED_PERMISSION), {
            finish: "tool-calls",
          }) as Array<{ parts: unknown[] }>;
          messages[1]?.parts.push(toolPart({ status: "completed" }));
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: messages },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(stateOf(res, "ses_tool")).toBe("complete");
        });

        test("still needs a finish reason and a completed timestamp", async () => {
          const noFinish = turnWithTool(rejectedTool(REJECTED_PERMISSION), {});
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: noFinish },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok && res.timedOut).toBe(true);
          expect(stateOf(res, "ses_tool")).toBe("running");
        });
      });

      describe("ordinary tool failures still need a model follow-up", () => {
        test.each([
          ["a plain failure", "ENOENT: no such file or directory"],
          [
            "a corrected rejection (feedback does not block the loop)",
            `${REJECTED_PERMISSION.slice(0, -1)} with the following feedback: use rg`,
          ],
          [
            "a rule denial (does not block the loop)",
            "The user has specified a rule which prevents you from using this specific tool call. Here are some of the relevant rules []",
          ],
          [
            "a tool message that merely quotes the rejection text",
            `bash failed: ${REJECTED_PERMISSION} (output from the script)`,
          ],
          [
            "the rejection text with different casing",
            REJECTED_PERMISSION.toUpperCase(),
          ],
          ["a non-string error", { message: REJECTED_PERMISSION }],
        ])("%s stays running", async (_l, error) => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: {
              ses_tool: turnWithTool(rejectedTool(error), {
                finish: "tool-calls",
              }),
            },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.timedOut).toBe(true);
          expect(res.waker).toEqual([]);
          expect(stateOf(res, "ses_tool")).toBe("running");
        });

        test("the rejection text outside an error-state tool part is not evidence", async () => {
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: {
              ses_tool: turnWithTool(
                toolPart({ status: "completed", output: REJECTED_PERMISSION }),
                { finish: "tool-calls" },
              ),
            },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok && res.timedOut).toBe(true);
        });

        test("a rejection from an earlier step does not end a later tool step", async () => {
          const earlier = turnWithTool(rejectedTool(REJECTED_PERMISSION), {
            finish: "tool-calls",
          }) as unknown[];
          const later = assistantMsg("a2", "u1", {
            completed: 5,
            finish: "tool-calls",
          }) as { parts: unknown[] };
          later.parts = [toolPart({ status: "error", error: "boom" })];
          globalThis.fetch = makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: [...earlier, later] },
          });
          const res = await callWait(["ses_tool"], FAST);
          expect(res.ok && res.timedOut).toBe(true);
        });
      });

      test("completes once the follow-up step ends without a tool call", async () => {
        const messages = turnWithTool(toolPart({ status: "completed" }));
        const polled = pollScripted(
          makeWaitFetch({
            sessionDirs: { ses_tool: dirA },
            statuses: {},
            messages: { ses_tool: () => messages },
          }),
          (n) => {
            if (n === 3) {
              messages.push(
                assistantMsg("a2", "u1", { completed: 5, finish: "stop" }),
              );
            }
          },
        );
        globalThis.fetch = polled.fetch;
        const res = await callWait(["ses_tool"], {
          timeoutMs: 2000,
          pollIntervalMs: 5,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_tool")).toBe("complete");
        // polls 1-2 saw the tool-requiring stop step; poll 3 added the real
        // terminal step; 4 is the post-history recheck.
        expect(polled.polls()).toBe(4);
      });
    });

    describe("history reads stay inside the wait deadline", () => {
      const GUARD_MS = 4000;

      /** History reads hang until their request signal aborts (or the test
       * releases them), so a missing deadline bound shows as a stuck wait
       * rather than a slow assertion. */
      function hangingHistory(
        base: typeof fetch,
        hangs: (url: string) => boolean = () => true,
      ) {
        const state = {
          started: 0,
          aborted: 0,
          release: [] as Array<() => void>,
        };
        const wrapped = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = typeof input === "string" ? input : input.toString();
          if (!url.includes("/message?") || !hangs(url)) {
            return base(input, init);
          }
          state.started += 1;
          return new Promise<Response>((resolve, reject) => {
            const signal = init?.signal;
            const abort = () => {
              state.aborted += 1;
              reject(new DOMException("aborted", "AbortError"));
            };
            if (signal?.aborted) return abort();
            signal?.addEventListener("abort", abort, { once: true });
            state.release.push(() => resolve(new Response("[]")));
          });
        }) as unknown as typeof fetch;
        return { fetch: wrapped, state };
      }

      async function guarded<T>(
        p: Promise<T>,
        release: Array<() => void>,
      ): Promise<{ stuck: boolean; value?: T }> {
        let timer: ReturnType<typeof setTimeout> | undefined;
        const stuck = new Promise<"stuck">((resolve) => {
          timer = setTimeout(() => resolve("stuck"), GUARD_MS);
        });
        const winner = await Promise.race([p, stuck]);
        clearTimeout(timer);
        if (winner === "stuck") {
          for (const r of release) r();
          await p;
          return { stuck: true };
        }
        return { stuck: false, value: winner as T };
      }

      const manyIdle = (n: number, dir: string) =>
        Object.fromEntries(
          Array.from({ length: n }, (_, i) => [`ses_idle_${i}`, dir]),
        );

      test("100 idle sessions with slow history and a short deadline return after one bounded wave", async () => {
        const sessionDirs = manyIdle(100, dirA);
        const hung = hangingHistory(
          makeWaitFetch({ sessionDirs, statuses: {} }),
        );
        globalThis.fetch = hung.fetch;
        const out = await guarded(
          callWait(Object.keys(sessionDirs), {
            timeoutMs: 50,
            pollIntervalMs: 10,
          }),
          hung.state.release,
        );
        expect(out.stuck).toBe(false);
        const res = out.value;
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;
        expect(res.timedOut).toBe(true);
        expect(res.waker).toEqual([]);
        expect(res.sessions.every((s) => s.state === "running")).toBe(true);
        // One bounded wave: never more reads than the worker pool, and no
        // new reads once the budget is spent.
        expect(hung.state.started).toBeGreaterThan(0);
        expect(hung.state.started).toBeLessThanOrEqual(4);
      });

      test("a blocked session in another project returns without waiting for unrelated history reads", async () => {
        const sessionDirs = {
          ...manyIdle(100, dirA),
          ses_blocked: dirB,
        };
        const hung = hangingHistory(
          makeWaitFetch({
            sessionDirs,
            statuses: { ses_blocked: { type: "busy" } },
            questions: {
              q1: {
                id: "q1",
                sessionID: "ses_blocked",
                questions: [{ question: "pick", options: [{ label: "a" }] }],
              },
            },
          }),
        );
        globalThis.fetch = hung.fetch;
        const out = await guarded(
          callWait(Object.keys(sessionDirs), {
            timeoutMs: 20_000,
            pollIntervalMs: 10,
          }),
          hung.state.release,
        );
        expect(out.stuck).toBe(false);
        const res = out.value;
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;
        expect(res.timedOut).toBe(false);
        expect(res.waker).toEqual(["ses_blocked"]);
        expect(stateOf(res, "ses_blocked")).toBe("blocked");
        expect(hung.state.started).toBe(0);
      });

      test("a finished session is not starved by slow unrelated histories", async () => {
        const sessionDirs = {
          ses_fast: dirA,
          ...manyIdle(4, dirA),
        };
        const hung = hangingHistory(
          makeWaitFetch({ sessionDirs, statuses: {} }),
          (url) => !url.includes("ses_fast"),
        );
        globalThis.fetch = hung.fetch;
        const out = await guarded(
          callWait(Object.keys(sessionDirs), {
            timeoutMs: 20_000,
            pollIntervalMs: 10,
          }),
          hung.state.release,
        );
        expect(out.stuck).toBe(false);
        const res = out.value;
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;
        expect(res.timedOut).toBe(false);
        expect(res.waker).toEqual(["ses_fast"]);
        expect(stateOf(res, "ses_fast")).toBe("complete");
        expect(stateOf(res, "ses_idle_0")).toBe("running");
      });

      test("a question that opens after another session's history read hung wakes before the deadline", async () => {
        const questions: Record<
          string,
          { id: string; sessionID: string; questions: unknown[] }
        > = {};
        const polled = pollScripted(
          makeWaitFetch({
            sessionDirs: { ses_a: dirA, ses_b: dirB },
            statuses: { ses_b: { type: "busy" } },
            questions,
          }),
          (n) => {
            // poll 1 saw no question; B asks one by poll 3
            if (n === 3) {
              questions["q1"] = {
                id: "q1",
                sessionID: "ses_b",
                questions: [{ question: "pick", options: [{ label: "a" }] }],
              };
            }
          },
        );
        const hung = hangingHistory(polled.fetch, (url) =>
          url.includes("ses_a"),
        );
        globalThis.fetch = hung.fetch;
        const t0 = Date.now();
        const out = await guarded(
          callWait(["ses_a", "ses_b"], {
            timeoutMs: 20_000,
            pollIntervalMs: 10,
          }),
          hung.state.release,
        );
        expect(out.stuck).toBe(false);
        expect(Date.now() - t0).toBeLessThan(2000);
        const res = out.value;
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;
        expect(res.timedOut).toBe(false);
        expect(res.waker).toEqual(["ses_b"]);
        expect(stateOf(res, "ses_b")).toBe("blocked");
        expect(stateOf(res, "ses_a")).toBe("running");
        // The one read for A was neither restarted per poll nor left behind.
        expect(hung.state.started).toBe(1);
        expect(hung.state.aborted).toBe(1);
      });

      describe("a poll's observation of a session outranks that session's in-flight evidence", () => {
        type Gate = { promise: Promise<void>; open: () => void };
        const makeGate = (): Gate => {
          let open: () => void = () => undefined;
          const promise = new Promise<void>((resolve) => {
            open = resolve;
          });
          return { promise, open };
        };
        const settle = async () => {
          for (let i = 0; i < 8; i++) {
            await new Promise<void>((resolve) => setImmediate(resolve));
          }
        };

        /**
         * Same-session race, scheduled by gates instead of timing: ses_a is
         * idle, so its evidence read starts; the next poll then observes ses_a
         * (a new question, or a new turn), while that cycle is still held open
         * by ses_b's directory; only then does the evidence response land. The
         * wait deadline passes while the held poll is open, so the result is
         * whatever the evidence write left behind.
         */
        async function lateEvidence(opts: {
          late: "history" | "recheck";
          observed: "question" | "busy";
        }) {
          const statuses: Record<string, { type: string }> = {
            ses_b: { type: "busy" },
          };
          const questions: Record<
            string,
            { id: string; sessionID: string; questions: unknown[] }
          > = {};
          const base = makeWaitFetch({
            sessionDirs: { ses_a: dirA, ses_b: dirB },
            statuses,
            questions,
            messages: {
              ses_a: opts.late === "history" ? [] : finishedTurn("u1"),
            },
          });
          const evidence = { reached: makeGate(), release: makeGate() };
          const otherPoll = { reached: makeGate(), release: makeGate() };
          // Requests are keyed by who asked, what, and how many times, so the
          // scenario is a table: fixture edits made just before a request is
          // sampled, and requests whose sampled response is delivered late.
          // ses_a's status calls: 1 is cycle 1's poll; then the recheck (late
          // recheck) and cycle 2's poll, in that order.
          const counts = new Map<string, number>();
          const keyOf = (dir: string | undefined, url: string): string => {
            const path = url.replace("http://127.0.0.1:4096", "");
            const who = path.includes("/message?")
              ? "history"
              : `${dir === dirA ? "A" : "B"} ${path}`;
            counts.set(who, (counts.get(who) ?? 0) + 1);
            return `${who}#${counts.get(who)}`;
          };
          const observation = {
            question: [
              "A /question#2",
              () => {
                questions["q1"] = {
                  id: "q1",
                  sessionID: "ses_a",
                  questions: [{ question: "pick", options: [{ label: "a" }] }],
                };
              },
            ],
            busy: [
              "A /session/status#3",
              () => {
                statuses["ses_a"] = { type: "busy" };
              },
            ],
          } as const;
          const lateRequest = {
            history: "history#1",
            recheck: "A /session/status#2",
          } as const;
          const [observedKey, observe] = observation[opts.observed];
          const edits = new Map<string, () => void>([[observedKey, observe]]);
          const holds = new Map([
            [lateRequest[opts.late], evidence],
            ["B /session/status#2", otherPoll],
          ]);
          globalThis.fetch = (async (
            input: string | URL | Request,
            init?: RequestInit,
          ) => {
            const url = typeof input === "string" ? input : input.toString();
            const dir = (init?.headers as Record<string, string>)?.[
              "x-opencode-directory"
            ];
            const key = keyOf(dir, url);
            edits.get(key)?.();
            const res = await base(input, init); // sampled now
            const hold = holds.get(key);
            if (hold) {
              hold.reached.open();
              await hold.release.promise; // ...delivered late
            }
            return res;
          }) as unknown as typeof fetch;

          const realNow = Date.now;
          let skew = 0;
          Date.now = () => realNow() + skew;
          try {
            const result = callWait(["ses_a", "ses_b"], {
              timeoutMs: 60_000,
              pollIntervalMs: 10,
            });
            await evidence.reached.promise;
            await otherPoll.reached.promise;
            await settle(); // cycle 2 has recorded its observation of ses_a
            evidence.release.open();
            await settle(); // the late evidence response has been processed
            skew = 10 * 60_000; // deadline passes while the other poll is open
            otherPoll.release.open();
            return await result;
          } finally {
            Date.now = realNow;
            evidence.release.open();
            otherPoll.release.open();
          }
        }

        test.each([
          ["an unfinished history read", "history"],
          ["a status recheck that finds the session idle", "recheck"],
        ] as const)(
          "%s that lands after a poll saw a question keeps blocked and the question",
          async (_label, late) => {
            const res = await lateEvidence({ late, observed: "question" });
            expect(res.ok).toBe(true);
            if (!res.ok) return;
            expect(res.timedOut).toBe(false);
            expect(res.waker).toEqual(["ses_a"]);
            expect(stateOf(res, "ses_a")).toBe("blocked");
            const a = res.sessions.find((s) => s.sessionId === "ses_a");
            expect(a?.resultAvailable).toBe(false);
            expect(a?.pendingQuestion?.preview).toContain("pick");
          },
        );

        test("a status recheck that finds the session idle does not complete a session a poll saw start a new turn", async () => {
          const res = await lateEvidence({ late: "recheck", observed: "busy" });
          expect(res.ok).toBe(true);
          if (!res.ok) return;
          expect(res.timedOut).toBe(true);
          expect(res.waker).toEqual([]);
          expect(stateOf(res, "ses_a")).toBe("running");
          expect(
            res.sessions.find((s) => s.sessionId === "ses_a")?.resultAvailable,
          ).toBe(false);
        });
      });

      test("a history slower than the poll interval keeps its progress and still completes", async () => {
        const base = makeWaitFetch({
          sessionDirs: { ses_slow: dirA },
          statuses: {},
        });
        let historyReads = 0;
        const polled = pollScripted(
          (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("/message?")) {
              historyReads += 1;
              await new Promise((r) => setTimeout(r, 80));
            }
            return base(input, init);
          }) as unknown as typeof fetch,
          () => undefined,
        );
        globalThis.fetch = polled.fetch;
        const res = await callWait(["ses_slow"], {
          timeoutMs: 5000,
          pollIntervalMs: 10,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_slow")).toBe("complete");
        // One read, not one per poll; status kept being polled meanwhile.
        expect(historyReads).toBe(1);
        expect(polled.polls()).toBeGreaterThan(2);
      });

      test("outstanding history reads never exceed the worker pool across polls", async () => {
        const sessionDirs = manyIdle(100, dirA);
        const base = makeWaitFetch({
          sessionDirs,
          statuses: {},
          messages: Object.fromEntries(
            Object.keys(sessionDirs).map((id) => [id, []]),
          ),
        });
        let live = 0;
        let peak = 0;
        globalThis.fetch = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = typeof input === "string" ? input : input.toString();
          if (!url.includes("/message?")) return base(input, init);
          live += 1;
          peak = Math.max(peak, live);
          try {
            await new Promise((r) => setTimeout(r, 40));
            return await base(input, init);
          } finally {
            live -= 1;
          }
        }) as unknown as typeof fetch;
        const res = await callWait(Object.keys(sessionDirs), {
          timeoutMs: 400,
          pollIntervalMs: 5,
        });
        expect(res.ok && res.timedOut).toBe(true);
        expect(peak).toBeGreaterThan(0);
        expect(peak).toBeLessThanOrEqual(4);
      });

      test("the minimum evidence budget is a first-probe allowance: later cycles never start reads past the deadline", async () => {
        // Fake clock: each /session/status poll costs 300ms; every idle
        // candidate is unfinished, so the wait cycles until its deadline.
        const realNow = Date.now;
        let now = 1_000_000;
        const t0 = now;
        const TIMEOUT = 1000;
        const historyStarts: number[] = [];
        const base = makeWaitFetch({
          sessionDirs: { ses_a: dirA },
          statuses: {},
          messages: { ses_a: [] },
        });
        Date.now = () => now;
        try {
          globalThis.fetch = (async (
            input: string | URL | Request,
            init?: RequestInit,
          ) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.endsWith("/session/status")) now += 300;
            if (url.includes("/message?")) historyStarts.push(now);
            return base(input, init);
          }) as unknown as typeof fetch;
          const res = await callWait(["ses_a"], {
            timeoutMs: TIMEOUT,
            pollIntervalMs: 1,
          });
          expect(res.ok && res.timedOut).toBe(true);
        } finally {
          Date.now = realNow;
        }
        // status polls land at +300, +600, +900 (reads follow each), then +1200
        // is past the deadline: that final cycle must read nothing.
        expect(historyStarts.length).toBeGreaterThan(0);
        expect(Math.max(...historyStarts)).toBeLessThan(t0 + TIMEOUT);
      });

      test("once one session is confirmed, a read that lands within the settle window still counts", async () => {
        const base = makeWaitFetch({
          sessionDirs: { ses_fast: dirA, ses_near: dirA, ses_far: dirA },
          statuses: {},
        });
        const hung = hangingHistory(
          (async (input: string | URL | Request, init?: RequestInit) => {
            const url = typeof input === "string" ? input : input.toString();
            if (url.includes("ses_near") && url.includes("/message?")) {
              await new Promise((r) => setTimeout(r, 80));
            }
            return base(input, init);
          }) as unknown as typeof fetch,
          (url) => url.includes("ses_far"),
        );
        globalThis.fetch = hung.fetch;
        const out = await guarded(
          callWait(["ses_fast", "ses_near", "ses_far"], {
            timeoutMs: 20_000,
            pollIntervalMs: 10,
          }),
          hung.state.release,
        );
        expect(out.stuck).toBe(false);
        const res = out.value;
        expect(res?.ok).toBe(true);
        if (!res?.ok) return;
        expect(res.waker).toEqual(["ses_fast", "ses_near"]);
        expect(stateOf(res, "ses_far")).toBe("running");
        expect(hung.state.aborted).toBe(1);
      });

      test("a very short timeout waits out a slow first history read (one-time allowance)", async () => {
        const base = makeWaitFetch({
          sessionDirs: { ses_done: dirA },
          statuses: {},
        });
        globalThis.fetch = (async (
          input: string | URL | Request,
          init?: RequestInit,
        ) => {
          const url = typeof input === "string" ? input : input.toString();
          if (url.includes("/message?")) {
            await new Promise((r) => setTimeout(r, 60));
          }
          return base(input, init);
        }) as unknown as typeof fetch;
        const res = await callWait(["ses_done"], {
          timeoutMs: 1,
          pollIntervalMs: 1,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_done")).toBe("complete");
      });

      test("a very short timeout still gets a real check of a finished session", async () => {
        globalThis.fetch = makeWaitFetch({
          sessionDirs: { ses_done: dirA },
          statuses: {},
        });
        const res = await callWait(["ses_done"], {
          timeoutMs: 1,
          pollIntervalMs: 1,
        });
        expect(res.ok).toBe(true);
        if (!res.ok) return;
        expect(res.timedOut).toBe(false);
        expect(stateOf(res, "ses_done")).toBe("complete");
      });
    });
  });
});

describe("messages()", () => {
  async function callMessages(sessionId: string, limit?: number) {
    return messages(sessionId, { context: loadContext(), limit });
  }

  test("happy path: resolves session ownership and returns chronological messages with stable identity fields", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_msg": () => ({
        body: { id: "ses_msg", directory: dirA },
      }),
      "GET /session/ses_msg/message?limit=20": () => ({
        body: [
          {
            info: { id: "msg_1", role: "user", time: { created: 1000 } },
            parts: [{ type: "text", text: "hi" }],
            unknownEnvelopeField: "must-not-survive",
          },
          {
            info: { id: "msg_2", role: "assistant", time: { created: 2000 } },
            parts: [{ type: "text", text: "hello" }],
          },
        ],
      }),
    });
    const res = await callMessages("ses_msg");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.sessionId).toBe("ses_msg");
    expect(res.project).toBe("alpha");
    expect(res.messages).toHaveLength(2);
    expect(res.messages[0]).toEqual({
      id: "msg_1",
      role: "user",
      createdAt: 1000,
      parts: [{ type: "text", text: "hi" }],
    });
    expect(res.messages[1]).toEqual({
      id: "msg_2",
      role: "assistant",
      createdAt: 2000,
      parts: [{ type: "text", text: "hello" }],
    });
    expect(JSON.stringify(res)).not.toContain("unknownEnvelopeField");
  });

  test("bounded: caller limit is forwarded to the message-list request", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_msg": () => ({
        body: { id: "ses_msg", directory: dirA },
      }),
      "GET /session/ses_msg/message?limit=5": () => ({ body: [] }),
    });
    const res = await callMessages("ses_msg", 5);
    expect(res.ok).toBe(true);
  });

  test("boundary: limit 0 is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", 0);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("boundary: negative limit is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", -1);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("boundary: fractional limit is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", 2.5);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("boundary: NaN limit is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", Number.NaN);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("boundary: Infinity limit is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", Number.POSITIVE_INFINITY);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("boundary: over-maximum limit is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await callMessages("ses_msg", 10_000);
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("error path: unknown session", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callMessages("ses_nope");
    expect(res.ok).toBe(false);
  });

  test("error path: upstream message fetch failure maps to a stable Result error", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_msg": () => ({
        body: { id: "ses_msg", directory: dirA },
      }),
      "GET /session/ses_msg/message?limit=20": () => ({
        status: 500,
        body: { secret: "leaked-token" },
      }),
    });
    const res = await callMessages("ses_msg");
    expect(res.ok).toBe(false);
  });
});

describe("questions()", () => {
  async function callQuestionsForProject(project: string) {
    return questions({ project }, { context: loadContext() });
  }
  async function callQuestionsForSession(sessionId: string) {
    return questions({ sessionId }, { context: loadContext() });
  }

  test("happy path: project-scoped read preserves a complete multi-subquestion request (>=2 subquestions, multi-select + custom)", async () => {
    globalThis.fetch = mockFetch({
      "GET /question": () => ({
        body: [
          {
            id: "que_1",
            sessionID: "ses_q1",
            questions: [
              {
                question: "Which environments?",
                header: "Environments",
                multiple: true,
                custom: false,
                options: [
                  { label: "staging", description: "staging env" },
                  { label: "prod", description: "production env" },
                ],
              },
              {
                question: "Anything else?",
                header: "Notes",
                multiple: false,
                custom: true,
                options: [{ label: "No", description: "nothing else" }],
              },
            ],
          },
        ],
      }),
    });
    const res = await callQuestionsForProject("alpha");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.questions).toHaveLength(1);
    const entry = res.questions[0];
    expect(entry?.requestId).toBe("que_1");
    expect(entry?.sessionId).toBe("ses_q1");
    expect(entry?.questions).toHaveLength(2);
    expect(entry?.questions[0]).toEqual({
      header: "Environments",
      question: "Which environments?",
      multiple: true,
      custom: false,
      options: [
        { label: "staging", description: "staging env" },
        { label: "prod", description: "production env" },
      ],
    });
    expect(entry?.questions[1]).toEqual({
      header: "Notes",
      question: "Anything else?",
      multiple: false,
      custom: true,
      options: [{ label: "No", description: "nothing else" }],
    });
  });

  test("happy path: session-scoped read filters to that session only", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [
          { id: "que_1", sessionID: "ses_q1", questions: [] },
          { id: "que_2", sessionID: "ses_other", questions: [] },
        ],
      }),
    });
    const res = await callQuestionsForSession("ses_q1");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.questions).toHaveLength(1);
    expect(res.questions[0]?.requestId).toBe("que_1");
  });

  test("error path: unknown project", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callQuestionsForProject("nonexistent");
    expect(res.ok).toBe(false);
  });

  test("error path: unknown session", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callQuestionsForSession("ses_nope");
    expect(res.ok).toBe(false);
  });

  test("error path: both project and sessionId supplied is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await questions(
      { project: "alpha", sessionId: "ses_q1" } as unknown as Parameters<
        typeof questions
      >[0],
      { context: loadContext() },
    );
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("error path: neither project nor sessionId supplied is rejected before any fetch", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response("[]", { status: 200 });
    }) as unknown as typeof fetch;
    const res = await questions(
      {} as unknown as Parameters<typeof questions>[0],
      { context: loadContext() },
    );
    expect(res.ok).toBe(false);
    expect(fetchCalled).toBe(false);
  });

  test("no directory/path fields leak in the result", async () => {
    globalThis.fetch = mockFetch({
      "GET /question": () => ({
        body: [{ id: "que_1", sessionID: "ses_q1", questions: [] }],
      }),
    });
    const res = await callQuestionsForProject("alpha");
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(JSON.stringify(res)).not.toContain(dirA);
  });
});

describe("answerQuestion()", () => {
  async function callAnswer(
    sessionId: string,
    requestId: string,
    answers: string[][],
  ) {
    return answerQuestion(
      { sessionId, requestId, answers },
      { context: loadContext() },
    );
  }

  function singleSubquestionFixture(id: string, sessionID: string) {
    return {
      id,
      sessionID,
      questions: [{ question: "Proceed?", options: [{ label: "Yes" }] }],
    };
  }

  test("happy path: sends the que_ request ID and full string[][] payload matching questions.length", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [singleSubquestionFixture("que_1", "ses_q1")],
      }),
      "POST /question/que_1/reply": (init) => {
        capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(true);
    expect(capturedBody).toEqual({ answers: [["Yes"]] });
  });

  test("happy path: multi-question cardinality (2 subquestions, 2 answer rows) round-trips", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [
          {
            id: "que_1",
            sessionID: "ses_q1",
            questions: [
              { question: "Which envs?", options: [{ label: "staging" }] },
              { question: "Notes?", options: [{ label: "No" }] },
            ],
          },
        ],
      }),
      "POST /question/que_1/reply": (init) => {
        capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [
      ["staging", "prod"],
      ["custom note"],
    ]);
    expect(res.ok).toBe(true);
    expect(capturedBody).toEqual({
      answers: [["staging", "prod"], ["custom note"]],
    });
  });

  test("validation: answers.length mismatched with entry.questions.length is refused before any mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [
          {
            id: "que_1",
            sessionID: "ses_q1",
            questions: [
              { question: "Which envs?", options: [{ label: "staging" }] },
              { question: "Notes?", options: [{ label: "No" }] },
            ],
          },
        ],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [["staging"]]);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("validation: empty answers array is refused before any mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [singleSubquestionFixture("que_1", "ses_q1")],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", []);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("validation: malformed answers (non-array row) is refused before any mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [singleSubquestionFixture("que_1", "ses_q1")],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer(
      "ses_q1",
      "que_1",
      "not-an-array" as unknown as string[][],
    );
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("cross-session guard: requestId belonging to a different session is refused before mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [singleSubquestionFixture("que_1", "ses_other")],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("validation: matched pending entry with missing questions metadata is refused before mutation (not silently treated as one row)", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        // id/sessionID present but no `questions` field at all — the
        // upstream entry is missing its subquestion metadata entirely.
        body: [{ id: "que_1", sessionID: "ses_q1" }],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("validation: matched pending entry with an empty questions array is refused before mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "que_1", sessionID: "ses_q1", questions: [] }],
      }),
      "POST /question/que_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: true };
      },
    });
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });

  test("error path: stale/unknown question id", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({ body: [] }),
    });
    const res = await callAnswer("ses_q1", "que_stale", [["Yes"]]);
    expect(res.ok).toBe(false);
  });

  test("error path: unknown session", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callAnswer("ses_nope", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
  });

  test("error path: upstream reply failure maps to a stable Result error without raw body", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_q1": () => ({
        body: { id: "ses_q1", directory: dirA },
      }),
      "GET /question": () => ({
        body: [singleSubquestionFixture("que_1", "ses_q1")],
      }),
      "POST /question/que_1/reply": () => ({
        status: 500,
        body: { secret: "leaked-token" },
      }),
    });
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
  });

  test("error path: GET /question returning malformed JSON is refused before any mutation", async () => {
    let replyCalled = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      if (url.includes("/session/ses_q1") && !url.includes("/question")) {
        return new Response(JSON.stringify({ id: "ses_q1", directory: dirA }), {
          status: 200,
        });
      }
      if (url.includes("/question") && !url.includes("/reply")) {
        return new Response("not-json{{{", { status: 200 });
      }
      if (url.includes("/reply")) {
        replyCalled = true;
        return new Response("true", { status: 200 });
      }
      return new Response("[]", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await callAnswer("ses_q1", "que_1", [["Yes"]]);
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
  });
});

describe("toDispatchArgs onPendingQuestion", () => {
  test("valid 'blocked' value is accepted and preserved", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "ses_1",
      onPendingQuestion: "blocked",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.onPendingQuestion).toBe("blocked");
  });

  test("valid 'question-reply' value is accepted and preserved", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "ses_1",
      onPendingQuestion: "question-reply",
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.onPendingQuestion).toBe("question-reply");
  });

  test("omitted value is accepted (undefined, preserving default dispatch behavior)", () => {
    const res = toDispatchArgs({ prompt: "hi", sessionId: "ses_1" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.onPendingQuestion).toBeUndefined();
  });

  test("invalid value is rejected with a Result error", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "ses_1",
      onPendingQuestion: "reject" as unknown as "blocked",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("onPendingQuestion");
  });
});

describe("dispatch() with onPendingQuestion: 'blocked' policy", () => {
  test("compatibility: default dispatch behavior for a blocked session remains question-reply", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
      "POST /question/q_1/reply": () => ({ status: 200, body: {} }),
    });
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "yes" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("question-reply");
  });

  test("compatibility: default dispatch preserves old fail-open behavior when GET /question 500s (falls through to follow-up)", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ status: 500, body: { error: "boom" } }),
      "POST /session/ses_steer/prompt_async": () => ({ status: 204 }),
    });
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "more" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("follow-up");
  });

  test("safety: onPendingQuestion 'blocked' returns a typed blocked result and sends neither reply nor follow-up prompt", async () => {
    let replyCalled = false;
    let promptCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
      "POST /question/q_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: {} };
      },
      "POST /session/ses_steer/prompt_async": () => {
        promptCalled = true;
        return { status: 204 };
      },
    });
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "yes", onPendingQuestion: "blocked" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("blocked");
    expect(replyCalled).toBe(false);
    expect(promptCalled).toBe(false);
  });

  test("fail-closed: onPendingQuestion 'blocked' with GET /question returning 500 returns a stable error and sends neither reply nor follow-up prompt", async () => {
    let replyCalled = false;
    let promptCalled = false;
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ status: 500, body: { error: "boom" } }),
      "POST /question/q_1/reply": () => {
        replyCalled = true;
        return { status: 200, body: {} };
      },
      "POST /session/ses_steer/prompt_async": () => {
        promptCalled = true;
        return { status: 204 };
      },
    });
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "yes", onPendingQuestion: "blocked" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
    expect(promptCalled).toBe(false);
  });

  test("fail-closed: onPendingQuestion 'blocked' with GET /question returning malformed JSON returns a stable error and sends neither reply nor follow-up prompt", async () => {
    let replyCalled = false;
    let promptCalled = false;
    globalThis.fetch = (async (input: string | URL | Request) => {
      const url = typeof input === "string" ? input : input.toString();
      const path = url.replace("http://127.0.0.1:4096", "");
      if (path === "/session/ses_steer") {
        return new Response(
          JSON.stringify({ id: "ses_steer", directory: dirA }),
          { status: 200 },
        );
      }
      if (path === "/question") {
        return new Response("not-json{{{", { status: 200 });
      }
      if (path === "/question/q_1/reply") {
        replyCalled = true;
        return new Response("{}", { status: 200 });
      }
      if (path === "/session/ses_steer/prompt_async") {
        promptCalled = true;
        return new Response(null, { status: 204 });
      }
      return new Response("[]", { status: 404 });
    }) as unknown as typeof fetch;
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "yes", onPendingQuestion: "blocked" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(false);
    expect(replyCalled).toBe(false);
    expect(promptCalled).toBe(false);
  });

  test("no pending question: onPendingQuestion 'blocked' still dispatches a normal follow-up", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ body: [] }),
      "POST /session/ses_steer/prompt_async": () => ({ status: 204 }),
    });
    const res = await dispatch(
      { sessionId: "ses_steer", prompt: "more", onPendingQuestion: "blocked" },
      { context: loadContext() },
    );
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("follow-up");
  });
});

// --- dispatch message correlation -------------------------------------------

const DISPATCH_MESSAGE_ID_SHAPE = /^msg_[0-9a-f]{12}[0-9A-Za-z]{14}$/;

describe("createDispatchMessageId()", () => {
  const ORIGINAL_DATE_NOW = Date.now;

  afterEach(() => {
    Date.now = ORIGINAL_DATE_NOW;
  });

  test("returns a string matching msg_ + 12 lowercase hex + 14 base62", () => {
    const id = createDispatchMessageId();
    expect(typeof id).toBe("string");
    expect(id).toMatch(DISPATCH_MESSAGE_ID_SHAPE);
  });

  test("produces distinct ids across calls", () => {
    const ids = new Set(
      Array.from({ length: 50 }, () => createDispatchMessageId()),
    );
    expect(ids.size).toBe(50);
  });

  test("same-ms calls encode a monotonically increasing counter in the hex prefix", () => {
    Date.now = () => 1_700_000_000_000;
    const a = createDispatchMessageId();
    const b = createDispatchMessageId();
    const c = createDispatchMessageId();
    const hexOf = (id: string) => id.slice(4, 16);
    const numOf = (id: string) => BigInt(`0x${hexOf(id)}`);
    expect(numOf(b)).toBeGreaterThan(numOf(a));
    expect(numOf(c)).toBeGreaterThan(numOf(b));
  });

  test("a later millisecond always sorts after an earlier millisecond's ids, even after the counter advances", () => {
    Date.now = () => 1_700_000_000_000;
    const a1 = createDispatchMessageId();
    const a2 = createDispatchMessageId();
    const a3 = createDispatchMessageId();
    Date.now = () => 1_700_000_000_001;
    const b1 = createDispatchMessageId();
    const hexOf = (id: string) => BigInt(`0x${id.slice(4, 16)}`);
    expect(hexOf(b1)).toBeGreaterThan(hexOf(a1));
    expect(hexOf(b1)).toBeGreaterThan(hexOf(a2));
    expect(hexOf(b1)).toBeGreaterThan(hexOf(a3));
  });

  test("counter resets on a new millisecond (does not keep climbing from the prior ms)", () => {
    Date.now = () => 2_000_000_000_000;
    createDispatchMessageId();
    createDispatchMessageId();
    const lastOfFirstMs = createDispatchMessageId();
    Date.now = () => 2_000_000_000_001;
    const firstOfSecondMs = createDispatchMessageId();
    const counterOf = (id: string) => BigInt(`0x${id.slice(4, 16)}`) & 0xfffn;
    // The new ms's counter starts low again — it must not equal or exceed
    // the prior ms's already-advanced counter by coincidence of unbounded
    // growth; assert it's within the small range a fresh-ms counter uses.
    expect(counterOf(firstOfSecondMs)).toBeLessThan(counterOf(lastOfFirstMs));
  });
});

const VALID_MESSAGE_ID = "msg_0123456789abABCDEFGHIJKLmn";

describe("toDispatchArgs messageId", () => {
  test("valid msg_ id is preserved exactly", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.messageId).toBe(VALID_MESSAGE_ID);
  });

  test("omitted messageId is preserved as undefined", () => {
    const res = toDispatchArgs({ prompt: "hi", project: "alpha" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.messageId).toBeUndefined();
  });

  test("empty string messageId is rejected with a stable generic error", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("messageId missing msg_ prefix is rejected", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "0123456789abABCDEFGHIJKLmn",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("messageId with path traversal is rejected", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "msg_../../etc/passwd",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("messageId with header/CRLF-like content is rejected", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "msg_abc\r\nX-Injected: 1",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("messageId with non-alphanumeric token characters (dots/slashes) is rejected", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "msg_abc.def/ghi",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("uppercase A-F in the 12-char hex prefix is rejected (hex prefix must be exact-lowercase)", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "msg_0123456789ABABCDEFGHIJKLmn",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
    expect(res.error).not.toContain("0123456789AB");
  });

  test("messageId with correct alphabet but wrong hex/base62 segment lengths (short) is rejected", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "msg_0123456789abABC", // hex segment ok, base62 segment too short
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
  });

  test("oversized messageId is rejected, and the rejected value is never echoed in the error", () => {
    const oversized = `msg_${"a".repeat(10_000)}`;
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: oversized,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).not.toContain(oversized);
    expect(res.error).not.toContain("a".repeat(100));
    expect(res.error.length).toBeLessThan(500);
  });

  test("rejected messageId containing injection-like/control content is never echoed in the error", () => {
    const malicious = "msg_\r\nX-Injected: evil\x00<script>alert(1)</script>";
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: malicious,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).not.toContain("X-Injected");
    expect(res.error).not.toContain("<script>");
    expect(res.error).not.toContain("\r\n");
  });

  test("invalid messageId error message is identical regardless of the rejected input (stable generic error)", () => {
    const r1 = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: "bad",
    });
    const r2 = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: `msg_${"z".repeat(500)}`,
    });
    expect(r1.ok).toBe(false);
    expect(r2.ok).toBe(false);
    if (r1.ok || r2.ok) return;
    expect(r1.error).toBe(r2.error);
  });

  test("messageId preserved on steer shape too", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      sessionId: "ses_1",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.messageId).toBe(VALID_MESSAGE_ID);
  });

  test("true optional omission: ok:true result omits the messageId key entirely when not supplied", () => {
    const res = toDispatchArgs({ prompt: "hi", project: "alpha" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect("messageId" in res).toBe(false);
  });

  test("true optional inclusion: ok:true result includes the messageId key when supplied", () => {
    const res = toDispatchArgs({
      prompt: "hi",
      project: "alpha",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect("messageId" in res).toBe(true);
  });
});

describe("dispatch() messageId threading", () => {
  test("new-session: messageID is sent in prompt_async body and returned in result when provided", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_new_1" } }),
      "POST /session/ses_new_1/prompt_async": (init) => {
        capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
        return { status: 204 };
      },
    });
    const res = await callDispatch({
      project: "alpha",
      prompt: "hello",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("new");
    if (res.mode !== "new") return;
    expect(res.messageId).toBe(VALID_MESSAGE_ID);
    expect("messageId" in res).toBe(true);
    expect(capturedBody).toMatchObject({
      messageID: VALID_MESSAGE_ID,
      parts: [{ type: "text", text: "hello" }],
    });
  });

  test("new-session: messageID field omitted from body and result when not provided", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_new_1" } }),
      "POST /session/ses_new_1/prompt_async": (init) => {
        capturedBody = init?.body
          ? (JSON.parse(init.body as string) as Record<string, unknown>)
          : undefined;
        return { status: 204 };
      },
    });
    const res = await callDispatch({ project: "alpha", prompt: "hello" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("new");
    if (res.mode !== "new") return;
    expect(res.messageId).toBeUndefined();
    expect("messageId" in res).toBe(false);
    expect(capturedBody).toBeDefined();
    expect(capturedBody && "messageID" in capturedBody).toBe(false);
  });

  test("follow-up: messageID is sent in prompt_async body and returned in result when provided", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ body: [] }),
      "POST /session/ses_steer/prompt_async": (init) => {
        capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
        return { status: 204 };
      },
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "more",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("follow-up");
    if (res.mode !== "follow-up") return;
    expect(res.messageId).toBe(VALID_MESSAGE_ID);
    expect("messageId" in res).toBe(true);
    expect(capturedBody).toMatchObject({
      messageID: VALID_MESSAGE_ID,
      parts: [{ type: "text", text: "more" }],
    });
  });

  test("follow-up: messageID field omitted from body and result when not provided", async () => {
    let capturedBody: Record<string, unknown> | undefined;
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ body: [] }),
      "POST /session/ses_steer/prompt_async": (init) => {
        capturedBody = init?.body
          ? (JSON.parse(init.body as string) as Record<string, unknown>)
          : undefined;
        return { status: 204 };
      },
    });
    const res = await callDispatch({ sessionId: "ses_steer", prompt: "more" });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("follow-up");
    if (res.mode !== "follow-up") return;
    expect(res.messageId).toBeUndefined();
    expect("messageId" in res).toBe(false);
    expect(capturedBody).toBeDefined();
    expect(capturedBody && "messageID" in capturedBody).toBe(false);
  });

  test("blocked: messageId is never present on the result even if supplied", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "yes",
      onPendingQuestion: "blocked",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("blocked");
    expect("messageId" in res).toBe(false);
  });

  test("question-reply: messageId is not sent to the question-answer endpoint and not present on the result", async () => {
    let capturedBody: unknown;
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
      "POST /question/q_1/reply": (init) => {
        capturedBody = init?.body ? JSON.parse(init.body as string) : undefined;
        return { status: 200, body: {} };
      },
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "yes",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(true);
    if (!res.ok) return;
    expect(res.mode).toBe("question-reply");
    expect("messageId" in res).toBe(false);
    expect(capturedBody).toMatchObject({ answers: [["yes"]] });
    expect(
      capturedBody && (capturedBody as Record<string, unknown>)["messageID"],
    ).toBeUndefined();
  });
});

describe("dispatch() messageId defense in depth (bypassing toDispatchArgs)", () => {
  test("invalid messageId is rejected before any context/network I/O for new-session shape", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const res = await callDispatch({
      project: "alpha",
      prompt: "hi",
      messageId: "not-a-valid-id",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
    expect(fetchCalled).toBe(false);
  });

  test("invalid messageId is rejected before any context/network I/O for steer shape", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;

    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "hi",
      messageId: "also-invalid",
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.error).toContain("messageId");
    expect(fetchCalled).toBe(false);
  });

  test("uppercase A-F in the 12-char hex prefix supplied directly to dispatch() is rejected before any network I/O, with a stable non-echoing error", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const uppercaseHexPrefix = "msg_0123456789ABABCDEFGHIJKLmn";

    const res = await callDispatch({
      project: "alpha",
      prompt: "hi",
      messageId: uppercaseHexPrefix,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(fetchCalled).toBe(false);
    expect(res.error).toContain("messageId");
    expect(res.error).not.toContain("0123456789AB");
  });

  test("oversized messageId supplied directly to dispatch() is rejected with zero fetch calls and no echo", async () => {
    let fetchCalled = false;
    globalThis.fetch = (async () => {
      fetchCalled = true;
      return new Response(null, { status: 200 });
    }) as unknown as typeof fetch;
    const oversized = `msg_${"x".repeat(5000)}`;

    const res = await callDispatch({
      project: "alpha",
      prompt: "hi",
      messageId: oversized,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(fetchCalled).toBe(false);
    expect(res.error).not.toContain(oversized);
  });
});

describe("dispatch() typed partial-failure metadata (dispatchFailure)", () => {
  test("new-session: session-create POST fails -> phase indeterminate (the create request may have landed server-side even though the response was lost/errored), no sessionId known", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ status: 500, body: { error: "boom" } }),
    });
    const res = await callDispatch({
      project: "alpha",
      prompt: "hi",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure).toBeDefined();
    expect(res.dispatchFailure?.phase).toBe("indeterminate");
    expect(res.dispatchFailure?.project).toBe("alpha");
    expect(res.dispatchFailure?.sessionId).toBeUndefined();
  });

  test("new-session: session created but prompt_async fails -> phase indeterminate with sessionId, project, messageId", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_created_1" } }),
      "POST /session/ses_created_1/prompt_async": () => ({
        status: 500,
        body: { error: "boom" },
      }),
    });
    const res = await callDispatch({
      project: "alpha",
      prompt: "hi",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure).toBeDefined();
    expect(res.dispatchFailure?.phase).toBe("indeterminate");
    expect(res.dispatchFailure?.project).toBe("alpha");
    expect(res.dispatchFailure?.sessionId).toBe("ses_created_1");
    expect(res.dispatchFailure?.messageId).toBe(VALID_MESSAGE_ID);
  });

  test("new-session: session created, prompt_async fails, no messageId supplied -> dispatchFailure omits messageId key", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_created_2" } }),
      "POST /session/ses_created_2/prompt_async": () => ({
        status: 500,
        body: { error: "boom" },
      }),
    });
    const res = await callDispatch({ project: "alpha", prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure?.sessionId).toBe("ses_created_2");
    expect(res.dispatchFailure && "messageId" in res.dispatchFailure).toBe(
      false,
    );
  });

  test("new-session: malformed /session response after create -> phase indeterminate (mutation may have happened)", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { notASession: true } }),
    });
    const res = await callDispatch({ project: "alpha", prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure?.phase).toBe("indeterminate");
    expect(res.dispatchFailure?.project).toBe("alpha");
  });

  test("existing-session: follow-up prompt_async fails -> phase indeterminate with sessionId, project, messageId", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({ body: [] }),
      "POST /session/ses_steer/prompt_async": () => ({
        status: 500,
        body: { error: "boom" },
      }),
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "more",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure?.phase).toBe("indeterminate");
    expect(res.dispatchFailure?.sessionId).toBe("ses_steer");
    expect(res.dispatchFailure?.project).toBe("alpha");
    expect(res.dispatchFailure?.messageId).toBe(VALID_MESSAGE_ID);
  });

  test("existing-session: question-reply POST fails -> dispatchFailure includes session/project but omits messageId", async () => {
    globalThis.fetch = mockFetch({
      "GET /session/ses_steer": () => ({
        body: { id: "ses_steer", directory: dirA },
      }),
      "GET /question": () => ({
        body: [{ id: "q_1", sessionID: "ses_steer" }],
      }),
      "POST /question/q_1/reply": () => ({
        status: 500,
        body: { error: "boom" },
      }),
    });
    const res = await callDispatch({
      sessionId: "ses_steer",
      prompt: "yes",
      messageId: VALID_MESSAGE_ID,
    });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(res.dispatchFailure?.phase).toBe("indeterminate");
    expect(res.dispatchFailure?.sessionId).toBe("ses_steer");
    expect(res.dispatchFailure?.project).toBe("alpha");
    expect(res.dispatchFailure && "messageId" in res.dispatchFailure).toBe(
      false,
    );
  });

  test("target resolution failure (unknown project) before any mutation -> no dispatchFailure claim of a sent prompt (legacy error, or not_sent if present)", async () => {
    globalThis.fetch = mockFetch({});
    const res = await callDispatch({ project: "nonexistent", prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    // Definitely pre-mutation: must never claim indeterminate (which implies
    // a mutation may have happened).
    expect(res.dispatchFailure?.phase).not.toBe("indeterminate");
  });

  test("no raw response body/error text leaks through dispatchFailure fields", async () => {
    globalThis.fetch = mockFetch({
      "POST /session": () => ({ body: { id: "ses_created_3" } }),
      "POST /session/ses_created_3/prompt_async": () => ({
        status: 500,
        body: { error: "SENTINEL_SECRET_BODY" },
      }),
    });
    const res = await callDispatch({ project: "alpha", prompt: "hi" });
    expect(res.ok).toBe(false);
    if (res.ok) return;
    expect(JSON.stringify(res.dispatchFailure)).not.toContain(
      "SENTINEL_SECRET_BODY",
    );
  });
});
