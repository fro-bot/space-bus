/**
 * INTERNAL — not part of any package export (the `./managed-server` subpath
 * re-exports `server.ts` alone). Node-only lane, imported by `server.ts` and its
 * tests.
 *
 * Termination and recovery for a daemon that `ensureServer` spawned but never
 * published. Two entry points share one rule: NEVER send a numeric signal
 * unless the leader's recorded identity is positively matched at that instant,
 * never signal a bare pid (these children are detached group leaders, so only
 * the group is ever signalled), and never claim a child is gone on anything
 * weaker than ESRCH.
 *
 *  - `terminateOwnChild`: the startup that spawned the child aborts it.
 *  - `reapOrphanedProvisional`: a later `ensure` finds a provisional record a
 *    dead startup left behind. It clears the record only when the child is
 *    provably gone; anything uncertain throws with operator guidance and leaves
 *    the record (and the process) alone, so no duplicate is spawned over it.
 *
 * All process observation and signalling goes through `RecoveryEnv` so tests can
 * inject observations and a recording `kill` and never touch a real target.
 */
import type { ChildProcess } from "node:child_process";

import {
  captureIdentity,
  ownerState,
  type Presence,
  probeGroup,
  probePid,
  provisionalFilePath,
  readDiscovery,
  readProvisional,
  removeProvisional,
  startupInProgress,
  verifyIdentity,
} from "./discovery";

export interface RecoveryEnv {
  probePid: (pid: number) => Presence;
  probeGroup: (pid: number) => Presence;
  identityOf: (pid: number) => string | null;
  kill: (target: number, signal: NodeJS.Signals) => void;
  sleep: (ms: number) => Promise<void>;
  /** Bound on each of the SIGTERM and SIGKILL settle windows. */
  graceMs: number;
  pollMs: number;
}

const realEnv: RecoveryEnv = {
  probePid,
  probeGroup,
  identityOf: captureIdentity,
  kill: (target, signal) => {
    process.kill(target, signal);
  },
  sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
  graceMs: 2_000,
  pollMs: 50,
};

let envOverride: Partial<RecoveryEnv> | undefined;

/** Test seam: replace any observation/signal primitive (`undefined` resets). */
export function setRecoveryEnvForTests(
  override: Partial<RecoveryEnv> | undefined,
): void {
  envOverride = override;
}

function env(): RecoveryEnv {
  return { ...realEnv, ...envOverride };
}

/** Verdict on the recorded leader process, evaluated freshly each time. */
type Leader =
  /** Positively ours right now: safe to signal. */
  | "verified"
  /** Positively no longer the recorded leader (exited, or pid recycled). */
  | "gone"
  /** Cannot tell: never signal, never claim gone. */
  | "unverifiable";

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

/** Outcome of a group signal attempt. */
type SignalResult =
  /** Delivered to the process group. */
  | "sent"
  /** ESRCH: the group is already gone. Nothing else is signalled; absence must
   * be re-observed by `settle` before it counts. */
  | "group-gone"
  /** EPERM or any other failure: unsignalled or uncertain. */
  | "failed";

/**
 * Signals the leader's process GROUP — never the bare pid, even if the group
 * form reports ESRCH (the children are detached group leaders; if the group is
 * gone the caller re-observes absence or retains its evidence). Callers invoke
 * this synchronously right after a `verified` verdict. Never throws.
 */
function signalGroup(
  e: RecoveryEnv,
  pid: number,
  signal: NodeJS.Signals,
): SignalResult {
  if (pid <= 1) return "failed";
  try {
    e.kill(-pid, signal);
    return "sent";
  } catch (err) {
    return errnoCode(err) === "ESRCH" ? "group-gone" : "failed";
  }
}

/** Polls until the leader is gone AND its group is absent (ESRCH), or the
 * grace window ends. Bounded. */
async function settle(
  e: RecoveryEnv,
  pid: number,
  leader: () => Leader,
): Promise<boolean> {
  const deadline = Date.now() + e.graceMs;
  for (;;) {
    if (leader() === "gone" && e.probeGroup(pid) === "absent") return true;
    if (Date.now() >= deadline) return false;
    await e.sleep(e.pollMs);
  }
}

/**
 * SIGTERM then SIGKILL, each preceded by a fresh `verified` verdict and each
 * followed by a bounded settle. Once the leader is gone nothing further is
 * signalled: a surviving group is reported as unconfirmed, never signalled.
 * Returns true only when the leader is gone and the group probe says ESRCH.
 */
async function terminateGroup(
  e: RecoveryEnv,
  pid: number,
  leader: () => Leader,
): Promise<boolean> {
  for (const signal of ["SIGTERM", "SIGKILL"] as const) {
    const state = leader();
    if (state === "gone") return e.probeGroup(pid) === "absent";
    if (state === "unverifiable") return false;
    const sent = signalGroup(e, pid, signal);
    if (sent === "failed") return false;
    // After "group-gone" there is nothing left to signal: only re-observation
    // (leader gone AND group ESRCH) may confirm, otherwise evidence is kept.
    if (await settle(e, pid, leader)) return true;
    if (sent === "group-gone") return false;
  }
  return false;
}

/**
 * Terminates the child THIS startup spawned and reports whether its death is
 * confirmed. The leader counts as ours only when a RECORDED identity is
 * non-empty, the pid probes present, and a fresh read of its identity equals the
 * record. `ChildProcess` exit fields are updated asynchronously by the event
 * loop, so they are a hint for "already gone", never proof of ownership: with a
 * null or empty identity nothing is ever signalled, and the result is
 * unconfirmed unless exit and an ESRCH group have already been observed.
 * Bounded: at most two grace windows (plus one for a just-exited leader).
 */
export async function terminateOwnChild(
  child: Pick<ChildProcess, "exitCode" | "signalCode">,
  own: { pid: number; identity: string | null },
): Promise<boolean> {
  const e = env();
  const hasIdentity = own.identity !== null && own.identity !== "";
  const leader = (): Leader => {
    if (child.exitCode !== null || child.signalCode !== null) return "gone";
    if (!hasIdentity || e.probePid(own.pid) !== "present") {
      return "unverifiable";
    }
    return e.identityOf(own.pid) === own.identity ? "verified" : "unverifiable";
  };
  // A just-exited, not-yet-reaped leader can briefly look unverifiable (its
  // identity no longer reads back); give the event loop one bounded chance to
  // deliver its exit before giving up. Pointless without a recorded identity.
  if (hasIdentity && leader() === "unverifiable") {
    const deadline = Date.now() + e.graceMs;
    while (leader() === "unverifiable" && Date.now() < deadline) {
      await e.sleep(e.pollMs);
    }
  }
  return terminateGroup(e, own.pid, leader);
}

function blocked(
  rosterPath: string,
  pid: number,
  why: string,
  signalled: boolean,
): Error {
  return new Error(
    `space-bus: cannot start the managed server for roster ${rosterPath}: a recovery record from an earlier start-up names pid ${pid}, and ${why}. ${signalled ? "It was signalled but not confirmed gone. " : "Nothing was signalled. "}The record ${provisionalFilePath(rosterPath)} was kept and no replacement was spawned. Do not act on pid ${pid} until you know what it is: stop it only if you can independently identify it as this roster's managed daemon, and if you are unsure leave both the process and the record file in place and investigate. Once the daemon is confirmed gone (or pid ${pid} is confirmed unrelated), delete that record file and retry.`,
  );
}

/**
 * Handles a provisional record left by a start-up that died before publishing.
 * Resolves only when the record may be dropped (no record, owned by a live
 * published daemon, or the child is provably gone). Throws — keeping the record
 * and spawning nothing — whenever the child cannot be verified or confirmed
 * gone.
 */
export async function reapOrphanedProvisional(
  rosterPath: string,
): Promise<void> {
  const provisional = readProvisional(rosterPath);
  if (!provisional) return;
  const { pid, identity } = provisional;

  // Legitimately owned by a live published daemon: just drop the stale record.
  const discovery = readDiscovery(rosterPath);
  if (
    discovery &&
    discovery.pid === pid &&
    verifyIdentity(discovery.pid, discovery.identity)
  ) {
    removeProvisional(rosterPath);
    return;
  }

  const e = env();
  const leader = (): Leader => {
    const presence = e.probePid(pid);
    if (presence === "absent") return "gone";
    if (presence === "unknown" || identity === "") return "unverifiable";
    const current = e.identityOf(pid);
    if (current === null) return "unverifiable";
    return current === identity ? "verified" : "gone";
  };

  const state = leader();
  if (state === "unverifiable") {
    throw blocked(
      rosterPath,
      pid,
      "that process's identity cannot be verified (none was recorded, or it cannot be read now)",
      false,
    );
  }
  if (state === "gone") {
    if (e.probeGroup(pid) === "absent") {
      removeProvisional(rosterPath);
      return;
    }
    throw blocked(
      rosterPath,
      pid,
      "its leader is gone but its process group is still present or cannot be probed",
      false,
    );
  }
  if (await terminateGroup(e, pid, leader)) {
    removeProvisional(rosterPath);
    return;
  }
  throw blocked(
    rosterPath,
    pid,
    "it did not exit within the bounded wait, or could not be signalled",
    true,
  );
}

/** `startupInProgress` judged with this module's (injectable) observations. */
export function inspectStartup(
  rosterPath: string,
): ReturnType<typeof startupInProgress> {
  return startupInProgress(rosterPath, env());
}

/** Whether an existing record's owner is positively stale (`dead`), live, or
 * unverifiable — using this module's (injectable) observations. */
export function ownershipOf(
  pid: number,
  recordedIdentity: string,
): "live" | "dead" | "unknown" {
  return ownerState(pid, recordedIdentity, env());
}
