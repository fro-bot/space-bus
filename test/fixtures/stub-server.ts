/**
 * Test-only stub OpenCode server for src/server.test.ts. Dependency-free
 * Bun script: binds 127.0.0.1 on the given --port (0 = OS-assigned), prints
 * the readiness line exactly like real `harness serve`, enforces Basic auth
 * via OPENCODE_SERVER_PASSWORD on GET /session, and runs until SIGTERM or
 * until STUB_MAX_LIFETIME_MS (default 120000) elapses, whichever is first.
 *
 * The lifetime cap exists because server.ts spawns the managed daemon
 * detached + unref'd: a test that is killed, or that dies before its
 * discovery record carries an identity, has no way to stop it, and the stub
 * would otherwise run forever under ppid 1. No test runs longer than 60 s.
 *
 * Not shipped: `files` in package.json whitelists dist/README/LICENSE only.
 */

function parsePort(): number {
  const idx = process.argv.indexOf("--port");
  if (idx === -1 || idx + 1 >= process.argv.length) return 0;
  const parsed = Number(process.argv[idx + 1]);
  return Number.isFinite(parsed) ? parsed : 0;
}

const requestedPort = parsePort();
const expectedPassword = process.env["OPENCODE_SERVER_PASSWORD"];

const forceUnauthorized = process.env["STUB_FORCE_401"] === "1";
const suppressReadinessLine = process.env["STUB_NO_READY"] === "1";

function isAuthorized(req: Request): boolean {
  if (forceUnauthorized) return false;
  if (!expectedPassword) return true;
  const header = req.headers.get("authorization");
  if (!header?.startsWith("Basic ")) return false;
  const decoded = atob(header.slice("Basic ".length));
  const separatorIndex = decoded.indexOf(":");
  const password =
    separatorIndex === -1 ? "" : decoded.slice(separatorIndex + 1);
  return password === expectedPassword;
}

const server = Bun.serve({
  hostname: "127.0.0.1",
  port: requestedPort,
  fetch(req) {
    const url = new URL(req.url);
    if (url.pathname === "/session") {
      if (!isAuthorized(req)) {
        return new Response("Unauthorized", { status: 401 });
      }
      return new Response("[]", {
        status: 200,
        headers: { "content-type": "application/json" },
      });
    }
    return new Response("Not Found", { status: 404 });
  },
});

if (!suppressReadinessLine) {
  // eslint-disable-next-line no-console
  console.log(`opencode server listening on http://127.0.0.1:${server.port}`);
}

const DEFAULT_MAX_LIFETIME_MS = 120_000;

function parseMaxLifetimeMs(): number {
  const parsed = Number(process.env["STUB_MAX_LIFETIME_MS"]);
  return Number.isFinite(parsed) && parsed > 0
    ? parsed
    : DEFAULT_MAX_LIFETIME_MS;
}

// unref'd: the cap must never be the thing that keeps this process alive.
// It deliberately fires even under STUB_IGNORE_SIGTERM, which models a
// process that survives SIGTERM, not one that survives its own deadline.
setTimeout(() => {
  server.stop(true);
  process.exit(0);
}, parseMaxLifetimeMs()).unref();

if (process.env["STUB_IGNORE_SIGTERM"] === "1") {
  // Registering a no-op handler is required to actually ignore SIGTERM —
  // simply not registering any handler leaves Node's DEFAULT SIGTERM
  // action in effect, which still terminates the process. Only an
  // explicit handler that doesn't exit truly models a process that
  // survives SIGTERM (forcing callers to escalate to SIGKILL).
  process.on("SIGTERM", () => {});
} else {
  process.on("SIGTERM", () => {
    server.stop(true);
    process.exit(0);
  });
}
