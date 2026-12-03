import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { spawn } from "node:child_process";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  captureIdentity,
  discoveryFilePath,
  isAlive,
  lockFilePath,
  logFilePath,
  probePid,
  provisionalFilePath,
  readDiscovery,
  readProvisional,
  stateDirFor,
  writeDiscovery,
  writeProvisional,
} from "./discovery";
import { ensureServer, stopServer } from "./server";
import {
  resetStartupSeam,
  type StartupHook,
  setStartupHook,
  setStopHook,
} from "./server-startup-seam";
import { setRecoveryEnvForTests } from "./startup-recovery";

// U3 startup cutover. `ensureServer` holds the spawn lock, spawns a detached
// child, records it provisionally, waits for readiness and only then publishes
// discovery. Between those steps the roster can be repointed, deleted or
// invalidated, and `stopServer` can run against a half-started daemon.
//
// Determinism: a private startup seam (`server-startup-seam.ts`, not a public
// option or type) pauses `ensureServer` at named phases for ONE roster path —
// no sleeps, no timing windows. The "daemon" is the repo's stub server; the
// only foreign process is a throwaway `sleep` this test owns. Everything lives
// under a mkdtemp dir with XDG_STATE_HOME redirected into it.
//
// Known limit (not tested, not claimed): none of this is a lock. A roster
// rewritten between the final check and the discovery write, or any manual
// rewrite of lock/provisional/discovery files, is outside what these checks
// can observe.

setDefaultTimeout(30_000);

const STUB_COMMAND = ["bun", "test/fixtures/stub-server.ts"];
const REPO_ROOT = process.cwd();
const REGISTRATION = "/run/space-bus-test/registration.json";

let dir: string;
let rosterPath: string;
let originalXdg: string | undefined;
let foreign: ReturnType<typeof spawn>;
const killList: number[] = [];

function writeV1(managed: Record<string, unknown> = {}): void {
  writeFileSync(
    rosterPath,
    JSON.stringify({
      server: {
        managed: { command: STUB_COMMAND, cwd: REPO_ROOT, ...managed },
      },
      projects: [],
    }),
  );
}

function writeJson(value: unknown): void {
  writeFileSync(rosterPath, JSON.stringify(value));
}

async function waitUntilDead(pid: number, budgetMs = 5000): Promise<boolean> {
  const start = Date.now();
  while (Date.now() - start < budgetMs) {
    if (!isAlive(pid)) return true;
    await new Promise((resolve) => setTimeout(resolve, 25));
  }
  return !isAlive(pid);
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "space-bus-startup-cutover-")));
  rosterPath = join(dir, "spacebus.json");
  originalXdg = process.env["XDG_STATE_HOME"];
  process.env["XDG_STATE_HOME"] = join(dir, "state");
  foreign = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
  foreign.unref();
  killList.push(foreign.pid as number);
  writeV1();
});

afterEach(() => {
  resetStartupSeam();
  setRecoveryEnvForTests(undefined);
  // A daemon that startup published (or recorded) must not outlive the test
  // even when an assertion failed before the test could track it.
  for (const record of [
    readDiscovery(rosterPath),
    readProvisional(rosterPath),
  ]) {
    if (record && record.pid !== foreign.pid) killList.push(record.pid);
  }
  // Only pids this test itself spawned or recorded (stub children, the
  // `sleep` fixture) — group form first, since the stub leads its own group.
  for (const pid of killList.splice(0)) {
    for (const target of [-pid, pid]) {
      try {
        process.kill(target, "SIGKILL");
      } catch {
        // already gone
      }
    }
  }
  if (originalXdg === undefined) delete process.env["XDG_STATE_HOME"];
  else process.env["XDG_STATE_HOME"] = originalXdg;
  rmSync(dir, { recursive: true, force: true });
});

/** Runs ensureServer with `hook` registered for this roster only. */
async function ensureWith(hook: StartupHook): Promise<{
  error?: Error;
  pid?: number;
}> {
  setStartupHook(rosterPath, hook);
  try {
    const handle = await ensureServer(rosterPath, {
      readinessBudgetMs: 10_000,
    });
    killList.push(handle.pid);
    return { pid: handle.pid };
  } catch (error) {
    return { error: error as Error };
  }
}

const SHARED_REPOINT = () =>
  writeJson({
    server: { shared: { registrationPath: REGISTRATION } },
    projects: [],
  });

/** Roster states that must never be started or published against. */
const BREAKERS: Array<[string, () => void]> = [
  ["roster becomes invalid JSON", () => writeFileSync(rosterPath, "{ nope")],
  [
    "roster becomes unreadable (directory in its place)",
    () => {
      rmSync(rosterPath);
      mkdirSync(rosterPath);
    },
  ],
  [
    "roster becomes a symlink loop",
    () => {
      rmSync(rosterPath);
      symlinkSync(join(dir, "loop-b"), rosterPath);
      symlinkSync(rosterPath, join(dir, "loop-b"));
    },
  ],
  ["roster is repointed to v2 shared", SHARED_REPOINT],
  [
    "roster gains an ambiguous designation",
    () => writeJson({ server: { managed: {}, shared: null }, projects: [] }),
  ],
  ["roster is deleted", () => rmSync(rosterPath)],
  [
    "roster becomes an external (baseUrl) roster",
    () =>
      writeJson({
        server: { baseUrl: "http://127.0.0.1:4999" },
        projects: [],
      }),
  ],
  [
    "roster has both baseUrl and managed (v1-schema-invalid)",
    () =>
      writeJson({
        server: {
          baseUrl: "http://127.0.0.1:4999",
          managed: { command: STUB_COMMAND, cwd: REPO_ROOT },
        },
        projects: [],
      }),
  ],
  [
    "roster managed block is schema-invalid",
    () => writeJson({ server: { managed: { command: "not-an-array" } } }),
  ],
  ["roster has no server block (v1-invalid, not shared)", () => writeJson({})],
];

/** Managed config changes that materially alter what would be spawned. */
const CHANGED_CONFIG: Array<[string, () => void]> = [
  ["command changed", () => writeV1({ command: [...STUB_COMMAND, "--other"] })],
  ["cwd changed", () => writeV1({ cwd: dir })],
  ["port changed", () => writeV1({ port: 45678 })],
];

function foreignRecord(password: string) {
  const pid = foreign.pid as number;
  return {
    pid,
    identity: captureIdentity(pid) ?? "foreign-identity",
    password,
  };
}

function spyOnSignals(): {
  signals: Array<{ target: number; sig: string }>;
  restore: () => void;
} {
  const original = process.kill.bind(process);
  const signals: Array<{ target: number; sig: string }> = [];
  // biome-ignore lint/suspicious/noExplicitAny: wrapping an overloaded builtin
  (process as any).kill = (target: number, sig?: string | number) => {
    if (sig !== undefined && sig !== 0 && sig !== "0") {
      signals.push({ target, sig: String(sig) });
    }
    return original(target, sig as NodeJS.Signals);
  };
  return {
    signals,
    restore: () => {
      // biome-ignore lint/suspicious/noExplicitAny: restoring the builtin
      (process as any).kill = original;
    },
  };
}

describe("U3 startup cutover: ensureServer", () => {
  test("control: a legitimate v1 startup passes every phase and publishes", async () => {
    const phases: string[] = [];
    const out = await ensureWith((phase) => {
      phases.push(phase);
      const prov = readProvisional(rosterPath);
      if (prov) killList.push(prov.pid);
    });
    expect(out.error).toBeUndefined();
    expect(phases).toEqual([
      "lock-held",
      "after-recovery",
      "provisional-written",
      "before-publish",
    ]);
    expect(readDiscovery(rosterPath)?.pid).toBe(out.pid as number);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    expect(await stopServer(rosterPath)).toEqual({ stopped: true });
  });

  for (const [name, breakRoster] of BREAKERS) {
    test(`early window: ${name} while the lock is held, before anything is spawned`, async () => {
      const phases: string[] = [];
      const out = await ensureWith((phase) => {
        phases.push(phase);
        breakRoster();
      });
      expect(out.error).toBeDefined();
      expect(out.error?.message).toContain(rosterPath);
      expect(out.error?.message).not.toContain(REGISTRATION);
      expect(phases).toEqual(["lock-held"]);
      // Nothing was spawned, recorded or published; the lock was released.
      expect(existsSync(logFilePath(rosterPath))).toBe(false);
      expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
      expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
      expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    });
  }

  for (const [name, breakRoster] of [...BREAKERS, ...CHANGED_CONFIG]) {
    test(`before publication: ${name} after spawn; own child and records cleaned, nothing published`, async () => {
      const phases: string[] = [];
      let childPid = 0;
      const spy = spyOnSignals();
      let out: Awaited<ReturnType<typeof ensureWith>>;
      try {
        out = await ensureWith((phase) => {
          phases.push(phase);
          if (phase === "provisional-written") {
            childPid = (readProvisional(rosterPath)?.pid as number) ?? 0;
            killList.push(childPid);
          }
          if (phase === "before-publish") breakRoster();
        });
      } finally {
        spy.restore();
      }
      expect(out.error).toBeDefined();
      expect(out.error?.message).toContain(rosterPath);
      expect(out.error?.message).not.toContain(REGISTRATION);
      expect(phases).toEqual([
        "lock-held",
        "after-recovery",
        "provisional-written",
        "before-publish",
      ]);
      expect(childPid).toBeGreaterThan(1);
      expect(await waitUntilDead(childPid)).toBe(true);
      expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
      expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
      expect(existsSync(lockFilePath(rosterPath))).toBe(false);
      expect(isAlive(foreign.pid as number)).toBe(true);
      // Exactly one group SIGTERM at the child we spawned. No bare-pid signal,
      // no SIGKILL (it exited on SIGTERM), nothing aimed at any other pid.
      expect(spy.signals).toEqual([{ target: -childPid, sig: "SIGTERM" }]);
    });
  }

  test("a before-publish hook that throws still cleans up our child and record", async () => {
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
      }
      if (phase === "before-publish") throw new Error("barrier boom");
    });
    expect(out.error?.message).toContain("barrier boom");
    expect(await waitUntilDead(childPid)).toBe(true);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
  });

  test("a provisional-written hook that throws still cleans up our child and record", async () => {
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
        throw new Error("barrier boom");
      }
    });
    expect(out.error?.message).toContain("barrier boom");
    expect(await waitUntilDead(childPid)).toBe(true);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
  });

  /** Starts an ensure that aborts at before-publish with termination forced to
   * stay unconfirmed: signals are recorded instead of delivered, so the real
   * child keeps running and its recovery record must survive. */
  async function abortWithUnconfirmedTermination(): Promise<{
    childPid: number;
    error?: Error;
    signals: Array<{ target: number; signal: string }>;
  }> {
    const signals: Array<{ target: number; signal: string }> = [];
    setRecoveryEnvForTests({
      kill: (target, signal) => {
        signals.push({ target, signal });
      },
      graceMs: 20,
      pollMs: 2,
    });
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
      }
      if (phase === "before-publish") SHARED_REPOINT();
    });
    setRecoveryEnvForTests(undefined);
    return { childPid, error: out.error, signals };
  }

  test("if termination cannot be confirmed the provisional record is kept and the failure says so", async () => {
    const { childPid, error, signals } =
      await abortWithUnconfirmedTermination();
    expect(error?.message).toMatch(/could not be confirmed/i);
    expect(error?.message).not.toMatch(/was stopped/i);
    expect(readProvisional(rosterPath)?.pid).toBe(childPid);
    expect(isAlive(childPid)).toBe(true); // nothing was really delivered
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    // Verified leader: group TERM, then (still verified) group KILL. Only ever
    // the child we spawned.
    expect(signals).toEqual([
      { target: -childPid, signal: "SIGTERM" },
      { target: -childPid, signal: "SIGKILL" },
    ]);
  });

  test("a later ensure re-verifies and reaps the retained record, then starts fresh", async () => {
    const { childPid } = await abortWithUnconfirmedTermination();
    expect(readProvisional(rosterPath)?.pid).toBe(childPid);
    writeV1(); // operator restored the v1 roster
    const out = await ensureWith(() => {});
    expect(out.error).toBeUndefined();
    expect(out.pid).not.toBe(childPid);
    expect(await waitUntilDead(childPid)).toBe(true);
    expect(readDiscovery(rosterPath)?.pid).toBe(out.pid as number);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
  });

  test("a later ensure fails closed on a retained record it cannot verify: no duplicate, no overwrite", async () => {
    const { childPid } = await abortWithUnconfirmedTermination();
    const before = readProvisional(rosterPath);
    writeV1(); // operator restored the v1 roster
    setRecoveryEnvForTests({ probePid: () => "unknown" });
    const phases: string[] = [];
    const out = await ensureWith((phase) => {
      phases.push(phase);
    });
    expect(out.error?.message).toContain(rosterPath);
    expect(out.error?.message).toContain(String(childPid));
    expect(out.error?.message).toContain(provisionalFilePath(rosterPath));
    expect(out.error?.message).not.toContain(before?.password as string);
    // Never reached a spawn: only the lock phase ran, the record is untouched.
    expect(phases).toEqual(["lock-held"]);
    expect(readProvisional(rosterPath)).toEqual(before);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    expect(isAlive(childPid)).toBe(true);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
  });

  test("a successor's provisional record survives an aborted startup; only our child dies", async () => {
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
      }
      if (phase === "before-publish") {
        writeProvisional(rosterPath, {
          ...foreignRecord("successor-secret"),
          since: Date.now(),
        });
        SHARED_REPOINT();
      }
    });
    expect(out.error).toBeDefined();
    expect(await waitUntilDead(childPid)).toBe(true);
    const kept = readProvisional(rosterPath);
    expect(kept?.password).toBe("successor-secret");
    expect(kept?.pid).toBe(foreign.pid as number);
    expect(isAlive(foreign.pid as number)).toBe(true);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("a live foreign discovery record is never overwritten by our publication", async () => {
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
      }
      if (phase === "before-publish") {
        writeDiscovery(rosterPath, {
          ...foreignRecord("successor-secret"),
          port: 4999,
          spawnConfig: {},
          baseUrl: "http://127.0.0.1:4999",
        });
      }
    });
    expect(out.error).toBeDefined();
    expect(out.error?.message).toContain(rosterPath);
    expect(await waitUntilDead(childPid)).toBe(true);
    const kept = readDiscovery(rosterPath);
    expect(kept?.pid).toBe(foreign.pid as number);
    expect(kept?.password).toBe("successor-secret");
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(isAlive(foreign.pid as number)).toBe(true);
  });
});

describe("U3 startup cutover: stopServer during startup", () => {
  for (const phaseName of ["lock-held", "provisional-written"] as const) {
    test(`never reports an all-clear while startup holds the lock (${phaseName})`, async () => {
      let stopOutcome:
        | { value: { stopped: boolean } }
        | { error: Error }
        | undefined;
      let childAliveDuringStop = false;
      let provisionalDuringStop = false;
      const out = await ensureWith(async (phase) => {
        const prov = readProvisional(rosterPath);
        if (prov) killList.push(prov.pid);
        if (phase !== phaseName) return;
        stopOutcome = await stopServer(rosterPath).then(
          (value) => ({ value }),
          (error: Error) => ({ error }),
        );
        childAliveDuringStop = prov ? isAlive(prov.pid) : false;
        provisionalDuringStop = existsSync(provisionalFilePath(rosterPath));
      });
      expect(out.error).toBeUndefined();
      // Explicit, retryable, clearly non-success — not `{ stopped: false }`.
      expect(stopOutcome).toBeDefined();
      expect(stopOutcome && "error" in stopOutcome).toBe(true);
      if (stopOutcome && "error" in stopOutcome) {
        expect(stopOutcome.error.message).toContain("start");
        expect(stopOutcome.error.message).toContain(rosterPath);
        expect(stopOutcome.error.message).toContain("retry");
      }
      if (phaseName === "provisional-written") {
        expect(childAliveDuringStop).toBe(true);
        expect(provisionalDuringStop).toBe(true);
      }
      // The refused stop did not disturb startup; once it finishes, stop works.
      expect(readDiscovery(rosterPath)?.pid).toBe(out.pid as number);
      expect(await stopServer(rosterPath)).toEqual({ stopped: true });
    });
  }

  function writeLock(lock: unknown): void {
    mkdirSync(stateDirFor(rosterPath), { recursive: true });
    writeFileSync(lockFilePath(rosterPath), JSON.stringify(lock));
  }

  test("a parsed live lock with NO recorded identity is not an all-clear", async () => {
    writeLock({ pid: process.pid, startTime: "", since: Date.now() });
    const err = await stopServer(rosterPath).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("starting");
    expect(err?.message).toContain(rosterPath);
    expect(existsSync(lockFilePath(rosterPath))).toBe(true);
  });

  test("a live pid whose recorded identity DIFFERS (recycled) is a stale lock, not startup", async () => {
    writeLock({
      pid: process.pid,
      startTime: "recorded-but-different",
      since: Date.now(),
    });
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
  });

  test("a live provisional child with no recorded identity is not an all-clear, and stop signals nothing", async () => {
    writeProvisional(rosterPath, {
      pid: foreign.pid as number,
      identity: "",
      password: "orphan-secret",
      since: Date.now() - 60_000,
    });
    const spy = spyOnSignals();
    let err: Error | undefined;
    try {
      err = await stopServer(rosterPath).then(
        () => undefined,
        (e: Error) => e,
      );
    } finally {
      spy.restore();
    }
    expect(err?.message).toContain("starting");
    expect(spy.signals).toEqual([]);
    expect(isAlive(foreign.pid as number)).toBe(true);
    expect(readProvisional(rosterPath)?.password).toBe("orphan-secret");
  });

  test("control: nothing starting means stopped:false, not an error", async () => {
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
  });

  test("control: a lock whose owner is dead is not 'startup in progress'", async () => {
    writeLock({ pid: 2_147_483_000, startTime: "gone", since: Date.now() });
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
  });

  test("control: a deleted roster still reports stopped:false with nothing recorded", async () => {
    rmSync(rosterPath);
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
  });
});

// --- Review findings: recovery -> spawn, stop across publication, retained group,
// --- foreign/unverifiable publication ---------------------------------------

function stubOrphan(): number {
  // A real, identity-verifiable stub the test spawned, recorded as an orphan.
  const child = spawn("bun", STUB_COMMAND.slice(1), {
    cwd: REPO_ROOT,
    detached: true,
    stdio: "ignore",
    env: { ...process.env, STUB_NO_READY: "1" },
  });
  child.unref();
  const pid = child.pid as number;
  killList.push(pid);
  return pid;
}

async function waitForIdentity(pid: number): Promise<string> {
  for (let i = 0; i < 100; i++) {
    const id = captureIdentity(pid);
    if (id) return id;
    await new Promise((resolve) => setTimeout(resolve, 20));
  }
  throw new Error("identity never became readable");
}

describe("U3 startup cutover: roster is re-validated after orphan recovery", () => {
  for (const [name, breakRoster] of [
    ["repointed to v2 shared", SHARED_REPOINT],
    ["deleted", () => rmSync(rosterPath)],
    [
      "external (baseUrl)",
      () =>
        writeJson({
          server: { baseUrl: "http://127.0.0.1:4999" },
          projects: [],
        }),
    ],
    [
      "managed block schema-invalid",
      () => writeJson({ server: { managed: { command: "x" } } }),
    ],
  ] as Array<[string, () => void]>) {
    test(`${name} while recovery was in flight: refused, nothing spawned`, async () => {
      const phases: string[] = [];
      const out = await ensureWith((phase) => {
        phases.push(phase);
        if (phase === "after-recovery") breakRoster();
      });
      expect(out.error).toBeDefined();
      expect(out.error?.message).toContain(rosterPath);
      expect(out.error?.message).not.toContain(REGISTRATION);
      expect(phases).toEqual(["lock-held", "after-recovery"]);
      expect(existsSync(logFilePath(rosterPath))).toBe(false);
      expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
      expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
      expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    });
  }

  test("an already-owned orphan is still cleaned up, but the new spawn is refused", async () => {
    const orphanPid = stubOrphan();
    writeProvisional(rosterPath, {
      pid: orphanPid,
      identity: await waitForIdentity(orphanPid),
      password: "orphan-secret",
      since: Date.now() - 60_000,
    });
    const out = await ensureWith((phase) => {
      if (phase === "after-recovery") SHARED_REPOINT();
    });
    expect(out.error).toBeDefined();
    // Cleanup of the recorded, identity-verified orphan is not a new spawn.
    expect(await waitUntilDead(orphanPid)).toBe(true);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(existsSync(logFilePath(rosterPath))).toBe(false);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("a managed config changed during recovery is what gets spawned and recorded", async () => {
    const changed = [...STUB_COMMAND, "--changed-during-recovery"];
    const out = await ensureWith((phase) => {
      if (phase === "after-recovery") writeV1({ command: changed });
    });
    expect(out.error).toBeUndefined();
    expect(readDiscovery(rosterPath)?.spawnConfig.command).toEqual(changed);
  });
});

describe("U3 startup cutover: stop across publication", () => {
  test("a startup that publishes between stop's discovery read and its marker check is stopped, not ignored", async () => {
    let publishedPid = 0;
    setStopHook(rosterPath, async (phase) => {
      if (phase !== "after-marker-check") return;
      const handle = await ensureServer(rosterPath, {
        readinessBudgetMs: 10_000,
      });
      publishedPid = handle.pid;
      killList.push(handle.pid);
    });
    const result = await stopServer(rosterPath);
    expect(publishedPid).toBeGreaterThan(1);
    expect(result).toEqual({ stopped: true });
    expect(await waitUntilDead(publishedPid)).toBe(true);
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("control: nothing publishes in that window means stopped:false", async () => {
    let fired = false;
    setStopHook(rosterPath, () => {
      fired = true;
    });
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
    expect(fired).toBe(true);
  });
});

describe("U3 startup cutover: stop and a retained provisional group", () => {
  const FAKE = 424_242;

  function recordFake(identity = "recorded identity"): void {
    writeProvisional(rosterPath, {
      pid: FAKE,
      identity,
      password: "retained-secret",
      since: Date.now() - 60_000,
    });
  }

  test.each([
    ["leader ESRCH, group present", "absent", "present", undefined],
    ["leader ESRCH, group unprobeable", "absent", "unknown", undefined],
    [
      "pid recycled (identity differs), group present",
      "present",
      "present",
      "someone else",
    ],
  ] as const)(
    "%s: stop reports it, signals nothing, keeps the record",
    async (_n, leader, group, otherIdentity) => {
      recordFake();
      setRecoveryEnvForTests({
        probePid: () => leader,
        probeGroup: () => group,
        identityOf: () => otherIdentity ?? null,
      });
      const spy = spyOnSignals();
      let err: Error | undefined;
      try {
        err = await stopServer(rosterPath).then(
          () => undefined,
          (e: Error) => e,
        );
      } finally {
        spy.restore();
      }
      expect(err?.message).toContain(rosterPath);
      expect(err?.message).toMatch(/process group/i);
      expect(err?.message).not.toContain("retained-secret");
      expect(spy.signals).toEqual([]);
      expect(readProvisional(rosterPath)?.password).toBe("retained-secret");
    },
  );

  test("control: leader gone and the group confirmed ESRCH does not block stop", async () => {
    recordFake();
    setRecoveryEnvForTests({
      probePid: () => "absent",
      probeGroup: () => "absent",
    });
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
  });

  test("real fixture: a dead leader with a surviving group is reported and never signalled", async () => {
    const leader = spawn("sh", ["-c", "sleep 120 & exit 0"], {
      detached: true,
      stdio: "ignore",
    });
    leader.unref();
    const leaderPid = leader.pid as number;
    killList.push(leaderPid);
    await new Promise<void>((resolve) => leader.once("exit", () => resolve()));
    writeProvisional(rosterPath, {
      pid: leaderPid,
      identity: "Thu Jan  1 00:00:00 1970 sh",
      password: "retained-secret",
      since: Date.now() - 60_000,
    });
    const spy = spyOnSignals();
    let err: Error | undefined;
    try {
      err = await stopServer(rosterPath).then(
        () => undefined,
        (e: Error) => e,
      );
    } finally {
      spy.restore();
    }
    expect(err?.message).toMatch(/process group/i);
    expect(spy.signals).toEqual([]);
    expect(() => process.kill(-leaderPid, 0)).not.toThrow(); // still there
  });
});

describe("U3 startup cutover: publication vs a foreign discovery record", () => {
  async function publishAgainst(foreignRecordFields: {
    pid: number;
    identity: string;
  }): Promise<{ error?: Error; pid?: number; childPid: number }> {
    let childPid = 0;
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") {
        childPid = readProvisional(rosterPath)?.pid as number;
        killList.push(childPid);
      }
      if (phase === "before-publish") {
        writeDiscovery(rosterPath, {
          ...foreignRecordFields,
          password: "successor-secret",
          port: 4999,
          spawnConfig: {},
          baseUrl: "http://127.0.0.1:4999",
        });
      }
    });
    return { ...out, childPid };
  }

  test("a live foreign pid with NO recorded identity is unverifiable, so it is preserved", async () => {
    const out = await publishAgainst({
      pid: foreign.pid as number,
      identity: "",
    });
    expect(out.error?.message).toContain(rosterPath);
    expect(await waitUntilDead(out.childPid)).toBe(true);
    const kept = readDiscovery(rosterPath);
    expect(kept?.pid).toBe(foreign.pid as number);
    expect(kept?.password).toBe("successor-secret");
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(isAlive(foreign.pid as number)).toBe(true);
  });

  test("a foreign pid whose probe is uncertain is preserved even with a matching identity", async () => {
    const fpid = foreign.pid as number;
    setRecoveryEnvForTests({
      probePid: (pid) => (pid === fpid ? "unknown" : probePid(pid)),
    });
    const out = await publishAgainst({
      pid: fpid,
      identity: foreignRecord("x").identity,
    });
    expect(out.error).toBeDefined();
    expect(readDiscovery(rosterPath)?.pid).toBe(fpid);
    expect(await waitUntilDead(out.childPid)).toBe(true);
  });

  test("control: a positively stale record (pid ESRCH) is overwritten and startup publishes", async () => {
    const out = await publishAgainst({
      pid: 2_147_483_000,
      identity: "long gone",
    });
    expect(out.error).toBeUndefined();
    expect(readDiscovery(rosterPath)?.pid).toBe(out.pid as number);
    expect(readDiscovery(rosterPath)?.password).not.toBe("successor-secret");
  });

  test("control: a positively stale record (live pid, different recorded identity) is overwritten", async () => {
    const out = await publishAgainst({
      pid: foreign.pid as number,
      identity: "a different process entirely",
    });
    expect(out.error).toBeUndefined();
    expect(readDiscovery(rosterPath)?.pid).toBe(out.pid as number);
    expect(isAlive(foreign.pid as number)).toBe(true);
  });
});

// --- PR 323 blockers: stop cleanup is generation-exact; the provisional write is
// --- inside the abort scope ----------------------------------------------------

describe("U3 startup cutover: stop never unlinks a successor's discovery", () => {
  function successorFields(password = "successor-secret") {
    return {
      ...foreignRecord(password),
      port: 4999,
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4999",
    };
  }

  test("control: with no replacement the normal stop still removes its own record", async () => {
    const out = await ensureWith(() => {});
    expect(out.error).toBeUndefined();
    let fired = false;
    setStopHook(rosterPath, (phase) => {
      if (phase === "before-record-cleanup") fired = true;
    });
    expect(await stopServer(rosterPath)).toEqual({ stopped: true });
    expect(fired).toBe(true);
    expect(await waitUntilDead(out.pid as number)).toBe(true);
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("a successor published while the old daemon was being stopped is preserved, and stop does not claim an all-clear", async () => {
    const out = await ensureWith(() => {});
    setStopHook(rosterPath, (phase) => {
      if (phase === "before-record-cleanup") {
        writeDiscovery(rosterPath, successorFields());
      }
    });
    const err = await stopServer(rosterPath).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain(rosterPath);
    expect(err?.message).toMatch(/different server/);
    expect(err?.message).not.toContain("successor-secret");
    expect(await waitUntilDead(out.pid as number)).toBe(true); // old one did stop
    const kept = readDiscovery(rosterPath);
    expect(kept?.pid).toBe(foreign.pid as number);
    expect(kept?.password).toBe("successor-secret");
    expect(isAlive(foreign.pid as number)).toBe(true);
  });

  test("a stale record's cleanup does not unlink a successor that appeared meanwhile", async () => {
    writeDiscovery(rosterPath, {
      port: 4998,
      pid: 2_147_483_000,
      identity: "bogus-dead-identity",
      password: "stale-secret",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4998",
    });
    setStopHook(rosterPath, (phase) => {
      if (phase === "before-record-cleanup") {
        writeDiscovery(rosterPath, successorFields());
      }
    });
    const err = await stopServer(rosterPath).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toMatch(/different server/);
    expect(readDiscovery(rosterPath)?.password).toBe("successor-secret");
  });

  test("a record with the same pid and identity but a different credential is a different generation", async () => {
    const out = await ensureWith(() => {});
    const original = readDiscovery(rosterPath);
    expect(original).not.toBeNull();
    setStopHook(rosterPath, (phase) => {
      if (phase === "before-record-cleanup" && original) {
        writeDiscovery(rosterPath, { ...original, password: "rotated-secret" });
      }
    });
    await expect(stopServer(rosterPath)).rejects.toThrow(/different server/);
    expect(await waitUntilDead(out.pid as number)).toBe(true);
    expect(readDiscovery(rosterPath)?.password).toBe("rotated-secret");
  });

  test("an unreadable record at cleanup time is treated as someone else's and left alone", async () => {
    await ensureWith(() => {});
    setStopHook(rosterPath, (phase) => {
      if (phase === "before-record-cleanup") {
        writeFileSync(discoveryFilePath(rosterPath), "{ half-written");
      }
    });
    await expect(stopServer(rosterPath)).rejects.toThrow(/different server/);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });
});

describe("U3 startup cutover: a failed provisional write is inside the abort scope", () => {
  /** Makes writeProvisional fail deterministically (EISDIR): a directory sits
   * where the record file would go. It is NOT ours and must survive. */
  function blockProvisionalWrite(): void {
    mkdirSync(provisionalFilePath(rosterPath), { recursive: true });
  }

  test("the verified owned child is terminated, nothing is published, the blocker is untouched", async () => {
    blockProvisionalWrite();
    const phases: string[] = [];
    const spy = spyOnSignals();
    let out: Awaited<ReturnType<typeof ensureWith>>;
    try {
      out = await ensureWith((phase) => {
        phases.push(phase);
      });
    } finally {
      spy.restore();
    }
    expect(out.error).toBeDefined();
    expect(out.error?.message).not.toMatch(/was stopped/i);
    expect(phases).toEqual(["lock-held", "after-recovery"]); // never got further
    // Exactly one group SIGTERM, at the child we spawned.
    expect(spy.signals).toHaveLength(1);
    const first = spy.signals[0];
    expect(first?.sig).toBe("SIGTERM");
    const childPid = -(first?.target as number);
    killList.push(childPid);
    expect(await waitUntilDead(childPid)).toBe(true);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(true); // foreign blocker
  });

  test("if termination is uncertain it says so, does NOT claim a retained record, and leaks no secret", async () => {
    blockProvisionalWrite();
    const signals: Array<{ target: number; signal: string }> = [];
    setRecoveryEnvForTests({
      kill: (target, signal) => {
        signals.push({ target, signal });
      },
      graceMs: 20,
      pollMs: 2,
    });
    const out = await ensureWith(() => {});
    setRecoveryEnvForTests(undefined);
    for (const s of signals) killList.push(-s.target);
    expect(out.error).toBeDefined();
    const message = out.error?.message ?? "";
    expect(message).toMatch(/could not be confirmed terminated/);
    expect(message).toMatch(/no recovery record exists/);
    expect(message).not.toMatch(/recovery record was kept/);
    expect(message).toMatch(/independently identify/);
    expect(signals.map((s) => s.signal)).toEqual(["SIGTERM", "SIGKILL"]);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
    expect(existsSync(lockFilePath(rosterPath))).toBe(false);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(true); // foreign blocker
  });

  test("control: an unconfirmed abort that DID write its record still says it was kept", async () => {
    const signals: Array<{ target: number; signal: string }> = [];
    setRecoveryEnvForTests({
      kill: (target, signal) => {
        signals.push({ target, signal });
      },
      graceMs: 20,
      pollMs: 2,
    });
    const out = await ensureWith((phase) => {
      if (phase === "provisional-written") SHARED_REPOINT();
      if (phase === "before-publish") SHARED_REPOINT();
    });
    setRecoveryEnvForTests(undefined);
    for (const s of signals) killList.push(-s.target);
    expect(out.error?.message).toMatch(/recovery record was kept/);
    expect(out.error?.message).not.toMatch(/no recovery record exists/);
  });
});

// --- PR 323 round 2: a `stopped:false` stop only answers for a clear observation --

describe("U3 startup cutover: stale stop vs a concurrent startup", () => {
  function deferred() {
    let resolve!: () => void;
    const promise = new Promise<void>((r) => {
      resolve = r;
    });
    return { promise, resolve };
  }

  function writeStale(): void {
    writeDiscovery(rosterPath, {
      port: 4998,
      pid: 2_147_483_000,
      identity: "bogus-dead-identity",
      password: "stale-secret",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4998",
    });
  }

  test("control: an ordinary stale cleanup with no successor still returns stopped:false", async () => {
    writeStale();
    const phases: string[] = [];
    setStopHook(rosterPath, (phase) => {
      phases.push(phase);
    });
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
    expect(phases).toEqual([
      "before-record-cleanup",
      "after-final-marker-check",
    ]);
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("a stale stop finishing while a real ensure holds the lock (paused after lock acquisition) is a retry, not an all-clear", async () => {
    writeStale();
    const stopAtCleanup = deferred();
    const releaseStop = deferred();
    const ensureAtLock = deferred();
    const releaseEnsure = deferred();
    const spy = spyOnSignals();
    try {
      setStopHook(rosterPath, async (phase) => {
        if (phase !== "before-record-cleanup") return;
        stopAtCleanup.resolve();
        await releaseStop.promise;
      });
      // Stop has read the stale record and is paused just before its cleanup.
      const stopP = stopServer(rosterPath).then(
        (value) => ({ value }),
        (error: Error) => ({ error }),
      );
      await stopAtCleanup.promise;

      // A real ensure now reaps the stale record, takes the lock, and pauses.
      setStartupHook(rosterPath, async (phase) => {
        if (phase !== "lock-held") return;
        ensureAtLock.resolve();
        await releaseEnsure.promise;
      });
      const ensureP = ensureServer(rosterPath, { readinessBudgetMs: 10_000 });
      await ensureAtLock.promise;
      expect(existsSync(lockFilePath(rosterPath))).toBe(true);
      expect(readDiscovery(rosterPath)).toBeNull(); // ensure already reaped it

      // Stop finishes its stale cleanup (record: absent) while startup is in flight.
      releaseStop.resolve();
      const outcome = await stopP;
      expect("error" in outcome).toBe(true);
      if ("error" in outcome) {
        expect(outcome.error.message).toMatch(/starting/);
        expect(outcome.error.message).toContain(rosterPath);
        expect(outcome.error.message).toContain("retry");
      }

      // Startup is undisturbed: it resumes, spawns and publishes.
      releaseEnsure.resolve();
      const handle = await ensureP;
      killList.push(handle.pid);
      expect(readDiscovery(rosterPath)?.pid).toBe(handle.pid);
      expect(isAlive(handle.pid)).toBe(true);
      expect(spy.signals).toEqual([]); // nothing signalled by stop or the dead-record reap
    } finally {
      spy.restore();
      releaseStop.resolve();
      releaseEnsure.resolve();
    }
  });

  test("a startup that publishes between the final marker check and the final discovery read is reported, not lost", async () => {
    writeStale();
    let publishedPid = 0;
    const spy = spyOnSignals();
    try {
      setStopHook(rosterPath, async (phase) => {
        if (phase !== "after-final-marker-check") return;
        const handle = await ensureServer(rosterPath, {
          readinessBudgetMs: 10_000,
        });
        publishedPid = handle.pid;
        killList.push(handle.pid);
      });
      const err = await stopServer(rosterPath).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(publishedPid).toBeGreaterThan(1);
      expect(err?.message).toMatch(/different server/);
      expect(err?.message).toContain(rosterPath);
      expect(readDiscovery(rosterPath)?.pid).toBe(publishedPid);
      expect(isAlive(publishedPid)).toBe(true);
      expect(spy.signals).toEqual([]);
    } finally {
      spy.restore();
    }
  });
});
