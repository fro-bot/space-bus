/**
 * @experimental
 * Experimental — shapes may change in minor releases. These schemas track
 * the upstream OpenCode server API; they are parsing aids, not a security
 * boundary or compatibility guarantee.
 */
import { z } from "zod";

// --- Loose response schemas (parse only fields we consume) -----------------

export const sessionSchema = z.looseObject({
  id: z.string(),
  directory: z.string().optional(),
  title: z.string().optional(),
});
export type SessionSchema = z.infer<typeof sessionSchema>;

export const sessionListSchema = z.array(sessionSchema);
export type SessionListSchema = z.infer<typeof sessionListSchema>;

export const sessionStatusMapSchema = z.record(
  z.string(),
  z.looseObject({ type: z.string() }),
);
export type SessionStatusMapSchema = z.infer<typeof sessionStatusMapSchema>;

// --- Normalized session lifecycle state --------------------------------------
// Caller-facing lifecycle contract derived once in core (deriveSessionState)
// and emitted identically by status(), snapshot(), and bus_wait.

export const sessionStateSchema = z.enum([
  "running",
  "blocked",
  "complete",
  "failed",
  "not_found",
]);
export type SessionState = z.infer<typeof sessionStateSchema>;

export const sessionStateInfoSchema = z.object({
  sessionId: z.string(),
  project: z.string(),
  state: sessionStateSchema,
  resultAvailable: z.boolean(),
  pendingQuestion: z
    .object({
      preview: z.string(),
      options: z.array(z.string()),
    })
    .optional(),
});
export type SessionStateInfo = z.infer<typeof sessionStateInfoSchema>;

export const todoSchema = z
  .array(
    z.looseObject({
      content: z.string(),
      status: z.string(),
      priority: z.string(),
    }),
  )
  .default([]);
export type TodoSchema = z.infer<typeof todoSchema>;

export const diffEntrySchema = z.looseObject({
  file: z.string().optional(),
  additions: z.number(),
  deletions: z.number(),
  status: z.string().optional(),
});
export type DiffEntrySchema = z.infer<typeof diffEntrySchema>;

export const diffSchema = z.array(diffEntrySchema).default([]);
export type DiffSchema = z.infer<typeof diffSchema>;

export const vcsStatusEntrySchema = z.looseObject({
  file: z.string(),
  additions: z.number(),
  deletions: z.number(),
  status: z.string().optional(),
});
export type VcsStatusEntrySchema = z.infer<typeof vcsStatusEntrySchema>;

export const vcsStatusSchema = z.array(vcsStatusEntrySchema).default([]);
export type VcsStatusSchema = z.infer<typeof vcsStatusSchema>;

// Loose schema for per-turn diffs embedded on user messages
// (info.summary.diffs). Upstream opencode #30127 (v1.16.0) zeroes
// session-level diff summaries, so /session/{id}/diff returns [] even
// though per-turn diffs on messages remain intact (including untracked
// files). We aggregate those as a fallback, last-turn-wins per file —
// same semantics as upstream PR #33444.
export const turnDiffEntrySchema = diffEntrySchema;
export type TurnDiffEntrySchema = z.infer<typeof turnDiffEntrySchema>;

export const turnMessageSchema = z.looseObject({
  info: z.looseObject({
    role: z.string(),
    summary: z
      .looseObject({
        diffs: z.array(turnDiffEntrySchema).optional(),
      })
      .optional(),
  }),
});
export type TurnMessageSchema = z.infer<typeof turnMessageSchema>;

export const turnMessageListSchema = z.array(turnMessageSchema);
export type TurnMessageListSchema = z.infer<typeof turnMessageListSchema>;

// Session-level summary populated by harness builds carrying upstream
// #33444 (e.g. 1.17.13+harness.ee55e157). GET /session/{id}.summary.diffs
// mirrors the same per-file shape as the per-turn diffs above; when
// present it's equivalent fidelity to /session/{id}/diff, so it reports
// diffSource "session" too. Optional/absent on stock 1.16+ binaries.
export const sessionSummarySchema = z.looseObject({
  summary: z
    .looseObject({
      diffs: z.array(turnDiffEntrySchema).optional(),
    })
    .optional(),
});
export type SessionSummarySchema = z.infer<typeof sessionSummarySchema>;

export const messagePartSchema = z.looseObject({
  type: z.string(),
  text: z.string().optional(),
});
export type MessagePartSchema = z.infer<typeof messagePartSchema>;

export const messageEnvelopeSchema = z.looseObject({
  info: z.looseObject({
    id: z.string().optional(),
    role: z.string(),
    time: z.looseObject({ created: z.number().optional() }).optional(),
  }),
  parts: z.array(messagePartSchema),
});
export type MessageEnvelopeSchema = z.infer<typeof messageEnvelopeSchema>;

export const messageListSchema = z.array(messageEnvelopeSchema);
export type MessageListSchema = z.infer<typeof messageListSchema>;

export const pendingQuestionEntrySchema = z.looseObject({
  id: z.string(),
  sessionID: z.string(),
  questions: z
    .array(
      z.looseObject({
        question: z.string().optional(),
        header: z.string().optional(),
        multiple: z.boolean().optional(),
        custom: z.boolean().optional(),
        options: z
          .array(
            z.looseObject({
              label: z.string().optional(),
              description: z.string().optional(),
            }),
          )
          .optional(),
      }),
    )
    .optional(),
});
export type PendingQuestionEntrySchema = z.infer<
  typeof pendingQuestionEntrySchema
>;

export const pendingQuestionListSchema = z.array(pendingQuestionEntrySchema);
export type PendingQuestionListSchema = z.infer<
  typeof pendingQuestionListSchema
>;

export const questionEntrySchema = z.looseObject({
  id: z.string(),
  sessionID: z.string(),
});
export type QuestionEntrySchema = z.infer<typeof questionEntrySchema>;

export const questionListSchema = z.array(questionEntrySchema);
export type QuestionListSchema = z.infer<typeof questionListSchema>;

// --- Loopback guard (shared host allowlist) ---------------------------------
//
// Single source of truth for the localhost/loopback hostname allowlist used
// by core's context guard, config.ts's baseUrl validation, and
// discovery.ts's attach-path re-validation. VERIFIED (node + bun):
// `new URL("http://[::1]:3000").hostname` === "[::1]" — WITH brackets.
// "[::1]" must stay in this set or IPv6 loopback rosters/discovery get
// wrongly rejected; "::1" is kept too as harmless defense in depth in case
// a caller ever hands us a bare (non-URL-parsed) hostname string.
// Lives in contract.ts (zod-only, browser-safe) so discovery.ts/config.ts
// (Node-only) can import the same set without core needing to reach into
// the Node-only lane.

export const LOOPBACK_HOSTS = new Set([
  "127.0.0.1",
  "::1",
  "[::1]",
  "localhost",
]);

/**
 * Shared loopback-hostname check, used identically by attach.ts (browser-safe
 * reader) and discovery.ts (Node-only writer/re-validator) — both need the
 * exact same `new URL(baseUrl).hostname` + LOOPBACK_HOSTS membership check,
 * so it lives here once rather than duplicated in each.
 */
export function loopbackOk(baseUrl: string): boolean {
  try {
    return LOOPBACK_HOSTS.has(new URL(baseUrl).hostname);
  } catch {
    return false;
  }
}

/**
 * The loopback host literal for a parsed hostname, chosen from an explicit
 * allow-list of constants (never echoing the input string), or null.
 */
function managedHostLiteral(hostname: string): string | null {
  switch (hostname) {
    case "127.0.0.1":
      return "127.0.0.1";
    case "localhost":
      return "localhost";
    case "[::1]":
      return "[::1]";
    default:
      return null;
  }
}

/**
 * Parses a MANAGED endpoint (a discovery record) and returns its CANONICAL
 * origin, `http://<allowed host literal>:<numeric port>`, or null. The origin
 * is assembled from an allow-listed host constant and the validated numeric
 * port — never from the input string — and is what every managed request must
 * use as its destination. Stricter than `loopbackOk`, which also guards
 * externally configured roster URLs and so stays unchanged.
 *
 * Accepted: `http:` only, host `127.0.0.1` / `localhost` / `[::1]` (case
 * ignored), no userinfo, no path/query/fragment, port 1-65535 (80 may be
 * omitted), one optional trailing `/`. The raw spelling must be canonical, so
 * alternate IP spellings, leading-zero ports and the like are refused. When
 * `recordedPort` is given, the URL's effective port must equal it. Pure (no
 * Node deps), shared by the Node (`discovery.ts`, `server.ts`) and browser-safe
 * (`attach.ts`) readers.
 */
export function parseManagedOrigin(
  baseUrl: string,
  recordedPort?: number,
): string | null {
  let url: URL;
  try {
    url = new URL(baseUrl);
  } catch {
    return null;
  }
  const host = managedHostLiteral(url.hostname);
  if (url.protocol !== "http:" || host === null) return null;
  if (url.username !== "" || url.password !== "") return null;
  const port = url.port === "" ? 80 : Number(url.port);
  if (!Number.isInteger(port) || port < 1 || port > 65535) return null;
  if (recordedPort !== undefined && port !== recordedPort) return null;
  const origin = `http://${host}:${port}`;
  const spelled = baseUrl.toLowerCase();
  const forms = [origin, ...(port === 80 ? [`http://${host}`] : [])];
  const canonical = forms.some(
    (form) => spelled === form || spelled === `${form}/`,
  );
  return canonical ? origin : null;
}

/** Boolean view of `parseManagedOrigin` (kept for existing callers). */
export function managedBaseUrlOk(
  baseUrl: string,
  recordedPort?: number,
): boolean {
  return parseManagedOrigin(baseUrl, recordedPort) !== null;
}

/**
 * `parseManagedOrigin` applied to the RAW recorded `baseUrl` of a parsed-JSON
 * discovery record, i.e. before the schema's `z.url()` has normalized it (it
 * trims whitespace and control characters into a "valid" URL). Both readers
 * (`discovery.ts`, `attach.ts`) use this so the spelling that is validated is
 * the spelling that was written, and the two cannot drift. Never throws.
 */
export function discoveryManagedOrigin(
  rawRecord: unknown,
  recordedPort: number,
): string | null {
  if (typeof rawRecord !== "object" || rawRecord === null) return null;
  const raw = (rawRecord as { baseUrl?: unknown }).baseUrl;
  return typeof raw === "string" ? parseManagedOrigin(raw, recordedPort) : null;
}

/** Boolean view of `discoveryManagedOrigin` (kept for existing callers). */
export function discoveryEndpointOk(
  rawRecord: unknown,
  recordedPort: number,
): boolean {
  return discoveryManagedOrigin(rawRecord, recordedPort) !== null;
}

/**
 * The authenticated liveness-probe URL for a managed origin: `<origin>` (a
 * canonical origin from `parseManagedOrigin`, or any baseUrl that already
 * passed `managedBaseUrlOk`, whose one optional terminal slash is dropped) plus
 * exactly `/session?limit=1`. Shared by both probes so an accepted
 * `http://host:port/` can never request `//session`.
 */
export function managedProbeUrl(validatedBaseUrl: string): string {
  const origin = validatedBaseUrl.endsWith("/")
    ? validatedBaseUrl.slice(0, -1)
    : validatedBaseUrl;
  return `${origin}/session?limit=1`;
}

// --- v2 shared-service designation (roster `server.shared`) ------------------
//
// A roster whose `server` block carries `shared: { registrationPath }` names
// an operator-run shared service by the location of its registration file —
// never by URL, port or secret. It is mutually exclusive with the v1
// designators (`baseUrl` = externally managed, `managed` = plugin-spawned).
// The v1 package strips unknown `server` keys, so a MIXED block would be
// silently read as v1 there; every reader in this package therefore asks
// `classifyServerBlock` about the RAW block (before any zod strip) and treats
// anything that mentions `shared` but is not exactly a valid designation as
// invalid — never as v1.
//
// Pure and zod-only (browser-safe): shared by the Node-only config/roster-edit
// lane and by the lifecycle/attach lanes. This slice only classifies and
// validates SHAPE; resolving the registration file is a later, Node-only lane.

/** Which kind of server a roster designates. */
export type RosterTargetKind = "external" | "managed" | "shared";

export type ServerBlockClassification =
  | { ok: true; kind: "external" | "managed" }
  | { ok: true; kind: "shared"; registrationPath: string }
  | { ok: false; error: string };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === "object" && value !== null && !Array.isArray(value);
}

/** An OWN key holding a defined value (JSON has no `undefined`, so an
 * explicit `undefined` is treated as absent, matching zod's `.optional()`). */
function hasOwnValue(record: Record<string, unknown>, key: string): boolean {
  return Object.hasOwn(record, key) && record[key] !== undefined;
}

/**
 * Whether a raw `server` value mentions the v2 `shared` designator at all
 * (valid or not). Callers use it to route a block to the v2 path BEFORE any
 * v1 parse, so malformed v2 is never handed to the lenient v1 schema.
 */
export function hasSharedDesignation(server: unknown): boolean {
  return isRecord(server) && hasOwnValue(server, "shared");
}

/**
 * Why a `registrationPath` is not an acceptable designation, or null. Must be
 * an absolute LOCAL file path in canonical form: POSIX `/…` or a Windows drive
 * path; not a URL, `~`-relative, UNC/`//` network path, nor containing control
 * characters, empty, `.`/`..` segments or a trailing separator. Messages never
 * echo the path. Whether the file exists and is trustworthy is a Node-lane
 * (service-registration) concern, not decided here.
 */
export function sharedRegistrationPathIssue(path: string): string | null {
  if (path.length === 0) return "must not be empty";
  for (const char of path) {
    const code = char.codePointAt(0) ?? 0;
    if (code < 0x20 || code === 0x7f) {
      return "must not contain control characters";
    }
  }
  if (path.includes("://")) return "must be a local file path, not a URL";
  if (path.startsWith("//")) return "must not be a network (//) path";
  const posix = path.startsWith("/");
  const drive = /^[A-Za-z]:[\\/]/.test(path);
  if (!posix && !drive) return "must be an absolute local path";
  const segments = (posix ? path.slice(1) : path.slice(3)).split(/[\\/]/);
  if (segments.some((segment) => segment === "")) {
    return "must be canonical: no empty segments or trailing separator";
  }
  if (segments.some((segment) => segment === "." || segment === "..")) {
    return "must be canonical: no `.` or `..` segments";
  }
  return null;
}

/** `server.shared`: strict — the registration path and nothing else (no URL,
 * port, credential or unknown field). */
export const sharedDesignationSchema = z.strictObject({
  registrationPath: z.string().superRefine((value, ctx) => {
    const issue = sharedRegistrationPathIssue(value);
    if (issue !== null) {
      ctx.addIssue({
        code: "custom",
        message: `space-bus: server.shared.registrationPath ${issue}`,
      });
    }
  }),
});
export type SharedDesignation = z.infer<typeof sharedDesignationSchema>;

/** A v2 `server` block: `shared` and no sibling keys. */
export const sharedServerSchema = z.strictObject({
  shared: sharedDesignationSchema,
});
export type SharedServerConfig = z.infer<typeof sharedServerSchema>;

function classifySharedBlock(
  server: Record<string, unknown>,
  hasV1Designator: boolean,
): ServerBlockClassification {
  if (hasV1Designator) {
    return {
      ok: false,
      error:
        "space-bus: roster's server block mixes the v2 `shared` designation with `baseUrl`/`managed` — a roster designates exactly one server",
    };
  }
  const parsed = sharedServerSchema.safeParse(server);
  if (!parsed.success) {
    const issue = parsed.error.issues[0];
    const where =
      issue && issue.path.length > 0 ? ` (${issue.path.join(".")})` : "";
    return {
      ok: false,
      error: `space-bus: invalid v2 shared-service designation${where}: ${issue?.message ?? "malformed"}`,
    };
  }
  return {
    ok: true,
    kind: "shared",
    registrationPath: parsed.data.shared.registrationPath,
  };
}

/**
 * Pure discriminator over a RAW roster `server` value.
 *
 * - mentions `shared` → v2: valid only as exactly `{ shared: { registrationPath } }`
 *   (no `baseUrl`/`managed`/other siblings, no extra designation keys); any
 *   other shape is `ok:false`, NEVER a v1 kind.
 * - otherwise exactly one of `baseUrl` ("external") or `managed` ("managed");
 *   both or neither is `ok:false`. v1 keeps its old leniency for unknown
 *   sibling keys, and v1 field CONTENTS are validated by the v1 schemas, not
 *   here — this answers "which kind", not "is it fully valid".
 *
 * Errors are fixed text plus structural detail (key names/types); they never
 * echo the path or any value.
 */
export function classifyServerBlock(
  server: unknown,
): ServerBlockClassification {
  if (!isRecord(server)) {
    return {
      ok: false,
      error: "space-bus: roster's server block must be an object",
    };
  }
  const external = hasOwnValue(server, "baseUrl");
  const managed = hasOwnValue(server, "managed");
  if (hasOwnValue(server, "shared")) {
    return classifySharedBlock(server, external || managed);
  }
  if (external && managed) {
    return {
      ok: false,
      error:
        "space-bus: roster's server block must specify exactly one of `baseUrl` or `managed`, not both",
    };
  }
  if (external) return { ok: true, kind: "external" };
  if (managed) return { ok: true, kind: "managed" };
  return {
    ok: false,
    error:
      "space-bus: roster's server block must specify one of `baseUrl`, `managed` or `shared` — none was present",
  };
}

// --- Bus context (injected roster + credentials boundary) ------------------
//
// These schemas back core's single validation gate: consumer-supplied
// context objects are zod-parsed (parse copies — validate-then-mutate can't
// bypass the guard) before core trusts anything in them. Kept here (not in
// core.ts) so contract stays the zod-only, dependency-pure module and core
// never needs to duplicate schema shape.

export const projectSchema = z.looseObject({
  name: z.string(),
  path: z.string(),
  description: z.string(),
  expandedPath: z.string(),
  exists: z.boolean(),
});
export type ProjectSchema = z.infer<typeof projectSchema>;

// BusContext is v1-only (an attachable baseUrl). `shared: never` makes a v2
// designation — alone or smuggled next to a baseUrl — a validation failure
// instead of a silently stripped key.
export const V1_ONLY_SHARED_MESSAGE =
  "space-bus: the v2 `shared` designation is not supported by this controller path (v1 baseUrl rosters only)";

export const rosterSchema = z.object({
  server: z.object({
    baseUrl: z.url(),
    shared: z.never({ error: V1_ONLY_SHARED_MESSAGE }).optional(),
  }),
  projects: z.array(projectSchema),
});
export type RosterSchema = z.infer<typeof rosterSchema>;

export const credentialsSchema = z.object({
  username: z.string().optional(),
  password: z.string().optional(),
});
export type CredentialsSchema = z.infer<typeof credentialsSchema>;

/**
 * @experimental
 * Per-call/short-lived context for core's exported functions: a roster
 * (with per-project `exists` flags computed at load time) plus optional
 * credentials. Build a fresh one per call via `/config`'s `loadContext` —
 * do not cache across filesystem changes; a cached context's `exists` flags
 * and credentials can go stale, same class of staleness as any snapshot.
 * Never log or serialize a BusContext (credentials must stay unprintable).
 */
export const busContextSchema = z.object({
  roster: rosterSchema,
  credentials: credentialsSchema.optional(),
});
export type BusContext = z.infer<typeof busContextSchema>;

// --- Managed-server discovery file (moved from discovery.ts) ---------------
//
// zod-only, browser-safe: these schemas describe the on-disk discovery.json
// contract shared between the Node-only writer (discovery.ts, spawn side)
// and the browser-safe reader (attach.ts, external-attacher side, e.g. a
// Tauri webview). Living here — not discovery.ts — lets attach.ts import
// them without pulling in any node:fs/os/path/crypto/child_process.
// discovery.ts re-exports both names unchanged so its existing Node-side
// imports (config.ts, server.ts) keep working without modification.

export const managedSpawnConfigSchema = z.object({
  command: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  port: z.number().int().nonnegative().optional(),
});

// --- Roster registry (per-user name -> path map) ----------------------------
//
// zod-only, browser-safe: describes the on-disk ~/.config/space-bus/
// rosters.json contract. The Node-only reader/writer lives in registry.ts;
// this schema joins the browser-safe lane (contract.ts) so other browser-safe
// consumers (e.g. a future Mothership webview) can validate the shape
// without pulling in node:fs/os/path.

export const registryEntrySchema = z.object({
  name: z
    .string()
    .regex(
      /^[a-z0-9-]{1,64}$/,
      "roster name must be 1-64 lowercase letters, digits, or hyphens",
    ),
  // Non-empty only here — zod stays platform-agnostic. Absolute-path
  // enforcement happens at the Node read boundary (registry.ts's
  // readRegistry), which knows the platform's path conventions.
  path: z.string().min(1, "roster path must not be empty"),
});
export type RegistryEntry = z.infer<typeof registryEntrySchema>;

export const registryFileSchema = z
  .object({
    version: z.literal(1),
    default: z.string().optional(),
    rosters: z.array(registryEntrySchema),
  })
  .superRefine((val, ctx) => {
    const seen = new Set<string>();
    for (const entry of val.rosters) {
      const key = entry.name.toLowerCase();
      if (seen.has(key)) {
        ctx.addIssue({
          code: "custom",
          message: `space-bus: duplicate roster name "${entry.name}" (case-insensitive) in registry`,
        });
      }
      seen.add(key);
    }
    if (val.default !== undefined) {
      const matches = val.rosters.filter((entry) => entry.name === val.default);
      if (matches.length !== 1) {
        ctx.addIssue({
          code: "custom",
          message: `space-bus: registry's default "${val.default}" must match exactly one roster entry's name (matched ${matches.length})`,
        });
      }
    }
  });
export type RegistryFile = z.infer<typeof registryFileSchema>;

export const discoveryFileSchema = z.object({
  port: z.number().int().nonnegative(),
  // min(2), not .positive(): pid 0 or 1 flowing into a process-group signal
  // (`process.kill(-pid, sig)`) is catastrophic — -1 signals every process
  // the user can signal, -0 signals the caller's whole group. Reject at
  // parse time as defense in depth (signalGroup also guards this itself).
  pid: z.number().int().min(2),
  identity: z.string(),
  password: z.string(),
  spawnConfig: managedSpawnConfigSchema,
  baseUrl: z.url(),
  // Optional/additive: the canonicalized roster path the spawn already
  // held (ensureServer's argument, already resolved via
  // resolveRosterPath — never re-canonicalized here). Lets reconciliation
  // name an unregistered daemon's roster from its discovery file alone.
  // The discovery RECORD as a whole is never serialized into logs or
  // error messages — but the rosterPath VALUE itself is ordinary config
  // metadata (a filesystem path, not a credential) and does appear in
  // actionable errors elsewhere in the codebase (e.g. server.ts's
  // ensureServer/stopServer error strings interpolate it by design, same
  // as every other path-naming error in this project). This field exists
  // solely to let reconciliation reads identify which roster an
  // unregistered daemon belongs to. Optional so pre-field discovery files
  // (written before this change) keep parsing.
  rosterPath: z.string().optional(),
});
