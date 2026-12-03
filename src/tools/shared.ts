/**
 * Shared adapter-seam helper for the five plugin tools: for managed
 * rosters, ensure a server is running (spawns if needed, idempotent
 * attach-fast-path otherwise) before loading context; externally-managed
 * (baseUrl) rosters go straight to loadContext, unchanged from today.
 *
 * Lives outside config.ts/server.ts to keep their dependency direction
 * clean (server -> discovery <- config; adapters are the one place allowed
 * to depend on both).
 *
 * Resolution precedence (R9/R10, plugin side): an explicit `roster` name
 * param wins over the surface's ambient resolution (plugin: `ctx.directory`
 * ?? defaultDirectory). When `roster` is present, this resolves via the
 * registry loader (`loadContextForRoster`) instead of directory-based
 * `loadContext` — both paths funnel through the same
 * ensure-then-load shape so managed rosters still spawn/attach correctly
 * regardless of which resolution source named them.
 */
import {
  isSharedManifest,
  loadContextForRosterPath,
  readRosterAtPath,
  resolveRosterPath,
} from "../config";
import type { BusContext } from "../contract";
import { formatRosterHeader } from "../format";
import { resolveRosterByName } from "../registry";
import { ensureServer } from "../server";

/** Result of context resolution, carrying the roster name/path needed for
 * the result-echo header (formatRosterHeader in format.ts). */
export type ResolvedContext = {
  context: BusContext;
  /** Registry name, when resolution went through an explicit `roster` param. */
  rosterName?: string;
  /** The roster file path actually resolved (ambient or registry-resolved). */
  rosterPath: string;
};

/**
 * How a surface turns (per-call directory, optional `roster` param) into a
 * loaded context. The five roster-bearing factories take this as their only
 * surface-specific seam: the plugin adapters use `ensureAndLoadContext`
 * (directory-first), while the MCP facade injects its own resolver (session
 * roster, SPACE_BUS_CONFIG, registry default, attach-only). Validation, error
 * text and output assembly stay in the factories so the surfaces can't drift.
 */
export type ContextResolver = (
  directory: string | undefined,
  rosterName: string | undefined,
) => Promise<ResolvedContext>;

/** Which controller is selecting the target: the OpenCode v1 plugin, the
 * OpenCode v2 plugin, or the stdio MCP facade. Picks the refusal text only. */
export type ControllerKind = "v1" | "v2" | "mcp";

const CONTROLLER_LABEL = {
  v2: "OpenCode v2 controller",
  mcp: "MCP facade",
} as const;

const REFUSED_BEFORE_IO =
  "refused before any discovery, credential or lifecycle access";

/**
 * Refusal for a roster that designates a v2 shared service. The v1 controller
 * can never serve it (controller-first: use a v2 controller); the v2
 * controller and the MCP facade could, but target operations (U4 trust, U6
 * protocol) are not implemented yet — a distinct, honest response. Never
 * echoes the registration path.
 */
function sharedTargetRefusal(
  controller: ControllerKind,
  rosterPath: string,
): Error {
  if (controller === "v1") {
    return new Error(
      `space-bus: roster at ${rosterPath} designates a v2 shared service (server.shared), which the OpenCode v1 controller cannot use — load space-bus from an OpenCode v2 controller or select a v1 roster; ${REFUSED_BEFORE_IO}`,
    );
  }
  return new Error(
    `space-bus: roster at ${rosterPath} designates a v2 shared service (server.shared); the ${CONTROLLER_LABEL[controller]} does not support shared-service targets yet — select a v1 roster for now; ${REFUSED_BEFORE_IO}`,
  );
}

/**
 * Classifies the ONE roster at an already-resolved path, reading it once.
 * Throws — never returns a fallback — for a v2 shared target (refused per
 * `controller`), an invalid or mixed designation, or an unreadable file; each
 * happens before any ensure/discovery/credential access, so a selected
 * non-v1 target is terminal. A v1 roster reports whether it is managed
 * (spawn-eligible).
 */
export function selectRosterTarget(
  rosterPath: string,
  controller: ControllerKind,
): { managed: boolean } {
  const manifest = readRosterAtPath(rosterPath);
  if (isSharedManifest(manifest)) {
    throw sharedTargetRefusal(controller, rosterPath);
  }
  return { managed: manifest.server.managed !== undefined };
}

/** Injectable `ensureServer` seam — defaults to the real implementation.
 * Exists so tests can prove the registry name is resolved exactly ONCE
 * per call: a test can rebind the registry mid-call (inside this
 * function) and assert the loaded context still matches the path
 * resolved BEFORE the rebind, not a re-resolution after it.
 *
 * Exactly one roster path is resolved per call (explicit name, else the
 * env/directory resolution) and every later step — classification, ensure,
 * context load — uses that same path. */
export async function ensureAndLoadContext(
  directory?: string,
  rosterName?: string,
  ensure: (rosterPath: string) => Promise<unknown> = ensureServer,
  controller: ControllerKind = "v1",
): Promise<ResolvedContext> {
  // Resolve the name to a path ONCE — re-resolving would open a TOCTOU
  // window: the name could be re-registered to a different path between the
  // ensureServer call and the context load.
  let rosterPath: string;
  let canonicalName: string | undefined;
  if (rosterName !== undefined) {
    const resolved = resolveRosterByName(rosterName);
    if (!resolved.ok) throw new Error(resolved.error);
    rosterPath = resolved.path;
    canonicalName = resolved.name;
  } else {
    rosterPath = resolveRosterPath(directory);
  }
  if (selectRosterTarget(rosterPath, controller).managed) {
    await ensure(rosterPath);
  }
  const context = loadContextForRosterPath(rosterPath);
  return canonicalName === undefined
    ? { context, rosterPath }
    : { context, rosterName: canonicalName, rosterPath };
}

/** The default context resolver for a plugin controller. */
export function makeDirectoryResolver(
  controller: ControllerKind,
): ContextResolver {
  return (directory, rosterName) =>
    ensureAndLoadContext(directory, rosterName, ensureServer, controller);
}

/**
 * Prepends the resolved-roster header to any post-resolution result text —
 * success OR error. Centralizing this closes the gap where a bare `throw
 * new Error(r.error)` (plugin adapters) or a bare `content:[{text: r.error}]`
 * (MCP handlers) would otherwise omit the header on core `ok:false` error
 * paths (Fix 1): once context resolution has succeeded, EVERY result must
 * carry the header, since the header is the split-brain/confused-deputy
 * mitigation — the caller needs to know which roster produced this error
 * just as much as which roster produced a success. Pre-resolution errors
 * (unknown roster name, missing spacebus.json, etc.) never reach this
 * helper — there's no resolved roster to report yet.
 */
export function withRosterHeader(
  source: { name?: string; path: string },
  text: string,
): string {
  return `${formatRosterHeader(source)}\n${text}`;
}
