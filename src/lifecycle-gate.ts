/**
 * @experimental
 * Experimental — shapes may change in minor releases.
 *
 * Node-only lane (joins `server.ts`/`service.ts`/`cli.ts`). Every lifecycle
 * entry point asks this guard BEFORE it inspects or reaps discovery, takes a
 * lock, spawns, signals, writes a plist or runs launchctl. MUST NOT be imported
 * by core.ts, contract.ts, format.ts, or attach.ts.
 *
 * This controller manages v1 daemons only; a roster naming a v2 shared service
 * (`server.shared`) belongs to an operator-run service it must never start,
 * stop, reap, signal or install. The guard reads exactly one file — the roster —
 * and classifies its RAW `server` value with the pure `contract.ts` helpers. It
 * never reads discovery, state, a registration file or the registry, and never
 * writes.
 *
 * Open (the verb may proceed) only when the roster is provably not v2:
 *  - ENOENT: no roster file (including a dangling alias), so a deleted v1
 *    roster stays uninstallable; or
 *  - it parses and `server` does not mention `shared` (v1, even if v1-invalid).
 * Everything else is refused for mutation: a valid or ambiguous/malformed
 * `shared` designation, invalid JSON, and ANY other read failure (EACCES,
 * EISDIR, ELOOP, ENAMETOOLONG, ENOTDIR…). Failing to read the roster is never
 * permission to mutate what may be a v2 target.
 *
 * `read` mode (status) refuses only the `shared`/`ambiguous` cases. A roster
 * that merely cannot be verified may be reported on, but the caller must not
 * reap (see `gateReadOnly`).
 */
import { readFileSync } from "node:fs";

import { classifyServerBlock, hasSharedDesignation } from "./contract";

export type LifecycleRefusalReason =
  | "shared"
  | "ambiguous"
  | "unreadable"
  | "invalid";

export type LifecycleTarget =
  | { kind: "open"; basis: "missing" | "not-shared" }
  | { kind: "refused"; reason: LifecycleRefusalReason; error: string };

/** `mutate` refuses every refused kind; `read` only a proven/ambiguous v2. */
export type LifecycleMode = "mutate" | "read";

const REFUSING =
  "refusing before any discovery, lock, signal, plist or launchd access";

function describe(
  reason: LifecycleRefusalReason,
  rosterPath: string,
  detail?: string,
): string {
  switch (reason) {
    case "shared":
      return `roster at ${rosterPath} designates a v2 shared service (server.shared); this controller does not manage v2 services — ${REFUSING}`;
    case "ambiguous":
      return `roster at ${rosterPath} has an ambiguous or malformed v2 designation (server.shared is present but is not exactly one valid shared designation) — ${REFUSING}`;
    case "unreadable":
      return `cannot read roster at ${rosterPath}${detail ? ` (${detail})` : ""}, so its server generation cannot be verified — ${REFUSING}`;
    case "invalid":
      return `roster at ${rosterPath} is not valid JSON, so its server generation cannot be verified — ${REFUSING}`;
  }
}

function errnoCode(err: unknown): string | undefined {
  return typeof err === "object" && err !== null && "code" in err
    ? String((err as { code?: unknown }).code)
    : undefined;
}

function refused(
  reason: LifecycleRefusalReason,
  rosterPath: string,
  detail?: string,
): LifecycleTarget {
  return {
    kind: "refused",
    reason,
    error: describe(reason, rosterPath, detail),
  };
}

/** Classifies the roster at `rosterPath` for lifecycle purposes. Never throws. */
export function inspectLifecycleTarget(rosterPath: string): LifecycleTarget {
  let raw: string;
  try {
    raw = readFileSync(rosterPath, "utf8");
  } catch (err) {
    const code = errnoCode(err);
    if (code === "ENOENT") {
      return { kind: "open", basis: "missing" };
    }
    return refused("unreadable", rosterPath, code);
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    return refused("invalid", rosterPath);
  }
  const server =
    typeof json === "object" && json !== null && !Array.isArray(json)
      ? (json as { server?: unknown }).server
      : undefined;
  if (!hasSharedDesignation(server)) {
    return { kind: "open", basis: "not-shared" };
  }
  const classified = classifyServerBlock(server);
  return classified.ok && classified.kind === "shared"
    ? refused("shared", rosterPath)
    : refused("ambiguous", rosterPath);
}

/**
 * The refusal text for `verb` against `rosterPath`, or null when the verb may
 * proceed. Text has no `space-bus:` prefix (callers add their own) and never
 * contains the registration path or any roster value.
 */
export function lifecycleRefusal(
  rosterPath: string,
  verb: string,
  mode: LifecycleMode = "mutate",
): string | null {
  const target = inspectLifecycleTarget(rosterPath);
  if (target.kind === "open") return null;
  if (
    mode === "read" &&
    (target.reason === "unreadable" || target.reason === "invalid")
  ) {
    return null;
  }
  return `cannot ${verb}: ${target.error}`;
}

/** Throwing form for library paths. */
export function assertLifecycleAllowed(
  rosterPath: string,
  verb: string,
  mode: LifecycleMode = "mutate",
): void {
  const refusal = lifecycleRefusal(rosterPath, verb, mode);
  if (refusal !== null) throw new Error(`space-bus: ${refusal}`);
}

/**
 * Read-only gate for status-style callers that report on a roster but must
 * never mutate its state: throws for a proven or ambiguous v2 designation, and
 * otherwise says whether it is safe to REAP (only when the roster is provably
 * not v2 — an unreadable/invalid roster may be reported on, never cleaned up).
 */
export function gateReadOnly(
  rosterPath: string,
  verb: string,
): { mayReap: boolean } {
  const target = inspectLifecycleTarget(rosterPath);
  if (
    target.kind === "refused" &&
    (target.reason === "shared" || target.reason === "ambiguous")
  ) {
    throw new Error(`space-bus: cannot ${verb}: ${target.error}`);
  }
  return { mayReap: target.kind === "open" };
}
