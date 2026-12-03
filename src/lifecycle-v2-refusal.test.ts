import {
  afterEach,
  beforeEach,
  describe,
  expect,
  setDefaultTimeout,
  test,
} from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import {
  chmodSync,
  closeSync,
  existsSync,
  constants as fsConstants,
  fstatSync,
  mkdirSync,
  mkdtempSync,
  openSync,
  readdirSync,
  readFileSync,
  readlinkSync,
  realpathSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import { runServe, runService } from "./cli";
import {
  captureIdentity,
  discoveryFilePath,
  isAlive,
  stateDirFor,
  writeDiscovery,
  writeProvisional,
} from "./discovery";
import type { ExecResult, ExecSeam } from "./launchd";
import type { ServerHandle, ServerStatus } from "./server";
import {
  attachServer,
  ensureServer,
  serverStatus,
  stopServer,
  superviseServer,
} from "./server";
import {
  installService,
  serviceStatus,
  startService,
  stopService,
  uninstallService,
} from "./service";

// U3: lifecycle gate. A roster that designates a v2 shared service (or whose
// designation is ambiguous/malformed, or whose generation cannot be proven)
// must refuse EVERY lifecycle entry point before it inspects/reaps discovery,
// takes locks, spawns, signals, writes a plist or runs launchctl.
//
// Hermetic: XDG_STATE_HOME and the LaunchAgents dir live under a mkdtemp dir,
// launchctl is an injected spy, and the "daemon" is a throwaway `sleep` whose
// liveness we assert. Nothing here touches launchd or a real state dir.

setDefaultTimeout(30_000);

const REGISTRATION = "/run/space-bus-test/registration.json";
const REPO_ROOT = process.cwd();
const CLI_PATH = join(REPO_ROOT, "src/cli.ts");

let dir: string; // everything lives under here; snapshotted whole
let rosterPath: string;
let launchAgentsDir: string;
let markerPath: string; // a spawn would create this
let sleeper: ChildProcess;
let originalXdg: string | undefined;

type Variant = {
  name: string;
  /** Writes the roster; returns whether status may still read it. */
  write: () => void;
  statusRefused: boolean;
};

function writeJson(value: unknown): void {
  writeFileSync(rosterPath, JSON.stringify(value));
}

const spawnCommand = () => ({
  command: ["sh", "-c", `touch ${markerPath}`],
  cwd: dir,
});

const MUTATING_VARIANTS = (): Variant[] => [
  {
    name: "valid shared v2",
    write: () =>
      writeJson({
        server: { shared: { registrationPath: REGISTRATION } },
        projects: [],
      }),
    statusRefused: true,
  },
  {
    name: "shared mixed with managed (spawnable)",
    write: () =>
      writeJson({
        server: {
          managed: spawnCommand(),
          shared: { registrationPath: REGISTRATION },
        },
        projects: [],
      }),
    statusRefused: true,
  },
  {
    name: "shared mixed with baseUrl",
    write: () =>
      writeJson({
        server: {
          baseUrl: "http://127.0.0.1:4999",
          shared: { registrationPath: REGISTRATION },
        },
        projects: [],
      }),
    statusRefused: true,
  },
  {
    name: "malformed designation (shared: null) beside managed",
    write: () =>
      writeJson({
        server: { managed: spawnCommand(), shared: null },
        projects: [],
      }),
    statusRefused: true,
  },
  {
    name: "invalid JSON (generation unprovable)",
    write: () => writeFileSync(rosterPath, "{ not json"),
    statusRefused: false,
  },
  {
    name: "unreadable roster (directory in its place)",
    write: () => mkdirSync(rosterPath),
    statusRefused: false,
  },
];

// --- fixtures --------------------------------------------------------------

type Tree = Record<string, string>;

function snapshot(root: string): Tree {
  const out: Tree = {};
  const walk = (path: string, rel: string): void => {
    // Open first, then fstat/read through the same fd: no check-then-use gap
    // between a stat and a later path-based read. O_NOFOLLOW means a symlink
    // is never followed (ELOOP); it is recorded as its own link entry, so a
    // dangling or looping link snapshots the same as a live one.
    let fd: number;
    try {
      fd = openSync(path, fsConstants.O_RDONLY | fsConstants.O_NOFOLLOW);
    } catch (err) {
      if ((err as NodeJS.ErrnoException).code === "ELOOP") {
        out[rel] = `link:${readlinkSync(path)}`;
        return;
      }
      throw err;
    }
    try {
      const stat = fstatSync(fd);
      const mode = (stat.mode & 0o777).toString(8);
      if (stat.isDirectory()) {
        out[rel] = `dir:${mode}`;
        for (const name of readdirSync(path).sort()) {
          walk(join(path, name), `${rel}/${name}`);
        }
      } else if (stat.isFile()) {
        out[rel] = `file:${mode}:${readFileSync(fd, "utf8")}`;
      } else {
        out[rel] = `other:${mode}`;
      }
    } finally {
      closeSync(fd);
    }
  };
  walk(root, "");
  return out;
}

/** Seeds a live-looking discovery record + fresh provisional record that
 * point at the sleeper — the things a mutating verb would inspect/reap/kill. */
function seedState(): void {
  const pid = sleeper.pid as number;
  const identity = captureIdentity(pid) ?? "sleeper-identity";
  writeDiscovery(rosterPath, {
    port: 4999,
    pid,
    identity,
    password: "seeded-password",
    spawnConfig: {},
    baseUrl: "http://127.0.0.1:4999",
  });
  writeProvisional(rosterPath, {
    pid,
    identity,
    password: "seeded-password",
    since: Date.now(),
  });
}

/** Seeds a STALE (dead pid) discovery record — what a v1 status would reap. */
function seedStaleDiscovery(): void {
  writeDiscovery(rosterPath, {
    port: 4998,
    pid: 2_147_483_000,
    identity: "bogus-dead-identity",
    password: "stale-password",
    spawnConfig: {},
    baseUrl: "http://127.0.0.1:4998",
  });
}

function captureStderr(): { get: () => string; restore: () => void } {
  const original = process.stderr.write.bind(process.stderr);
  let buf = "";
  // biome-ignore lint/suspicious/noExplicitAny: test stub for stderr.write's overloaded signature
  (process.stderr.write as any) = (chunk: any) => {
    buf += chunk.toString();
    return true;
  };
  return {
    get: () => buf,
    restore: () => {
      process.stderr.write = original;
    },
  };
}

type Outcome = { refused: boolean; message: string };

/** Normalises a library call into "did it refuse, and with what text". */
async function refusalOf(call: () => unknown): Promise<Outcome> {
  try {
    const result = (await call()) as unknown;
    if (
      typeof result === "object" &&
      result !== null &&
      "ok" in result &&
      (result as { ok: unknown }).ok === false
    ) {
      return {
        refused: true,
        message: String((result as unknown as { error: unknown }).error),
      };
    }
    return { refused: false, message: "" };
  } catch (err) {
    return { refused: true, message: (err as Error).message };
  }
}

function expectRefusalText(message: string): void {
  expect(message).toContain(rosterPath);
  expect(message).not.toContain(REGISTRATION);
  expect(message).not.toContain("seeded-password");
}

interface ExecSpy {
  seam: ExecSeam;
  calls: string[][];
}

function execSpy(): ExecSpy {
  const calls: string[][] = [];
  const seam: ExecSeam = async (args): Promise<ExecResult> => {
    calls.push(args);
    return { code: 3, stdout: "", stderr: "Could not find" };
  };
  return { seam, calls };
}

function serviceDeps(exec: ExecSeam, statusCalls: string[]) {
  return {
    exec,
    platform: "darwin" as const,
    uid: 501,
    execPath: "/usr/local/bin/bun",
    cliEntryPath: "/usr/local/lib/space-bus/dist/cli.js",
    launchAgentsDir,
    sleep: async () => {},
    verifyBudgetMs: 5,
    serverStatus: (path: string): ServerStatus => {
      statusCalls.push(path);
      return { running: false };
    },
  };
}

beforeEach(() => {
  dir = realpathSync(mkdtempSync(join(tmpdir(), "space-bus-u3-gate-")));
  rosterPath = join(dir, "spacebus.json");
  launchAgentsDir = join(dir, "LaunchAgents");
  markerPath = join(dir, "SPAWNED");
  mkdirSync(launchAgentsDir);
  originalXdg = process.env["XDG_STATE_HOME"];
  process.env["XDG_STATE_HOME"] = join(dir, "state");
  sleeper = spawn("sleep", ["120"], { detached: true, stdio: "ignore" });
  sleeper.unref();
});

afterEach(() => {
  try {
    process.kill(sleeper.pid as number, "SIGKILL");
  } catch {
    // already gone
  }
  if (originalXdg === undefined) delete process.env["XDG_STATE_HOME"];
  else process.env["XDG_STATE_HOME"] = originalXdg;
  try {
    chmodSync(dir, 0o700);
  } catch {
    // ignore
  }
  rmSync(dir, { recursive: true, force: true });
});

// --- snapshot fixture ------------------------------------------------------

describe("snapshot fixture helper", () => {
  test("records file mode+content, dir mode, and symlinks without following them", () => {
    const file = join(dir, "plain.txt");
    writeFileSync(file, "hello", { mode: 0o640 });
    chmodSync(file, 0o640);
    mkdirSync(join(dir, "sub"), { mode: 0o750 });
    chmodSync(join(dir, "sub"), 0o750);
    writeFileSync(join(dir, "sub", "inner.txt"), "inner");
    symlinkSync(file, join(dir, "to-file"));
    symlinkSync(join(dir, "sub"), join(dir, "to-dir"));
    symlinkSync(join(dir, "missing"), join(dir, "dangling"));
    symlinkSync(join(dir, "loop-b"), join(dir, "loop-a"));
    symlinkSync(join(dir, "loop-a"), join(dir, "loop-b"));

    const snap = snapshot(dir);

    expect(snap["/plain.txt"]).toBe("file:640:hello");
    expect(snap["/sub"]).toBe("dir:750");
    expect(snap["/sub/inner.txt"]).toMatch(/^file:\d+:inner$/);
    expect(snap["/to-file"]).toBe(`link:${file}`);
    expect(snap["/to-dir"]).toBe(`link:${join(dir, "sub")}`);
    expect(snap["/dangling"]).toBe(`link:${join(dir, "missing")}`);
    expect(snap["/loop-a"]).toBe(`link:${join(dir, "loop-b")}`);
    expect(snap["/loop-b"]).toBe(`link:${join(dir, "loop-a")}`);
    // Symlink targets are never descended into.
    expect(Object.keys(snap).some((k) => k.startsWith("/to-dir/"))).toBe(false);
  });

  test("detects a file swapped for a symlink at the same path", () => {
    const target = join(dir, "target.txt");
    const swapped = join(dir, "swapped.txt");
    writeFileSync(target, "same");
    writeFileSync(swapped, "same");
    const before = snapshot(dir);

    rmSync(swapped);
    symlinkSync(target, swapped);

    expect(snapshot(dir)).not.toEqual(before);
    expect(snapshot(dir)["/swapped.txt"]).toBe(`link:${target}`);
  });
});

// --- library entry points --------------------------------------------------

describe("U3 lifecycle gate: server.ts library entry points", () => {
  for (const seeded of [false, true]) {
    for (const variant of MUTATING_VARIANTS()) {
      const ctx = `${variant.name}${seeded ? " + live discovery/provisional" : " + no state"}`;

      const prepare = (): Tree => {
        variant.write();
        if (seeded) seedState();
        return snapshot(dir);
      };

      test(`ensureServer refuses before any effect: ${ctx}`, async () => {
        const before = prepare();
        const out = await refusalOf(() =>
          ensureServer(rosterPath, { readinessBudgetMs: 50 }),
        );
        expect(out.refused).toBe(true);
        expectRefusalText(out.message);
        expect(snapshot(dir)).toEqual(before);
        expect(existsSync(markerPath)).toBe(false);
        expect(isAlive(sleeper.pid as number)).toBe(true);
      });

      test(`stopServer refuses before any effect: ${ctx}`, async () => {
        const before = prepare();
        const out = await refusalOf(() => stopServer(rosterPath));
        expect(out.refused).toBe(true);
        expectRefusalText(out.message);
        expect(snapshot(dir)).toEqual(before);
        expect(isAlive(sleeper.pid as number)).toBe(true);
      });

      test(`attachServer refuses before reading/reaping discovery: ${ctx}`, () => {
        const before = prepare();
        let message = "";
        try {
          attachServer(rosterPath);
        } catch (err) {
          message = (err as Error).message;
        }
        expect(message).not.toBe("");
        expectRefusalText(message);
        expect(snapshot(dir)).toEqual(before);
      });

      test(`superviseServer refuses before any tick/probe/stop: ${ctx}`, async () => {
        const before = prepare();
        const calls: string[] = [];
        const handle: ServerHandle = {
          baseUrl: "http://127.0.0.1:4999",
          credentials: { username: "opencode", password: "seeded-password" },
          pid: sleeper.pid as number,
          port: 4999,
        };
        const out = await refusalOf(() =>
          superviseServer(rosterPath, handle, {
            intervalMs: 1,
            sleep: async () => {},
            shouldStop: () => false,
            status: () => {
              calls.push("status");
              return { running: false };
            },
            probe: async () => {
              calls.push("probe");
              return "retry";
            },
            stop: async () => {
              calls.push("stop");
              return { stopped: false };
            },
          }),
        );
        expect(out.refused).toBe(true);
        expectRefusalText(out.message);
        expect(calls).toEqual([]);
        expect(snapshot(dir)).toEqual(before);
        expect(isAlive(sleeper.pid as number)).toBe(true);
      });

      test(`serverStatus ${variant.statusRefused ? "refuses" : "stays non-mutating"}: ${ctx}`, () => {
        const before = prepare();
        let message = "";
        let status: ServerStatus | undefined;
        try {
          status = serverStatus(rosterPath);
        } catch (err) {
          message = (err as Error).message;
        }
        if (variant.statusRefused) {
          expect(message).not.toBe("");
          expectRefusalText(message);
          expect(status).toBeUndefined();
        } else {
          // Unprovable generation: liveness may be reported, never reaped.
          expect(message).toBe("");
        }
        expect(snapshot(dir)).toEqual(before);
        expect(isAlive(sleeper.pid as number)).toBe(true);
      });
    }
  }

  test("status on an unprovable roster does not reap a stale record that v1 status would reap", () => {
    writeFileSync(rosterPath, "{ not json");
    seedStaleDiscovery();
    const before = snapshot(dir);
    expect(serverStatus(rosterPath)).toEqual({ running: false });
    expect(snapshot(dir)).toEqual(before);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });

  test("control: a plain v1 roster still reaps a stale record on status and stop", async () => {
    writeJson({ server: { managed: {} }, projects: [] });
    seedStaleDiscovery();
    expect(serverStatus(rosterPath)).toEqual({ running: false });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);

    seedStaleDiscovery();
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("control: a missing roster is not refused (stop of a deleted-v1 roster still cleans its record)", async () => {
    seedStaleDiscovery();
    expect(await stopServer(rosterPath)).toEqual({ stopped: false });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("a roster reached through a symlink alias is gated on the file it resolves to", async () => {
    writeJson({
      server: { shared: { registrationPath: REGISTRATION } },
      projects: [],
    });
    const alias = join(dir, "alias.json");
    symlinkSync(rosterPath, alias);
    seedState();
    const before = snapshot(dir);
    expect((await refusalOf(() => stopServer(alias))).refused).toBe(true);
    expect((await refusalOf(() => ensureServer(alias))).refused).toBe(true);
    expect(snapshot(dir)).toEqual(before);
    expect(isAlive(sleeper.pid as number)).toBe(true);
  });
});

// --- service library entry points -------------------------------------------

describe("U3 lifecycle gate: service.ts library entry points", () => {
  const verbs = [
    ["installService", installService],
    ["uninstallService", uninstallService],
    ["stopService", stopService],
    ["startService", startService],
  ] as const;

  for (const seeded of [false, true]) {
    for (const variant of MUTATING_VARIANTS()) {
      for (const [verbName, verb] of verbs) {
        test(`${verbName} refuses before lock/plist/launchctl/status: ${variant.name}${seeded ? " + state" : ""}`, async () => {
          variant.write();
          if (seeded) seedState();
          const before = snapshot(dir);
          const { seam, calls } = execSpy();
          const statusCalls: string[] = [];
          const result = await verb(rosterPath, serviceDeps(seam, statusCalls));
          expect(result.ok).toBe(false);
          if (result.ok) return;
          expectRefusalText(result.error);
          expect(calls).toEqual([]);
          expect(statusCalls).toEqual([]);
          expect(readdirSync(launchAgentsDir)).toEqual([]);
          expect(snapshot(dir)).toEqual(before);
          expect(isAlive(sleeper.pid as number)).toBe(true);
        });
      }
    }
  }

  for (const variant of MUTATING_VARIANTS()) {
    test(`serviceStatus ${variant.statusRefused ? "refuses before launchctl" : "stays read-only"}: ${variant.name}`, async () => {
      variant.write();
      seedStaleDiscovery();
      const before = snapshot(dir);
      const { seam, calls } = execSpy();
      const statusCalls: string[] = [];
      const result = await serviceStatus(
        rosterPath,
        serviceDeps(seam, statusCalls),
      );
      if (variant.statusRefused) {
        expect(result.ok).toBe(false);
        if (result.ok) return;
        expectRefusalText(result.error);
        expect(calls).toEqual([]);
        expect(statusCalls).toEqual([]);
      }
      expect(snapshot(dir)).toEqual(before);
    });
  }

  test("a shared roster reached through a symlink alias refuses every service verb", async () => {
    writeJson({
      server: { shared: { registrationPath: REGISTRATION } },
      projects: [],
    });
    const alias = join(dir, "alias.json");
    symlinkSync(rosterPath, alias);
    const before = snapshot(dir);
    for (const [, verb] of verbs) {
      const { seam, calls } = execSpy();
      const result = await verb(alias, serviceDeps(seam, []));
      expect(result.ok).toBe(false);
      expect(calls).toEqual([]);
    }
    expect(snapshot(dir)).toEqual(before);
  });

  test("control: uninstall of a deleted (missing) v1 roster still proceeds", async () => {
    const { seam } = execSpy();
    const result = await uninstallService(rosterPath, serviceDeps(seam, []));
    expect(result.ok).toBe(true);
  });

  test("control: uninstall through a dangling alias to a deleted v1 roster still proceeds", async () => {
    const alias = join(dir, "alias.json");
    symlinkSync(join(dir, "deleted-target.json"), alias);
    const { seam } = execSpy();
    const result = await uninstallService(alias, serviceDeps(seam, []));
    expect(result.ok).toBe(true);
  });

  test("control: a plain v1 managed roster is not refused by the gate", async () => {
    writeJson({ server: { managed: {} }, projects: [] });
    const { seam, calls } = execSpy();
    const result = await stopService(rosterPath, serviceDeps(seam, []));
    expect(result.ok).toBe(true);
    expect(calls.length).toBeGreaterThan(0);
  });
});

// --- CLI in-process --------------------------------------------------------

function cliArgs(subcommand: string | undefined, command = "service") {
  return {
    command,
    subcommand,
    json: true,
    foreground: true,
    config: rosterPath,
    help: false,
    unknownFlags: [],
    configMissingValue: false,
  };
}

describe("U3 lifecycle gate: cli.ts in-process", () => {
  for (const variant of MUTATING_VARIANTS()) {
    test(`runServe (foreground) refuses before ensure/supervise/stop: ${variant.name}`, async () => {
      variant.write();
      seedState();
      const before = snapshot(dir);
      const called: string[] = [];
      const err = captureStderr();
      let code: number;
      try {
        code = await runServe(cliArgs(undefined, "serve"), {
          ensureServer: async () => {
            called.push("ensure");
            throw new Error("must not be called");
          },
          stopServer: async () => {
            called.push("stop");
            return { stopped: false };
          },
          superviseServer: async () => {
            called.push("supervise");
            return { reason: "signal" };
          },
        });
      } finally {
        err.restore();
      }
      expect(code).toBe(1);
      expect(called).toEqual([]);
      expect(err.get()).toContain(rosterPath);
      expect(err.get()).not.toContain(REGISTRATION);
      expect(snapshot(dir)).toEqual(before);
    });

    for (const verb of ["install", "uninstall", "stop", "start", "status"]) {
      const expectRefusal = verb !== "status" || variant.statusRefused;
      test(`runService ${verb} ${expectRefusal ? "refuses before calling the verb" : "still reaches the read-only verb"}: ${variant.name}`, async () => {
        variant.write();
        const called: string[] = [];
        const ok = async () => {
          called.push(verb);
          return {
            ok: true as const,
            label: "l",
            plistPath: "/x",
            removed: { job: false, plist: false },
            wasLoaded: false,
            installed: false,
            loaded: false,
            running: false,
          };
        };
        const err = captureStderr();
        const outWrite = process.stdout.write.bind(process.stdout);
        // biome-ignore lint/suspicious/noExplicitAny: stdout stub
        (process.stdout.write as any) = () => true;
        let code: number;
        try {
          code = await runService(cliArgs(verb), {
            installService: ok,
            uninstallService: ok,
            serviceStatus: ok,
            stopService: ok,
            startService: ok,
          });
        } finally {
          err.restore();
          process.stdout.write = outWrite;
        }
        if (expectRefusal) {
          expect(code).toBe(1);
          expect(called).toEqual([]);
          expect(err.get()).toContain(rosterPath);
          expect(err.get()).not.toContain(REGISTRATION);
        } else {
          expect(code).toBe(0);
          expect(called).toEqual([verb]);
        }
      });
    }
  }

  test("control: runService uninstall for a missing roster still calls the verb", async () => {
    let called = false;
    const outWrite = process.stdout.write.bind(process.stdout);
    // biome-ignore lint/suspicious/noExplicitAny: stdout stub
    (process.stdout.write as any) = () => true;
    try {
      const code = await runService(cliArgs("uninstall"), {
        uninstallService: async () => {
          called = true;
          return {
            ok: true,
            label: "l",
            removed: { job: false, plist: false },
          };
        },
      });
      expect(code).toBe(0);
    } finally {
      process.stdout.write = outWrite;
    }
    expect(called).toBe(true);
  });
});

// --- CLI subprocess (serve/status/stop are not exported) -------------------

function runCli(args: string[]) {
  const proc = Bun.spawnSync(["bun", "run", CLI_PATH, ...args], {
    cwd: REPO_ROOT,
    env: {
      ...process.env,
      SPACE_BUS_CONFIG: rosterPath,
      XDG_STATE_HOME: join(dir, "state"),
    },
    stdout: "pipe",
    stderr: "pipe",
    timeout: 20_000,
  });
  return {
    stdout: proc.stdout.toString(),
    stderr: proc.stderr.toString(),
    exitCode: proc.exitCode ?? 1,
  };
}

describe("U3 lifecycle gate: CLI process (serve / stop / status)", () => {
  for (const variant of MUTATING_VARIANTS()) {
    for (const command of ["serve", "stop", "status"]) {
      const expectRefusal = command !== "status" || variant.statusRefused;
      test(`space-bus ${command} ${expectRefusal ? "refuses with no effect" : "stays non-mutating"}: ${variant.name}`, () => {
        variant.write();
        seedState();
        const before = snapshot(dir);
        const res = runCli([command, "--json"]);
        if (expectRefusal) {
          expect(res.exitCode).toBe(1);
          expect(res.stdout).toBe("");
          expect(res.stderr).toContain(rosterPath);
          expect(res.stderr).not.toContain(REGISTRATION);
          expect(res.stderr).not.toContain("seeded-password");
        } else {
          expect(res.exitCode).toBe(0);
        }
        expect(snapshot(dir)).toEqual(before);
        expect(existsSync(markerPath)).toBe(false);
        expect(isAlive(sleeper.pid as number)).toBe(true);
      });
    }
  }

  test("sanity: the state dir used by the fixtures is the one under the temp dir", () => {
    writeJson({ server: { managed: {} }, projects: [] });
    expect(stateDirFor(rosterPath).startsWith(join(dir, "state"))).toBe(true);
  });
});

// --- Unresolvable roster paths (loop) ---------------------------------------
//
// A loop, ENOTDIR or over-long path cannot be read, so its generation cannot be
// proven: refused for mutation, and never a license to reap. Service verbs keep
// their explicit path-resolution diagnostic instead of a generic refusal.

describe("U3 lifecycle gate: unresolvable roster path (symlink loop)", () => {
  const loopRoster = (): string => {
    const a = join(dir, "loop.json");
    symlinkSync(join(dir, "loop-b.json"), a);
    symlinkSync(a, join(dir, "loop-b.json"));
    return a;
  };
  const parentLoopRoster = (): string => {
    symlinkSync(join(dir, "loopb"), join(dir, "loopa"));
    symlinkSync(join(dir, "loopa"), join(dir, "loopb"));
    return join(dir, "loopa", "spacebus.json");
  };

  for (const [name, make] of [
    ["roster is a symlink loop", loopRoster],
    ["parent directory is a symlink loop", parentLoopRoster],
  ] as const) {
    test(`direct mutation refuses with an explicit error and no effect: ${name}`, async () => {
      rosterPath = make();
      seedState();
      const before = snapshot(dir);
      const handle: ServerHandle = {
        baseUrl: "http://127.0.0.1:4999",
        credentials: { username: "opencode", password: "seeded-password" },
        pid: sleeper.pid as number,
        port: 4999,
      };
      const seamCalls: string[] = [];
      const outcomes = [
        await refusalOf(() =>
          ensureServer(rosterPath, { readinessBudgetMs: 50 }),
        ),
        await refusalOf(() => stopServer(rosterPath)),
        await refusalOf(() => attachServer(rosterPath)),
        await refusalOf(() =>
          superviseServer(rosterPath, handle, {
            sleep: async () => {},
            status: () => {
              seamCalls.push("status");
              return { running: false };
            },
            probe: async () => {
              seamCalls.push("probe");
              return "retry";
            },
            stop: async () => {
              seamCalls.push("stop");
              return { stopped: false };
            },
          }),
        ),
      ];
      for (const out of outcomes) {
        expect(out.refused).toBe(true);
        expect(out.message).toContain(rosterPath);
        expect(out.message).toContain("ELOOP");
      }
      expect(seamCalls).toEqual([]);
      expect(snapshot(dir)).toEqual(before);
      expect(existsSync(markerPath)).toBe(false);
      expect(isAlive(sleeper.pid as number)).toBe(true);
    });

    test(`serverStatus reports but never reaps a stale record: ${name}`, () => {
      rosterPath = make();
      seedStaleDiscovery();
      const before = snapshot(dir);
      expect(serverStatus(rosterPath)).toEqual({ running: false });
      expect(snapshot(dir)).toEqual(before);
      expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
    });

    test(`service verbs keep the explicit resolution diagnostic with no effect: ${name}`, async () => {
      rosterPath = make();
      seedState();
      const before = snapshot(dir);
      for (const verb of [
        installService,
        uninstallService,
        stopService,
        startService,
        serviceStatus,
      ]) {
        const { seam, calls } = execSpy();
        const statusCalls: string[] = [];
        const result = await verb(rosterPath, serviceDeps(seam, statusCalls));
        expect(result.ok).toBe(false);
        if (result.ok) continue;
        expect(result.error).toContain("cannot resolve roster path");
        expect(result.error).toContain("loops");
        expect(calls).toEqual([]);
        expect(statusCalls).toEqual([]);
      }
      expect(readdirSync(launchAgentsDir)).toEqual([]);
      expect(snapshot(dir)).toEqual(before);
      expect(isAlive(sleeper.pid as number)).toBe(true);
    });

    test(`CLI process refuses serve/stop and does not reap on status: ${name}`, () => {
      rosterPath = make();
      seedStaleDiscovery();
      const before = snapshot(dir);
      for (const command of ["serve", "stop"]) {
        const res = runCli([command, "--json"]);
        expect(res.exitCode).toBe(1);
        expect(res.stdout).toBe("");
        expect(res.stderr).toContain("ELOOP");
      }
      expect(runCli(["status", "--json"]).exitCode).toBe(0);
      expect(snapshot(dir)).toEqual(before);
    });
  }
});

// --- Supervision across a cutover --------------------------------------------
//
// superviseServer gates once at entry; its default per-tick seams
// (`serverStatus`, `stopServer`) re-gate on every call. What matters is that a
// roster repointed to v2 mid-supervision can never be acted on.

describe("U3 lifecycle gate: supervision after a roster is repointed to v2", () => {
  const repoint = (): void =>
    writeJson({
      server: { shared: { registrationPath: REGISTRATION } },
      projects: [],
    });

  const handleFor = (): ServerHandle => ({
    baseUrl: "http://127.0.0.1:4999",
    credentials: { username: "opencode", password: "seeded-password" },
    pid: sleeper.pid as number,
    port: 4999,
  });

  test("default status seam: the next tick throws before any probe, stop or reap", async () => {
    writeJson({ server: { managed: {} }, projects: [] });
    seedState();
    const probes: string[] = [];
    let sleeps = 0;
    const result = await superviseServer(rosterPath, handleFor(), {
      threshold: 1,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) repoint();
      },
      probe: async () => {
        probes.push("probe");
        return "ready";
      },
    }).then(
      () => "resolved",
      (err: Error) => err.message,
    );
    expect(result).toContain("v2 shared service");
    expect(result).not.toContain(REGISTRATION);
    // Exactly the one pre-cutover probe; nothing after the repoint.
    expect(probes).toEqual(["probe"]);
    expect(isAlive(sleeper.pid as number)).toBe(true);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });

  test("injected status seam: the default stop re-gates, so a hung verdict cannot kill the old daemon", async () => {
    writeJson({ server: { managed: {} }, projects: [] });
    seedState();
    const outcome = await superviseServer(rosterPath, handleFor(), {
      sleep: async () => {},
      threshold: 1,
      status: () => ({ running: true, pid: sleeper.pid as number }),
      probe: async () => {
        repoint(); // cutover lands between the liveness check and the stop
        return "retry";
      },
    });
    // stopServer refused (swallowed into the `hung` outcome): no signal, no
    // discovery removal.
    expect(outcome).toEqual({ reason: "hung" });
    expect(isAlive(sleeper.pid as number)).toBe(true);
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });

  test("injected status AND injected stop are the only way to act after the entry gate (seam, not product path)", async () => {
    writeJson({ server: { managed: {} }, projects: [] });
    seedState();
    const stops: string[] = [];
    let sleeps = 0;
    const outcome = await superviseServer(rosterPath, handleFor(), {
      threshold: 1,
      sleep: async () => {
        sleeps += 1;
        if (sleeps === 1) repoint();
      },
      status: () => ({ running: true, pid: sleeper.pid as number }),
      probe: async () => "retry",
      stop: async () => {
        stops.push("stop");
        return { stopped: false };
      },
    }).catch(() => undefined);
    // Documents the bound: a caller that injects BOTH seams bypasses the
    // per-tick re-gate. The real defaults never do.
    expect(outcome).toEqual({ reason: "hung" });
    expect(stops).toEqual(["stop"]);
    expect(isAlive(sleeper.pid as number)).toBe(true);
  });
});

// --- Supervisor died-path reap -----------------------------------------------
//
// `serverStatus` is read-only, so it still answers `running:false` for a roster
// whose generation cannot be verified. The supervisor's died-path then reaps a
// surviving process group. That is a signal, i.e. a mutation: eligibility must
// be re-checked immediately before it, not inferred from the earlier read.
//
// Fixture: `sh -c "sleep 120 & exit 0"` detached. The sh leader exits, the
// `sleep` member survives in the leader's process group — exactly the "wrapper
// died, child orphaned" shape `reapSurvivingGroup` targets. The group belongs to
// this test; nothing else is ever signalled.

describe("U3 lifecycle gate: supervisor died-path reap re-checks mutation eligibility", () => {
  let leaderPid: number;

  const groupAlive = (): boolean => {
    try {
      process.kill(-leaderPid, 0);
      return true;
    } catch {
      return false;
    }
  };

  beforeEach(async () => {
    const leader = spawn("sh", ["-c", "sleep 120 & exit 0"], {
      detached: true,
      stdio: "ignore",
    });
    leader.unref();
    leaderPid = leader.pid as number;
    await new Promise<void>((resolve) => leader.once("exit", () => resolve()));
    // Precondition the reap path needs: leader gone, its group still populated.
    expect(isAlive(leaderPid)).toBe(false);
    expect(groupAlive()).toBe(true);
  });

  afterEach(() => {
    try {
      process.kill(-leaderPid, "SIGKILL"); // fixture-owned group only
    } catch {
      // already gone
    }
  });

  /** Supervises with a status that is running on tick 1 and `running:false`
   * afterwards (what the read-only serverStatus reports for an unverifiable
   * roster); `breakRoster` runs during the first inter-tick sleep. */
  async function superviseDying(breakRoster: () => void) {
    writeJson({ server: { managed: {} }, projects: [] });
    let statusCalls = 0;
    const outcome = await superviseServer(
      rosterPath,
      {
        baseUrl: "http://127.0.0.1:4999",
        credentials: { username: "opencode", password: "seeded-password" },
        pid: leaderPid,
        port: 4999,
      },
      {
        sleep: async () => breakRoster(),
        status: () => {
          statusCalls += 1;
          return statusCalls === 1
            ? { running: true, pid: leaderPid }
            : { running: false };
        },
        probe: async () => "ready",
      },
    );
    return { outcome, statusCalls };
  }

  test("control: a legitimate v1 roster still reaps the orphaned group", async () => {
    const { outcome, statusCalls } = await superviseDying(() => {});
    expect(outcome).toEqual({ reason: "died" });
    expect(statusCalls).toBe(2);
    expect(groupAlive()).toBe(false);
  });

  test.each([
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
    [
      "roster is repointed to v2 shared",
      () =>
        writeJson({
          server: { shared: { registrationPath: REGISTRATION } },
          projects: [],
        }),
    ],
    [
      "roster gains an ambiguous designation",
      () => writeJson({ server: { managed: {}, shared: null }, projects: [] }),
    ],
  ])(
    "%s after supervision starts: died is reported but the group is NOT signalled",
    async (_name, breakRoster) => {
      const { outcome } = await superviseDying(breakRoster);
      expect(outcome).toEqual({ reason: "died" });
      expect(groupAlive()).toBe(true);
    },
  );

  test("a roster that disappears (ENOENT, deleted v1) still allows the reap", async () => {
    const { outcome } = await superviseDying(() => rmSync(rosterPath));
    expect(outcome).toEqual({ reason: "died" });
    expect(groupAlive()).toBe(false);
  });
});
