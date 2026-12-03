/**
 * INTERNAL — not part of any package export. Imported only by `server.ts` and
 * its tests; the `./managed-server` subpath re-exports `server.ts` alone, so
 * nothing here reaches consumers' types or option bags.
 *
 * A deterministic seam for the startup/cutover tests: instead of racing a
 * roster rewrite against a spawning daemon, a test registers a hook for ONE
 * roster path and `ensureServer` awaits it at fixed points. With nothing
 * registered (always, in production) every call is a no-op.
 */

export type StartupPhase =
  /** Spawn lock held; nothing inspected, reaped or spawned yet. */
  | "lock-held"
  /** Orphan recovery finished (awaited); nothing spawned yet. */
  | "after-recovery"
  /** Child spawned and recorded provisionally; readiness not yet awaited. */
  | "provisional-written"
  /** Child ready; discovery not yet published, provisional still recorded. */
  | "before-publish";

export type StartupHook = (phase: StartupPhase) => void | Promise<void>;

const hooks = new Map<string, StartupHook>();

/** Registers (or, with `undefined`, clears) the hook for one roster path. */
export function setStartupHook(
  rosterPath: string,
  hook: StartupHook | undefined,
): void {
  if (hook === undefined) hooks.delete(rosterPath);
  else hooks.set(rosterPath, hook);
}

export type StopPhase =
  /** `stopServer` saw no discovery and a negative startup-marker check; it has
   * not yet re-read discovery. */
  | "after-marker-check"
  /** The server `stopServer` targeted is stopped (or was stale); its discovery
   * record has not yet been cleaned up. */
  | "before-record-cleanup"
  /** A `stopped:false` result's final startup-marker check came back clear;
   * discovery has not yet been re-read. */
  | "after-final-marker-check";

export type StopHook = (phase: StopPhase) => void | Promise<void>;

const stopHooks = new Map<string, StopHook>();

/** Registers (or clears) the `stopServer` hook for one roster path. */
export function setStopHook(
  rosterPath: string,
  hook: StopHook | undefined,
): void {
  if (hook === undefined) stopHooks.delete(rosterPath);
  else stopHooks.set(rosterPath, hook);
}

export async function runStopHook(
  rosterPath: string,
  phase: StopPhase,
): Promise<void> {
  await stopHooks.get(rosterPath)?.(phase);
}

export function resetStartupSeam(): void {
  hooks.clear();
  stopHooks.clear();
}

export async function runStartupHook(
  rosterPath: string,
  phase: StartupPhase,
): Promise<void> {
  await hooks.get(rosterPath)?.(phase);
}
