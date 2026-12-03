/**
 * @experimental
 * Experimental — shapes may change in minor releases.
 */
import { existsSync, readFileSync, realpathSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { z } from "zod";
import type { BusContext, SharedServerConfig } from "./contract";
import {
  classifyServerBlock,
  hasSharedDesignation,
  LOOPBACK_HOSTS,
  sharedServerSchema,
  V1_ONLY_SHARED_MESSAGE,
} from "./contract";
import { inspectLive } from "./discovery";
import { resolveRosterByName } from "./registry";

export const managedServerConfigSchema = z.object({
  command: z.array(z.string()).optional(),
  cwd: z.string().optional(),
  port: z.number().int().nonnegative().optional(),
});

export type ManagedServerConfig = z.infer<typeof managedServerConfigSchema>;

/**
 * Roster `server` block: exactly one of `baseUrl` (externally-managed,
 * today's behavior) or `managed` (plugin-spawned lifecycle) must be
 * present. Modeled as both-optional plus a superRefine (rather than a
 * z.union of strict variants) so both/neither present yields one clear,
 * actionable message instead of zod's generic union-mismatch error.
 *
 * This is the v1 block ONLY. A v2 `shared` key is declared as `never` so it is
 * a validation failure rather than a key zod silently strips: otherwise a
 * mixed block (`baseUrl` + `shared`) would parse as plain v1 here. The v2
 * block is `sharedServerSchema` (contract.ts), reached via
 * `parseRosterManifest`.
 */
export const serverConfigSchema = z
  .object({
    baseUrl: z.url().optional(),
    managed: managedServerConfigSchema.optional(),
    shared: z.never({ error: V1_ONLY_SHARED_MESSAGE }).optional(),
  })
  .superRefine((val, ctx) => {
    const hasBaseUrl = val.baseUrl !== undefined;
    const hasManaged = val.managed !== undefined;
    if (hasBaseUrl && hasManaged) {
      ctx.addIssue({
        code: "custom",
        message:
          "space-bus: roster's server block must specify exactly one of `baseUrl` or `managed`, not both",
      });
    } else if (!hasBaseUrl && !hasManaged) {
      ctx.addIssue({
        code: "custom",
        message:
          "space-bus: roster's server block must specify one of `baseUrl` (externally-managed) or `managed` (plugin-spawned) — neither was present",
      });
    }
  });

export type ServerConfig = z.infer<typeof serverConfigSchema>;

export const manifestSchema = z.object({
  server: serverConfigSchema,
  projects: z.array(
    z.object({
      name: z.string(),
      path: z.string(),
      description: z.string(),
    }),
  ),
});

export type Manifest = z.infer<typeof manifestSchema>;

/**
 * v2 manifest: operator-authored `server.shared` designation. Strict at every
 * level (unknown top-level or project keys are refused, not stripped) so an
 * edit can never silently drop data from a roster the old parser could not
 * read anyway.
 */
export const sharedManifestSchema = z.strictObject({
  server: sharedServerSchema,
  projects: z.array(
    z.strictObject({
      name: z.string(),
      path: z.string(),
      description: z.string(),
    }),
  ),
});

export type SharedManifest = z.infer<typeof sharedManifestSchema> & {
  server: SharedServerConfig;
};

/** Any roster document this package can read: v1 (external/managed) or v2 (shared). */
export type RosterManifest = Manifest | SharedManifest;

/** True for a v2 shared-designation roster. */
export function isSharedManifest(
  manifest: RosterManifest,
): manifest is SharedManifest {
  return hasSharedDesignation(manifest.server);
}

/**
 * Parses a roster document (already JSON-decoded) as v1 or v2, exactly one.
 * Anything that mentions `server.shared` takes the strict v2 path and is
 * never handed to the lenient v1 schema, so malformed or mixed v2 can't be
 * read as v1. Everything else goes through `manifestSchema` unchanged (same
 * leniency, same messages). Never throws.
 */
export function parseRosterManifest(
  json: unknown,
): { ok: true; manifest: RosterManifest } | { ok: false; error: string } {
  const server =
    typeof json === "object" && json !== null && !Array.isArray(json)
      ? (json as { server?: unknown }).server
      : undefined;
  if (hasSharedDesignation(server)) {
    const classified = classifyServerBlock(server);
    if (!classified.ok) return classified;
    const parsed = sharedManifestSchema.safeParse(json);
    if (!parsed.success) return { ok: false, error: parsed.error.message };
    return { ok: true, manifest: parsed.data };
  }
  const parsed = manifestSchema.safeParse(json);
  if (!parsed.success) return { ok: false, error: parsed.error.message };
  return { ok: true, manifest: parsed.data };
}

export function expandHome(path: string): string {
  return path.startsWith("~") ? join(homedir(), path.slice(1)) : path;
}

/**
 * Validates and expands an explicit roster-path override (from
 * SPACE_BUS_CONFIG or an equivalent explicit source like the CLI's
 * `--config` flag), applying the same absolute-path/URL/~-expansion rules
 * either way. `sourceLabel` names the mechanism in error messages.
 */
function resolveExplicitOverride(
  override: string,
  sourceLabel: string,
): string {
  if (override.includes("://")) {
    throw new Error(
      `space-bus: ${sourceLabel} must be an absolute path or start with ~ (the value is a URL; it is not echoed because it may carry credentials)`,
    );
  }
  const expanded = expandHome(override);
  if (!expanded.startsWith("/")) {
    throw new Error(
      `space-bus: ${sourceLabel} must be an absolute path or start with ~ (the value is a relative path; it is not echoed)`,
    );
  }
  return existsSync(expanded) ? realpathSync(expanded) : expanded;
}

/**
 * Resolves the path to spacebus.json for a given workspace directory.
 *
 * Resolution order:
 *   1. `explicitOverride`, when passed (e.g. the CLI's `--config` flag) —
 *      validated with the same absolute-path/URL/~-expansion rules as
 *      SPACE_BUS_CONFIG below, but resolved directly without touching
 *      process.env. This lets callers thread an explicit override through
 *      a single call without a persistent global mutation.
 *   2. SPACE_BUS_CONFIG env var (must be absolute or start with ~; URLs and
 *      bare-relative paths are rejected with an actionable error).
 *   3. `<directory>/spacebus.json`.
 *   4. Throws, naming both mechanisms.
 *
 * Exact-path discovery only — no upward directory walk. When the resolved
 * file exists, the path is canonicalized with realpathSync; when it's
 * missing, the un-canonicalized (but expanded/joined) path is used in the
 * error message.
 */
export function resolveRosterPath(
  directory?: string,
  explicitOverride?: string,
): string {
  if (explicitOverride) {
    return resolveExplicitOverride(explicitOverride, "--config");
  }

  const override = process.env["SPACE_BUS_CONFIG"];
  if (override) {
    return resolveExplicitOverride(override, "SPACE_BUS_CONFIG");
  }

  if (directory) {
    const candidate = join(directory, "spacebus.json");
    return existsSync(candidate) ? realpathSync(candidate) : candidate;
  }

  throw new Error(
    "space-bus: cannot locate spacebus.json — pass a directory containing spacebus.json, or set SPACE_BUS_CONFIG to an absolute path (or ~-prefixed path) to the roster file",
  );
}

/**
 * Reads, validates, and expands the roster manifest at an already-resolved
 * path. Extracted from `getRoster` so both directory-based resolution and
 * registry-name-based resolution (`loadContextForRoster`) share the exact
 * same read/parse/validate/localhost-guard pipeline — no parallel
 * resolution path.
 */
export function readRosterAtPath(manifestPath: string): RosterManifest {
  let raw: string;
  try {
    raw = readFileSync(manifestPath, "utf8");
  } catch (err) {
    throw new Error(
      `space-bus: cannot read roster at ${manifestPath}: ${(err as Error).message} (set SPACE_BUS_CONFIG or ensure spacebus.json exists in the workspace directory)`,
    );
  }
  let json: unknown;
  try {
    json = JSON.parse(raw);
  } catch {
    throw new Error(
      `space-bus: roster at ${manifestPath} is not valid JSON (parse detail withheld: it can echo file contents) — fix the file's syntax`,
    );
  }
  const parsed = parseRosterManifest(json);
  if (!parsed.ok) {
    throw new Error(
      `space-bus: roster at ${manifestPath} failed schema validation: ${parsed.error}`,
    );
  }
  const manifest = parsed.manifest;
  if (!isSharedManifest(manifest) && manifest.server.baseUrl !== undefined) {
    const url = new URL(manifest.server.baseUrl);
    const hostname = url.hostname;
    if (!LOOPBACK_HOSTS.has(hostname)) {
      throw new Error(
        `space-bus: spacebus.json baseUrl must point to localhost (got ${hostname}) — refusing to send credentials off-machine`,
      );
    }
  }
  return manifest;
}

/**
 * v1-only roster read: the unchanged public API every v1 operation (context
 * loading, managed checks) goes through. A v2 shared-designation roster is
 * refused here — before any discovery, lock, credential or network access
 * — because this controller's `BusContext` is v1 only. Callers that must
 * handle v2 use `readRosterAtPath` and branch on `isSharedManifest`.
 */
export function getRosterAtPath(manifestPath: string): Manifest {
  const manifest = readRosterAtPath(manifestPath);
  if (isSharedManifest(manifest)) {
    throw new Error(
      `space-bus: roster at ${manifestPath} designates a v2 shared service (server.shared); this controller supports v1 rosters only for this operation — refusing before any discovery, credential or lifecycle access`,
    );
  }
  return manifest;
}

/** Reads, validates, and expands the roster for a given workspace directory. No caching — reads per call. */
export function getRoster(directory?: string): Manifest {
  const manifestPath = resolveRosterPath(directory);
  return getRosterAtPath(manifestPath);
}

export type Project = Manifest["projects"][number] & {
  expandedPath: string;
  exists: boolean;
};

export function getProjects(manifest: Manifest): Project[] {
  return manifest.projects.map((p) => {
    const expandedPath = expandHome(p.path);
    return { ...p, expandedPath, exists: existsSync(expandedPath) };
  });
}

/**
 * Reads env-derived credentials for the Node path. Core never reads
 * `process.env` directly — this is the one place that boundary crosses.
 */
export function getCredentials(): { username?: string; password?: string } {
  const password = process.env["OPENCODE_SERVER_PASSWORD"];
  if (!password) return {};
  const username = process.env["OPENCODE_SERVER_USERNAME"] ?? "opencode";
  return { username, password };
}

/**
 * Loads a `BusContext` from an already-resolved roster path. Extracted so
 * both directory-based resolution (`loadContext`) and registry-name-based
 * resolution (`loadContextForRoster`) share the exact same
 * read/attach/credentials pipeline — no parallel resolution path.
 */
function loadContextAtPath(rosterPath: string): BusContext {
  const manifest = getRosterAtPath(rosterPath);
  const projects = getProjects(manifest);
  if (manifest.server.baseUrl === undefined) {
    // Managed roster: attach-only, never spawn. Spawning is ensureServer()'s
    // job, called by adapters (plugin tools / MCP with opt-in) before
    // loadContext when the roster is managed.
    const inspected = inspectLive(rosterPath);
    if (inspected.state === "invalid-endpoint") {
      throw new Error(
        `space-bus: refusing to attach to the managed server for ${rosterPath} (pid ${inspected.pid}): its discovery record's endpoint is not a plain loopback http origin matching its recorded port — run \`space-bus stop\` and retry`,
      );
    }
    if (inspected.state !== "live") {
      throw new Error(
        `space-bus: managed server not running for ${rosterPath} — call ensureServer() or run \`space-bus serve\``,
      );
    }
    const live = inspected.endpoint;
    return {
      roster: { server: { baseUrl: live.baseUrl }, projects },
      credentials: live.credentials,
    };
  }
  return {
    roster: { server: { baseUrl: manifest.server.baseUrl }, projects },
    credentials: getCredentials(),
  };
}

/**
 * Node-side loader producing a `BusContext` (see contract.ts) for a given
 * workspace directory: roster with `exists`-flagged projects, plus
 * env-derived credentials. Per-call/short-lived by contract — build a fresh
 * one per call, never cache across filesystem changes. Throws on
 * missing/invalid roster (same as `getRoster`); callers convert to a
 * discriminated-union Result at the core boundary.
 */
export function loadContext(directory?: string): BusContext {
  const rosterPath = resolveRosterPath(directory);
  return loadContextAtPath(rosterPath);
}

/**
 * Registry-name-based loader: resolves `rosterName` via
 * `registry.resolveRosterByName` (Node-only import; config.ts is already
 * Node-only), then loads that roster through the exact same
 * `loadContextAtPath` pipeline `loadContext` uses for directory resolution
 * — the localhost guard and schema validation apply identically, no
 * parallel resolution path. Unknown name (or a registry with zero
 * rosters) throws an Error whose message lists the known roster names,
 * matching `resolveRosterByName`'s error shape and `loadContext`'s
 * throw-on-missing behavior; adapters convert to a discriminated-union
 * Result / MCP `isError` at the boundary, same as `loadContext`.
 *
 * Returns the CANONICAL registered name (not necessarily the caller's
 * spelling — resolution is case-insensitive) so callers echo the name as
 * actually registered.
 *
 * TOCTOU note: this resolves the name a SECOND time. Callers that already
 * resolved the name once (e.g. to decide whether to `ensureServer()`) must
 * use `loadContextForRosterPath` instead, passing the already-resolved
 * path, so the name is only ever resolved once per call.
 */
export function loadContextForRoster(rosterName: string): {
  context: BusContext;
  rosterPath: string;
  rosterName: string;
} {
  const resolved = resolveRosterByName(rosterName);
  if (!resolved.ok) {
    throw new Error(resolved.error);
  }
  return {
    context: loadContextAtPath(resolved.path),
    rosterPath: resolved.path,
    rosterName: resolved.name,
  };
}

/**
 * @experimental
 * Path-based loader: loads a `BusContext` from an ALREADY-RESOLVED roster
 * path, skipping name resolution entirely. Exists so callers that resolve
 * a registry name once (e.g. `ensureAndLoadContext` in tools/shared.ts,
 * `mcpLoadContext` in mcp.ts) can ensureServer() against the resolved path
 * and then load context from that SAME path — never re-resolving the
 * (mutable) registry name a second time, which would be a TOCTOU window
 * where the name could have been re-registered to a different path
 * in between.
 */
export function loadContextForRosterPath(rosterPath: string): BusContext {
  return loadContextAtPath(rosterPath);
}

/**
 * Cheap check for whether the roster at an already-resolved path is managed
 * (spawn-eligible) vs. externally-managed (baseUrl). Extracted so both
 * directory-based (`isManagedRoster`) and registry-name-based
 * (`ensureAndLoadContext` in tools/shared.ts) callers share the same check.
 */
export function isManagedRosterAtPath(rosterPath: string): boolean {
  const manifest = getRosterAtPath(rosterPath);
  return manifest.server.managed !== undefined;
}

/**
 * Cheap check for whether a roster is managed (spawn-eligible) vs.
 * externally-managed (baseUrl) — reads the manifest once. Adapters use this
 * to decide whether to call `ensureServer()` before `loadContext()`.
 */
export function isManagedRoster(directory?: string): boolean {
  const manifest = getRoster(directory);
  return manifest.server.managed !== undefined;
}
