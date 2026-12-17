---

title: Managed local-server lifecycle — first-caller-spawns, everyone-attaches
date: 2026-07-05
category: best-practices
module: space-bus
problem_type: best_practice
component: tooling
severity: high
applies_when:

- a library, plugin, or CLI must spawn and supervise one shared long-lived local server it does not own the lifecycle of
- multiple independent consumers may each race to be the first to need the server
- the server uses an ephemeral port and callers must attach via a discovery handshake without double-spawning
  tags:
- managed-server
- local-daemon
- spawn-lock
- pid-identity
- readiness
- stop-escalation
- orphan-reaping
- credential-hygiene

---

# Managed local-server lifecycle — first-caller-spawns, everyone-attaches

## Context

space-bus manages a local `harness serve` / `opencode serve` process from plugin code. Multiple independent consumers may each need it — OpenCode session tools, the MCP facade, the `space-bus` CLI, an external webview — and none of them owns "start the server." The naive shapes all break:

- **Eager spawn at plugin load** — racey (every session that loads the plugin spawns), wrong lifetime, idle servers.
- **Every caller spawns** — double-starts, port conflicts.
- **Kill by pid** — can SIGTERM an unrelated process after the pid is recycled.

The working shape: **lazy first-caller ensure → 0600 discovery-file handshake → persistent daemon**. The first caller wins a lock and spawns; everyone else attaches to the discovery file; the daemon outlives the caller that started it; staleness heals on the next `ensureServer`. No auto-restart — the next `ensure` is the recovery path.

This is the **writer/lifecycle** side of the discovery file. The **reader** side (a browser-safe attacher) is its companion — see the Related section.

## Guidance

A checklist for a shared local-server supervisor. Each item was a real hole caught across three review rounds (ce:review + two Oracle passes), not a hypothetical.

1. **Spawn race → `O_EXCL` lock.** Concurrent first-callers resolve to exactly one spawn; losers wait for the winner's discovery file. **Age never preempts a live owner** (no steal → no double-spawn). A **dead** owner's lock is reclaimed immediately (identity-checked; an owner whose identity can't be confirmed counts as live). Reclaim runs under a `.reclaim` guard file, re-reads the lock before swapping it in with `rename`, and each lock carries a random token so release only removes the caller's own lock. A **corrupt/empty** lock is reclaimed only after a grace window (protects a live writer mid-write). Losers **fast-fail** when the lock is released without a discovery file appearing — the winner's spawn failed, so don't wait out the full budget.
2. **Verify the recorded leader's identity before signaling.** Capture start-time + `comm` at spawn (`ps -o lstart=,comm=`, locale-pinned `LC_ALL=C`); verify before initiating a normal stop or startup-recovery signal, whether it targets the group or a bare pid. A bare pid is reusable garbage — signaling on pid alone can kill an innocent recycled process. Applies to staleness reaping, `stop`, and orphan reaping. The exception is `reapSurvivingGroup`: group-only, it skips reaping while the recorded pid is alive and never falls back to a bare-pid signal. A narrow TOCTOU remains if the group exits and its pgid is recycled between its check and the signal.
3. **Two-phase readiness.** Parse the resolved ephemeral port from the server's stdout line, then poll an **authenticated** endpoint. Classify: `401/403` → fail immediately (auth regression, never retry), connection-refused/timeout → retry to budget, child-process-died → fast-fail. Per-request `AbortSignal` timeout on the probe; split the overall budget so the log-read phase can't starve the HTTP-probe phase.
4. **Escalated, confirmed stop.** SIGTERM → bounded poll for death → SIGKILL → confirm dead → **then** remove the discovery file. Never report `stopped: true` on a still-alive process; leave discovery intact if it somehow survives SIGKILL. Two other paths also remove discovery without a confirmed death: an identity mismatch (after a best-effort reap of a surviving group; returns `stopped: false`) and an unexpected non-EPERM error from `signalGroup` (treated as already gone). **Signal the process _group_, not the recorded pid** — the harness binary is a wrapper that spawns the real server as a child holding the port; killing only the wrapper leaks the child. See the [wrapper/child stop-leak bug](../integration-issues/managed-stop-leaked-wrapper-child-2026-07-05.md) for the full failure and the `process.kill(-pid, sig)` fix.
5. **Keep credentials out of argv and logs.** Generate a per-spawn password, pass it in the child **env** (never argv, never logged). Redact **both** the raw password **and** its base64 Basic-auth token from any surfaced log tail — the encoded form leaks just as badly.
6. **Write provisional state before the readiness wait.** Record `{pid, identity, password}` immediately after spawn, before waiting for readiness, so a parent death in that window leaves a reapable trace. The next `ensure` identity-verifies and reaps the orphan before respawning.
7. **Prove the detached spawn.** `node:child_process` `spawn(..., { detached: true }).unref()` is not a vibe — verify the child outlives the parent with a spike test before building the rest on it (Bun's process semantics in particular warrant the check).

## Why This Matters

Each safeguard maps to a concrete failure the naive version hits:

| Safeguard                                    | Failure it prevents                                                    |
| -------------------------------------------- | ---------------------------------------------------------------------- |
| `O_EXCL` lock, no steal                      | double-spawn / port conflict                                           |
| dead-owner-only reclaim + corrupt-lock grace | wedged lock (a crashed mid-write spawner freezing every future ensure) |
| pid-identity verification                    | SIGTERM to a recycled, unrelated pid                                   |
| authenticated two-phase readiness            | false "ready" on a stale/wrong password                                |
| SIGTERM→SIGKILL + confirm-dead               | false "stopped" on a live server; deleted discovery + orphaned daemon  |
| env password + dual redaction                | credential (raw or base64) leaked in a surfaced log tail               |
| provisional record + reap                    | orphaned, untracked daemon after a parent death                        |
| detached-spawn spike test                    | parent exit silently killing the "persistent" child                    |

The theme: every failure is silent-until-later. A double-spawn, a wedged lock, a recycled-pid kill, a false-ready, a false-stopped — none of them throw at the moment they happen. The safeguards convert latent corruption into an immediate, correct outcome.

## When to Apply

Any library, plugin, or CLI that spawns and supervises a **shared long-lived local process** whose lifecycle it doesn't own — especially with multiple independent consumers and ephemeral ports, where staleness must self-heal on the next attach/ensure rather than via a supervisor loop.

## Examples

**Lock reclaim guard** — live or unverifiable owner is untouchable; dead owner reclaimed now; corrupt lock only after grace. The new lock is written to a temp file and published with `link`, so it is never seen half-written. Reclaim is serialized by a `.reclaim` guard file and swaps the lock in with one `rename`. An unlink-then-recreate sequence let two contenders both hold the lock ([#354](https://github.com/fro-bot/space-bus/issues/354), fixed in [#358](https://github.com/fro-bot/space-bus/pull/358)):

```ts
// reclaimLock, from src/discovery.ts: runs after linking our token-stamped temp lock to `target` fails
const seen = readLockText(target);
if (seen === null) return tryLink(temp, target); // released since our attempt
const owner = parseLockFile(seen);
if (owner && ownerState(owner.pid, owner.startTime) !== "dead") return false; // live or unknown — never steal

const mutex = reclaimGuardPath(target); // `<lock>.reclaim`; never stolen by age
if (!tryLink(temp, mutex)) return false; // another contender is reclaiming
let published = false;
try {
  if (readLockText(target) !== seen) return false; // lock changed while we checked
  if (!owner && !isOlderThan(target, CORRUPT_LOCK_GRACE_MS)) return false; // corrupt but fresh
  renameSync(mutex, target); // publish the winner and drop the mutex in one step
  published = true;
  return true;
} finally {
  if (!published) unlinkQuietly(mutex);
}
```

`releaseLock` unlinks the lock only if its `token` still matches the handle, so a stale holder cannot release a successor's lock.

**Identity capture / verify** — a best-effort check: a recycled pid must match both start-time and comm to pass. `lstart` has one-second granularity, so a recycled pid running the same command within the same second can still match:

```ts
export function captureIdentity(pid: number): string | null {
  try {
    // `lstart=,comm=` carries empty headers, so ps prints no header row — only the identity line
    const out = execFileSync("ps", ["-p", String(pid), "-o", "lstart=,comm="], {
      env: { ...process.env, LC_ALL: "C" }, // locale-pinned so the string compares stably
      encoding: "utf8",
    });
    const trimmed = out.trim();
    return trimmed.length > 0 ? trimmed : null;
  } catch {
    return null;
  }
}

export function verifyIdentity(pid: number, storedIdentity: string): boolean {
  return isAlive(pid) && captureIdentity(pid) === storedIdentity;
}
```

**Readiness classification** — auth failure is terminal, not retryable:

```ts
// probe, trimmed: ProbeOutcome is "ready" | "auth-failure" | "retry"
const origin = parseManagedOrigin(baseUrl, expectedPort);
if (origin === null) return "retry"; // not a plain loopback http origin — no request, no credential sent
try {
  const res = await fetch(managedProbeUrl(origin), {
    headers: { authorization: `Basic ${basicAuthToken(password)}` },
    redirect: "manual", // a 3xx can neither carry the credential elsewhere nor count as ready
    signal: AbortSignal.timeout(PROBE_FETCH_TIMEOUT_MS),
  });
  if (res.status === 200) return "ready";
  if (res.status === 401 || res.status === 403) return "auth-failure"; // stop now, don't burn the budget
  return "retry";
} catch {
  return "retry"; // connection refused / timeout
}
```

**Stop escalation** — signal the process group and poll the same target the signal reached; on the normal escalation path discovery is removed only after confirmed death. Two exceptions also clear it without that confirmation: an identity mismatch (the recorded wrapper pid is gone or recycled, so there is nothing to signal; a surviving group is reaped best-effort first, and the result is `{ stopped: false }`) and an unexpected non-EPERM error from `signalGroup` (treated as already gone, `{ stopped: true }`, with no polling). `signalGroup` calls `process.kill(-pid, sig)` and returns `true`; on ESRCH (the pid is not a group leader, or the group is gone) it falls back to a bare `process.kill(pid, sig)` and returns `false`; EPERM is rethrown, and stop keeps discovery and returns `{ stopped: false }`:

```ts
// stopServer, trimmed: the source comments are omitted
const discovery = readDiscovery(rosterPath);
if (!discovery) return { stopped: false };

if (!verifyIdentity(discovery.pid, discovery.identity)) {
  await reapSurvivingGroup(discovery.pid); // wrapper dead/recycled: reap a surviving group, never signal a live pid
  removeDiscovery(rosterPath); // exception: cleared without a confirmed death
  return { stopped: false };
}

const { pid } = discovery;
let groupSignaled: boolean;
// group form applied -> poll group liveness; bare-pid fallback -> poll the pid
// (kill(-pid, 0) would throw ESRCH at once for a non-leader and falsely report death)
const waitForCompletion = (budgetMs: number) =>
  groupSignaled ? waitForGroupDeath(pid, budgetMs) : waitForDeath(pid, budgetMs);

try { groupSignaled = signalGroup(pid, "SIGTERM"); }
catch (err) {
  if (isEpermError(err)) return { stopped: false }; // alive, can't signal — discovery intact
  removeDiscovery(rosterPath); return { stopped: true }; // exception: unexpected throw, treated as already gone
}
if (await waitForCompletion(STOP_GRACE_MS)) { removeDiscovery(rosterPath); return { stopped: true }; }

try { groupSignaled = signalGroup(pid, "SIGKILL"); }
catch (err) {
  if (isEpermError(err)) return { stopped: false };
  removeDiscovery(rosterPath); return { stopped: true }; // exception: same unexpected-throw path
}
if (await waitForCompletion(STOP_GRACE_MS)) { removeDiscovery(rosterPath); return { stopped: true }; }
return { stopped: false }; // survived SIGKILL — leave discovery intact, don't lie
```

**Redaction covering both forms** of the secret:

```ts
export function redactSensitive(tail: string, password: string): string {
  return tail
    .replaceAll(basicAuthToken(password), "[REDACTED]") // base64 "opencode:<pw>"
    .replaceAll(password, "[REDACTED]"); // raw
}
```

Naive → hardened, at a glance:

- pid-only kill → identity-gated kill (`pid + lstart + comm`)
- retry `/session` forever on a bad password → `401/403` fails immediately
- remove discovery on SIGTERM _send_ → on the normal escalation path, remove only after confirmed death
- log the raw readiness tail → redact raw secret **and** its Basic token

## Related

- [browser-safe-discovery-contract-parity-2026-07-05.md](./browser-safe-discovery-contract-parity-2026-07-05.md) — the **reader-side companion**: a browser-safe attacher reads the same discovery file this lifecycle writes, reimplementing the path convention across the browser/Node boundary and pinning it with a parity test.
- [test-isolation-xdg-state-home-2026-07-05.md](./test-isolation-xdg-state-home-2026-07-05.md) — how this feature's tests leaked state into the real home, and the `XDG_STATE_HOME` preload that isolates them.
- [opencode-plugin-tool-registration-directory-scoping-2026-07-03.md](./opencode-plugin-tool-registration-directory-scoping-2026-07-03.md) — `ctx.directory` per-call scoping; the roster path that keys each managed server's discovery state.
