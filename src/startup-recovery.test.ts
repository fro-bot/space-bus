import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import { existsSync, mkdtempSync, realpathSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  type Presence,
  provisionalFilePath,
  readProvisional,
  writeProvisional,
} from "./discovery";
import {
  reapOrphanedProvisional,
  setRecoveryEnvForTests,
  terminateOwnChild,
} from "./startup-recovery";

// Injected observations only. Every pid below is a fabricated number and every
// signal goes to a recording `kill`; nothing here can reach a real process.

const PID = 424_242;
const IDENTITY = "Mon Jan  1 00:00:00 2026 fake-daemon";

type Signal = { target: number; signal: string };

interface World {
  /** Leader state: whether the pid probes present, and its identity. */
  leaderPresent: Presence;
  leaderIdentity: string | null;
  group: Presence;
  /** Handle state for own-child tests. */
  exited: boolean;
  signals: Signal[];
  /** Called after each recorded signal; mutate the world to simulate effects. */
  onSignal?: (s: Signal) => void;
  killError?: (s: Signal) => NodeJS.ErrnoException | undefined;
}

let world: World;

function errno(code: string): NodeJS.ErrnoException {
  return Object.assign(new Error(code), { code });
}

function install(): void {
  setRecoveryEnvForTests({
    probePid: () => world.leaderPresent,
    probeGroup: () => world.group,
    identityOf: () => world.leaderIdentity,
    kill: (target, signal) => {
      const s = { target, signal };
      world.signals.push(s);
      const failure = world.killError?.(s);
      if (failure) throw failure;
      world.onSignal?.(s);
    },
    sleep: () => new Promise((resolve) => setTimeout(resolve, 1)),
    graceMs: 30,
    pollMs: 1,
  });
}

const child = () => ({
  get exitCode() {
    return world.exited ? 0 : null;
  },
  signalCode: null as NodeJS.Signals | null,
});

/** The leader dies and the group empties (a clean death). */
function dies(): void {
  world.exited = true;
  world.leaderPresent = "absent";
  world.group = "absent";
}

beforeEach(() => {
  world = {
    leaderPresent: "present",
    leaderIdentity: IDENTITY,
    group: "present",
    exited: false,
    signals: [],
  };
  install();
});

afterEach(() => {
  setRecoveryEnvForTests(undefined);
});

describe("terminateOwnChild", () => {
  test("verified leader: one group SIGTERM, death confirmed by ESRCH", async () => {
    world.onSignal = dies;
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(true);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("escalates to SIGKILL only while the leader is still verified", async () => {
    world.onSignal = (s) => {
      if (s.signal === "SIGKILL") dies();
    };
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(true);
    expect(world.signals).toEqual([
      { target: -PID, signal: "SIGTERM" },
      { target: -PID, signal: "SIGKILL" },
    ]);
  });

  test("leader exits on SIGTERM but its group lingers: NO escalation into the post-exit group, unconfirmed", async () => {
    world.onSignal = () => {
      world.exited = true;
      world.leaderPresent = "absent";
      // group stays "present"
    };
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(false);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("leader already exited and group present: nothing is signalled", async () => {
    world.exited = true;
    world.leaderPresent = "absent";
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(false);
    expect(world.signals).toEqual([]);
  });

  test("leader already exited and group ESRCH: confirmed with no signal", async () => {
    world.exited = true;
    world.leaderPresent = "absent";
    world.group = "absent";
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(true);
    expect(world.signals).toEqual([]);
  });

  test.each([
    ["unknown", "unknown"],
    ["EPERM-style present but identity unreadable", null],
    ["a different identity (recycled)", "someone else's process"],
  ] as const)(
    "unverifiable leader (%s): never signalled",
    async (_name, id) => {
      if (id === "unknown") world.leaderPresent = "unknown";
      else world.leaderIdentity = id;
      expect(
        await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
      ).toBe(false);
      expect(world.signals).toEqual([]);
    },
  );

  test("a group probe that is anything but ESRCH never confirms", async () => {
    world.exited = true;
    world.leaderPresent = "absent";
    world.group = "unknown";
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(false);
  });

  test("EPERM on the signal is unconfirmed and does not escalate", async () => {
    world.killError = () => errno("EPERM");
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(false);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("group ESRCH on a still-verified leader: NO bare-pid signal; unconfirmed unless absence is re-observed", async () => {
    world.killError = (s) => (s.target < 0 ? errno("ESRCH") : undefined);
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(false);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("group ESRCH followed by observed leader exit and ESRCH group: confirmed, still no bare-pid signal", async () => {
    world.killError = (s) => {
      if (s.target < 0) {
        dies(); // the group really was gone; the next observation shows it
        return errno("ESRCH");
      }
      return undefined;
    };
    expect(
      await terminateOwnChild(child(), { pid: PID, identity: IDENTITY }),
    ).toBe(true);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test.each([
    ["null", null],
    ["empty", ""],
  ] as const)(
    "a %s recorded identity is unverifiable: never signalled, unconfirmed",
    async (_n, identity) => {
      world.leaderIdentity = null;
      expect(await terminateOwnChild(child(), { pid: PID, identity })).toBe(
        false,
      );
      expect(world.signals).toEqual([]);
    },
  );

  test("a null recorded identity may still be cleaned up when exit and an ESRCH group are already observed", async () => {
    world.exited = true;
    world.leaderPresent = "absent";
    world.group = "absent";
    expect(await terminateOwnChild(child(), { pid: PID, identity: null })).toBe(
      true,
    );
    expect(world.signals).toEqual([]);
  });

  test("pid <= 1 is never signalled", async () => {
    expect(
      await terminateOwnChild(child(), { pid: 1, identity: IDENTITY }),
    ).toBe(false);
    expect(world.signals).toEqual([]);
  });
});

describe("reapOrphanedProvisional", () => {
  let dir: string;
  let rosterPath: string;
  let originalXdg: string | undefined;

  beforeEach(() => {
    dir = realpathSync(mkdtempSync(join(tmpdir(), "space-bus-recovery-")));
    rosterPath = join(dir, "spacebus.json");
    originalXdg = process.env["XDG_STATE_HOME"];
    process.env["XDG_STATE_HOME"] = join(dir, "state");
  });

  afterEach(() => {
    if (originalXdg === undefined) delete process.env["XDG_STATE_HOME"];
    else process.env["XDG_STATE_HOME"] = originalXdg;
    rmSync(dir, { recursive: true, force: true });
  });

  function record(identity = IDENTITY): void {
    writeProvisional(rosterPath, {
      pid: PID,
      identity,
      password: "orphan-secret",
      since: Date.now() - 60_000,
    });
  }

  const kept = () => readProvisional(rosterPath)?.password === "orphan-secret";

  test("no record: resolves, nothing touched", async () => {
    await reapOrphanedProvisional(rosterPath);
    expect(world.signals).toEqual([]);
  });

  test("genuinely gone (ESRCH leader, ESRCH group): record dropped, no signal", async () => {
    record();
    world.leaderPresent = "absent";
    world.group = "absent";
    await reapOrphanedProvisional(rosterPath);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(world.signals).toEqual([]);
  });

  test("recycled pid (different identity) with no group: dropped, no signal", async () => {
    record();
    world.leaderIdentity = "an unrelated process";
    world.group = "absent";
    await reapOrphanedProvisional(rosterPath);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(world.signals).toEqual([]);
  });

  test.each([
    ["present", "present"],
    ["unknown", "unknown"],
  ] as const)(
    "leader gone but group %s: fail closed, record kept, nothing signalled",
    async (_n, group) => {
      record();
      world.leaderPresent = "absent";
      world.group = group;
      const err = await reapOrphanedProvisional(rosterPath).then(
        () => undefined,
        (e: Error) => e,
      );
      expect(err?.message).toContain(rosterPath);
      expect(err?.message).toContain(String(PID));
      expect(err?.message).toContain(provisionalFilePath(rosterPath));
      expect(err?.message).not.toContain("orphan-secret");
      // Guidance must not tell the operator to stop an unverified pid.
      expect(err?.message).not.toMatch(/stop pid/i);
      expect(err?.message).toContain("independently identify");
      expect(err?.message).toContain("if you are unsure");
      expect(kept()).toBe(true);
      expect(world.signals).toEqual([]);
    },
  );

  test("no recorded identity and a live pid: no signal, record kept (no bare-pid kill)", async () => {
    record("");
    const err = await reapOrphanedProvisional(rosterPath).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("cannot be verified");
    expect(kept()).toBe(true);
    expect(world.signals).toEqual([]);
  });

  test("pid probe uncertain: fail closed", async () => {
    record();
    world.leaderPresent = "unknown";
    await expect(reapOrphanedProvisional(rosterPath)).rejects.toThrow(
      /cannot be verified/,
    );
    expect(kept()).toBe(true);
    expect(world.signals).toEqual([]);
  });

  test("verified orphan: group SIGTERM, then the record is dropped once ESRCH confirms", async () => {
    record();
    world.onSignal = dies;
    await reapOrphanedProvisional(rosterPath);
    expect(existsSync(provisionalFilePath(rosterPath))).toBe(false);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("verified orphan that survives SIGTERM and SIGKILL: error, record RETAINED", async () => {
    record();
    const err = await reapOrphanedProvisional(rosterPath).then(
      () => undefined,
      (e: Error) => e,
    );
    expect(err?.message).toContain("signalled but not confirmed gone");
    expect(kept()).toBe(true);
    expect(world.signals).toEqual([
      { target: -PID, signal: "SIGTERM" },
      { target: -PID, signal: "SIGKILL" },
    ]);
  });

  test("orphan leader exits but its group lingers: no SIGKILL into the post-exit group, record RETAINED", async () => {
    record();
    world.onSignal = () => {
      world.leaderPresent = "absent";
    };
    await expect(reapOrphanedProvisional(rosterPath)).rejects.toThrow(
      /not confirmed gone/,
    );
    expect(kept()).toBe(true);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });

  test("EPERM on the orphan: error, record RETAINED, no escalation", async () => {
    record();
    world.killError = () => errno("EPERM");
    await expect(reapOrphanedProvisional(rosterPath)).rejects.toThrow(
      /not confirmed gone/,
    );
    expect(kept()).toBe(true);
    expect(world.signals).toEqual([{ target: -PID, signal: "SIGTERM" }]);
  });
});
