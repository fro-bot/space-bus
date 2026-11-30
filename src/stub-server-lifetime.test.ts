/**
 * test/fixtures/stub-server.ts is spawned detached + unref'd by the managed
 * daemon (server.ts), so a test that is killed, or dies before its discovery
 * record carries an identity, can never stop it: the stub would run forever
 * under ppid 1. It therefore caps its own lifetime (STUB_MAX_LIFETIME_MS,
 * default 120 s) with an unref'd timer.
 */
import { afterEach, describe, expect, test } from "bun:test";
import { type ChildProcess, spawn } from "node:child_process";
import { dirname, join } from "node:path";
import { fileURLToPath } from "node:url";

const STUB = join(
  dirname(fileURLToPath(import.meta.url)),
  "..",
  "test",
  "fixtures",
  "stub-server.ts",
);

// Only children this file started; the afterEach reaps every one of them so a
// failing assertion cannot itself leak a stub.
const started: ChildProcess[] = [];

function startStub(env: Record<string, string>): ChildProcess {
  const child = spawn("bun", [STUB, "--port", "0"], {
    stdio: ["ignore", "ignore", "ignore"],
    env: { ...process.env, ...env },
  });
  started.push(child);
  return child;
}

afterEach(() => {
  for (const child of started.splice(0)) {
    if (child.exitCode === null && child.signalCode === null) {
      child.kill("SIGKILL");
    }
  }
});

function exitedWithin(child: ChildProcess, ms: number): Promise<boolean> {
  return new Promise((resolve) => {
    if (child.exitCode !== null || child.signalCode !== null) {
      resolve(true);
      return;
    }
    const timer = setTimeout(() => resolve(false), ms);
    child.once("exit", () => {
      clearTimeout(timer);
      resolve(true);
    });
  });
}

describe("stub-server: bounded lifetime", () => {
  test("exits on its own after STUB_MAX_LIFETIME_MS", async () => {
    const child = startStub({ STUB_MAX_LIFETIME_MS: "500" });
    expect(await exitedWithin(child, 3_000)).toBe(true);
    expect(child.exitCode).toBe(0);
  }, 10_000);

  test("an unparseable STUB_MAX_LIFETIME_MS falls back to the default instead of exiting at once", async () => {
    const child = startStub({ STUB_MAX_LIFETIME_MS: "not-a-number" });
    expect(await exitedWithin(child, 1_500)).toBe(false);
  }, 10_000);
});
