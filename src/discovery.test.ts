import { afterEach, beforeEach, describe, expect, spyOn, test } from "bun:test";
import * as fs from "node:fs";
import {
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  utimesSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  acquireLock,
  attachLive,
  captureIdentity,
  type DiscoveryFile,
  discoveryFilePath,
  inspectLive,
  isAlive,
  lockFilePath,
  readDiscovery,
  readLockFile,
  releaseLock,
  removeDiscoveryIfMatches,
  stateDirFor,
  verifyIdentity,
  writeDiscovery,
} from "./discovery";

let dir: string;
let rosterPath: string;

function makeDiscovery(overrides: Partial<DiscoveryFile> = {}): DiscoveryFile {
  return {
    port: 4096,
    pid: process.pid,
    identity: captureIdentity(process.pid) ?? "test-identity",
    password: "test-password",
    spawnConfig: { command: ["harness", "serve"] },
    baseUrl: "http://127.0.0.1:4096",
    ...overrides,
  };
}

describe("discovery", () => {
  beforeEach(() => {
    dir = mkdtempSync(join(tmpdir(), "space-bus-discovery-test-"));
    rosterPath = join(dir, "spacebus.json");
    writeFileSync(rosterPath, "{}");
  });

  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  test("writeDiscovery creates the state dir 0700 and the file 0600", () => {
    writeDiscovery(rosterPath, makeDiscovery());
    const stateDir = stateDirFor(rosterPath);
    const dirMode = statSync(stateDir).mode & 0o777;
    expect(dirMode).toBe(0o700);
    const fileMode = statSync(discoveryFilePath(rosterPath)).mode & 0o777;
    expect(fileMode).toBe(0o600);
  });

  test("readDiscovery round-trips a written file", () => {
    const data = makeDiscovery();
    writeDiscovery(rosterPath, data);
    expect(readDiscovery(rosterPath)).toEqual(data);
  });

  test("readDiscovery returns null when the file is absent", () => {
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("readDiscovery returns null when the file is corrupt", () => {
    writeDiscovery(rosterPath, makeDiscovery());
    writeFileSync(discoveryFilePath(rosterPath), "not json{{{");
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("readDiscovery round-trips a written file with rosterPath present", () => {
    const data = makeDiscovery({ rosterPath });
    writeDiscovery(rosterPath, data);
    expect(readDiscovery(rosterPath)).toEqual(data);
  });

  test("readDiscovery parses a pre-field discovery file (no rosterPath) — regression", () => {
    // Simulates a discovery file written before this field existed: no
    // rosterPath key at all, not merely undefined.
    const { rosterPath: _omit, ...preFieldData } = makeDiscovery();
    const dir2 = stateDirFor(rosterPath);
    mkdirSync(dir2, { recursive: true });
    writeFileSync(discoveryFilePath(rosterPath), JSON.stringify(preFieldData));

    const parsed = readDiscovery(rosterPath);
    expect(parsed).toEqual(preFieldData);
    expect(parsed?.rosterPath).toBeUndefined();
  });

  describe("attachLive refuses non-managed endpoints before returning credentials", () => {
    function seed(overrides: Partial<DiscoveryFile>): void {
      writeDiscovery(rosterPath, makeDiscovery(overrides));
    }

    test.each([
      ["http://127.0.0.1:4096", 4096],
      ["http://[::1]:5000", 5000],
      ["http://localhost:6001", 6001],
    ] as const)(
      "keeps attaching to %s and returns the recorded URL unchanged",
      (baseUrl, port) => {
        seed({ baseUrl, port });
        const live = attachLive(rosterPath);
        expect(live?.baseUrl).toBe(baseUrl);
        expect(live?.port).toBe(port);
        expect(live?.credentials.password).toBe("test-password");
      },
    );

    test.each([
      ["http://127.0.0.1:4096/", 4096, "http://127.0.0.1:4096"],
      ["http://LOCALHOST:6001/", 6001, "http://localhost:6001"],
      ["http://[::1]:5000/", 5000, "http://[::1]:5000"],
    ] as const)(
      "returns the CANONICAL origin for the accepted spelling %s",
      (baseUrl, port, canonical) => {
        seed({ baseUrl, port });
        expect(attachLive(rosterPath)?.baseUrl).toBe(canonical);
        expect(inspectLive(rosterPath)).toMatchObject({
          state: "live",
          endpoint: { baseUrl: canonical },
        });
        // the record on disk is not rewritten
        expect(
          JSON.parse(readFileSync(discoveryFilePath(rosterPath), "utf8"))
            .baseUrl,
        ).toBe(baseUrl);
      },
    );

    test.each([
      [
        "URL port differs from the recorded port",
        { baseUrl: "http://127.0.0.1:4097", port: 4096 },
      ],
      [
        "userinfo in the URL",
        { baseUrl: "http://u:p@127.0.0.1:4096", port: 4096 },
      ],
      ["https scheme", { baseUrl: "https://127.0.0.1:4096", port: 4096 }],
      [
        "path component",
        { baseUrl: "http://127.0.0.1:4096/other", port: 4096 },
      ],
      ["query component", { baseUrl: "http://127.0.0.1:4096?x=1", port: 4096 }],
      [
        "non-canonical host spelling",
        { baseUrl: "http://2130706433:4096", port: 4096 },
      ],
      ["non-loopback host", { baseUrl: "http://example.com:4096", port: 4096 }],
    ] as const)("returns null for %s", (_name, overrides) => {
      seed(overrides);
      expect(attachLive(rosterPath)).toBeNull();
      // A refused record is left alone (not deleted): only the pid check reaps.
      expect(readDiscovery(rosterPath)).not.toBeNull();
    });
  });

  test("attachLive still attaches against a pre-field discovery file — regression", () => {
    const { rosterPath: _omit, ...preFieldData } = makeDiscovery({
      baseUrl: "http://127.0.0.1:4096",
    });
    const dir2 = stateDirFor(rosterPath);
    mkdirSync(dir2, { recursive: true });
    writeFileSync(discoveryFilePath(rosterPath), JSON.stringify(preFieldData));

    const live = attachLive(rosterPath);
    expect(live).not.toBeNull();
    expect(live?.pid).toBe(preFieldData.pid);
  });

  test("readDiscovery returns null when the file fails schema validation", () => {
    writeDiscovery(rosterPath, makeDiscovery());
    writeFileSync(
      discoveryFilePath(rosterPath),
      JSON.stringify({ port: "not-a-number" }),
    );
    expect(readDiscovery(rosterPath)).toBeNull();
  });

  test("isAlive is true for the current process", () => {
    expect(isAlive(process.pid)).toBe(true);
  });

  test("isAlive is false for a definitely-dead pid", () => {
    // A very high pid unlikely to be assigned; also verify via ESRCH shape.
    const deadPid = 2_147_483_000;
    expect(isAlive(deadPid)).toBe(false);
  });

  test("verifyIdentity rejects a mismatched identity string (simulated recycled pid)", () => {
    expect(verifyIdentity(process.pid, "bogus-identity-string")).toBe(false);
  });

  test("verifyIdentity accepts the current process's real identity", () => {
    const identity = captureIdentity(process.pid);
    expect(identity).not.toBeNull();
    expect(verifyIdentity(process.pid, identity as string)).toBe(true);
  });

  test("verifyIdentity rejects a dead pid regardless of identity string", () => {
    expect(verifyIdentity(2_147_483_000, "anything")).toBe(false);
  });

  test("acquireLock succeeds when no lock exists, and releaseLock clears it", () => {
    const handle = acquireLock(rosterPath);
    expect(handle).not.toBeNull();
    const target = lockFilePath(rosterPath);
    expect(statSync(target).mode & 0o777).toBe(0o600);
    releaseLock(handle as NonNullable<typeof handle>);
    expect(existsSync(target)).toBe(false);
  });

  test("a second acquireLock returns null while the first is held by a live owner", () => {
    const first = acquireLock(rosterPath);
    expect(first).not.toBeNull();
    try {
      const second = acquireLock(rosterPath);
      expect(second).toBeNull();
    } finally {
      releaseLock(first as NonNullable<typeof first>);
    }
  });

  function startWaiter(path: string) {
    return Bun.spawn(
      [
        process.execPath,
        "-e",
        `import { acquireLock } from "./discovery.ts";
         console.log(acquireLock(process.env.ROSTER) ? "won" : "busy");`,
      ],
      {
        cwd: import.meta.dir,
        env: { ...process.env, PATH: path, ROSTER: rosterPath, BARRIER: dir },
        stdout: "pipe",
      },
    );
  }

  test("two waiters reclaiming the same stale lock cannot both win", async () => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true });
    writeFileSync(
      target,
      JSON.stringify({ pid: process.pid, startTime: "recycled", since: 0 }),
    );
    // Block only the child's lookup of the old owner, after it read the lock.
    writeFileSync(
      join(dir, "ps"),
      `#!/bin/sh
if [ "$2" = "${process.pid}" ]; then
  : > "$BARRIER/ready"
  while [ ! -e "$BARRIER/resume" ] && kill -0 ${process.pid} 2>/dev/null; do sleep 0.01; done
fi
exec /bin/ps "$@"
`,
      { mode: 0o700 },
    );
    const waiter = startWaiter(`${dir}:${process.env.PATH}`);
    let winner: ReturnType<typeof acquireLock> = null;
    try {
      const deadline = Date.now() + 3000;
      while (!existsSync(join(dir, "ready"))) {
        if (Date.now() > deadline) throw new Error("waiter did not reach ps");
        await Bun.sleep(10);
      }
      winner = acquireLock(rosterPath);
      expect(winner).not.toBeNull();
      const held = readFileSync(target, "utf8");
      writeFileSync(join(dir, "resume"), "");
      expect(await waiter.exited).toBe(0);
      expect(await new Response(waiter.stdout).text()).toBe("busy\n");
      expect(readFileSync(target, "utf8")).toBe(held);
    } finally {
      writeFileSync(join(dir, "resume"), "");
      await waiter.exited;
      if (winner) releaseLock(winner);
    }
  });

  test.each([
    JSON.stringify({ pid: 2_147_483_000, startTime: "gone", since: 0 }),
    "not json",
  ])("a concurrent reclaim protects the stale lock: %s", (body) => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true });
    writeFileSync(target, body);
    const old = new Date(Date.now() - 60_000);
    utimesSync(target, old, old);
    writeFileSync(`${target}.reclaim`, "other waiter");
    expect(acquireLock(rosterPath)).toBeNull();
    expect(readFileSync(target, "utf8")).toBe(body);
    expect(readFileSync(`${target}.reclaim`, "utf8")).toBe("other waiter");
  });

  test("a live owner with no recorded identity keeps its lock", () => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true });
    const body = JSON.stringify({ pid: process.pid, startTime: "", since: 0 });
    writeFileSync(target, body);
    expect(acquireLock(rosterPath)).toBeNull();
    expect(readFileSync(target, "utf8")).toBe(body);
  });

  test("a waiter without ps cannot steal a live owner's lock", async () => {
    const owner = acquireLock(rosterPath);
    if (!owner) throw new Error("expected to acquire lock");
    try {
      const waiter = startWaiter(dir);
      expect(await waiter.exited).toBe(0);
      expect(await new Response(waiter.stdout).text()).toBe("busy\n");
    } finally {
      releaseLock(owner);
    }
  });

  test("spawn lock I/O errors identify the operation and code without exposing the token", () => {
    let token = "";
    let path = "";
    let message = "";
    const spy = spyOn(fs, "linkSync").mockImplementation((source) => {
      path = String(source);
      token = readLockFile(path)?.token ?? "";
      throw Object.assign(new Error(`link failed: ${path} (${token})`), {
        code: "EIO",
        syscall: "link",
      });
    });
    try {
      acquireLock(rosterPath);
    } catch (err) {
      message = (err as Error).message;
    } finally {
      spy.mockRestore();
    }
    expect(token.length).toBeGreaterThan(0);
    expect(path.includes(token)).toBe(false);
    expect(message.includes(token)).toBe(false);
    expect(message.includes(path)).toBe(false);
    expect(message).toContain("link");
    expect(message).toContain("EIO");
    expect(fs.readdirSync(stateDirFor(rosterPath))).toEqual([]);
  });

  test("releasing an old handle preserves a later lock from the same process", () => {
    const first = acquireLock(rosterPath);
    if (!first) throw new Error("expected to acquire lock");
    releaseLock(first);
    const next = acquireLock(rosterPath);
    if (!next) throw new Error("expected to reacquire lock");
    try {
      releaseLock(first);
      expect(acquireLock(rosterPath)).toBeNull();
    } finally {
      releaseLock(next);
    }
  });

  test("a corrupt (empty) lock file older than the grace window is reclaimed rather than wedging forever", () => {
    // Simulate the winner-crashed-before-writeFileSync scenario: an
    // O_EXCL-created file that never got its JSON body written, well past
    // the corrupt-lock grace so it's treated as genuinely abandoned.
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true, mode: 0o700 });
    writeFileSync(target, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(target, old, old);
    const handle = acquireLock(rosterPath);
    expect(handle).not.toBeNull();
    releaseLock(handle as NonNullable<typeof handle>);
  });

  test("a corrupt (non-JSON) lock file older than the grace window is reclaimed rather than wedging forever", () => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true, mode: 0o700 });
    writeFileSync(target, "not json{{{");
    const old = new Date(Date.now() - 60_000);
    utimesSync(target, old, old);
    const handle = acquireLock(rosterPath);
    expect(handle).not.toBeNull();
    releaseLock(handle as NonNullable<typeof handle>);
  });

  test("attachLive accepts a bracketed IPv6 loopback baseUrl (http://[::1]:PORT)", () => {
    // VERIFIED: new URL("http://[::1]:3000").hostname === "[::1]" (with
    // brackets) on both node and bun — LOOPBACK_HOSTS must include the
    // bracketed form or IPv6 loopback discovery is wrongly rejected.
    writeDiscovery(rosterPath, makeDiscovery({ baseUrl: "http://[::1]:4096" }));
    expect(attachLive(rosterPath)).not.toBeNull();
  });

  test("a fresh empty lock file (mtime now) is NOT reclaimed", () => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true, mode: 0o700 });
    writeFileSync(target, "");
    // mtime defaults to "now" — within the corrupt-lock grace window, so a
    // contender must not be able to steal it from a possibly-live writer
    // that was preempted between O_EXCL create and writeFileSync.
    const handle = acquireLock(rosterPath);
    expect(handle).toBeNull();
  });

  test("an old empty lock file (mtime backdated past grace) IS reclaimed", () => {
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true, mode: 0o700 });
    writeFileSync(target, "");
    const old = new Date(Date.now() - 60_000);
    utimesSync(target, old, old);
    const handle = acquireLock(rosterPath);
    expect(handle).not.toBeNull();
    releaseLock(handle as NonNullable<typeof handle>);
  });

  test("a lock owned by a dead pid is reclaimed", () => {
    // Simulate a stale lock: dead pid + bogus identity written directly.
    const target = lockFilePath(rosterPath);
    mkdirSync(stateDirFor(rosterPath), { recursive: true, mode: 0o700 });
    writeFileSync(
      target,
      JSON.stringify({
        pid: 2_147_483_000,
        startTime: "bogus-identity",
        since: Date.now() - 60_000,
      }),
    );
    const handle = acquireLock(rosterPath);
    expect(handle).not.toBeNull();
    releaseLock(handle as NonNullable<typeof handle>);
  });

  // --- removeDiscoveryIfMatches (compare-and-delete) ------------------------

  test("removeDiscoveryIfMatches removes the file when pid+identity match", () => {
    const data = makeDiscovery();
    writeDiscovery(rosterPath, data);
    removeDiscoveryIfMatches(rosterPath, {
      pid: data.pid,
      identity: data.identity,
    });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("removeDiscoveryIfMatches leaves the file intact when identity differs (simulated respawn)", () => {
    const data = makeDiscovery();
    writeDiscovery(rosterPath, data);
    removeDiscoveryIfMatches(rosterPath, {
      pid: data.pid,
      identity: "some-other-fresh-identity",
    });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
    expect(readDiscovery(rosterPath)).toEqual(data);
  });

  test("removeDiscoveryIfMatches leaves the file intact when pid differs", () => {
    const data = makeDiscovery();
    writeDiscovery(rosterPath, data);
    removeDiscoveryIfMatches(rosterPath, {
      pid: 2_147_483_000,
      identity: data.identity,
    });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
    expect(readDiscovery(rosterPath)).toEqual(data);
  });

  test("removeDiscoveryIfMatches is a no-op and does not throw when no file is present", () => {
    expect(() =>
      removeDiscoveryIfMatches(rosterPath, {
        pid: process.pid,
        identity: "anything",
      }),
    ).not.toThrow();
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("removeDiscoveryIfMatches does not throw when the on-disk record is corrupt", () => {
    writeDiscovery(rosterPath, makeDiscovery());
    writeFileSync(discoveryFilePath(rosterPath), "not json{{{");
    expect(() =>
      removeDiscoveryIfMatches(rosterPath, {
        pid: process.pid,
        identity: "anything",
      }),
    ).not.toThrow();
  });

  // --- attachLive dead-pid cleanup (Unit 2) ---------------------------------

  test("attachLive removes the stale discovery file when identity verification fails (dead pid)", () => {
    writeDiscovery(
      rosterPath,
      makeDiscovery({ pid: 2_147_483_000, identity: "bogus-identity" }),
    );
    expect(attachLive(rosterPath)).toBeNull();
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(false);
  });

  test("attachLive leaves an alive+verified discovery record untouched", () => {
    writeDiscovery(rosterPath, makeDiscovery());
    const endpoint = attachLive(rosterPath);
    expect(endpoint).not.toBeNull();
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });

  test("removeDiscoveryIfMatches preserves a record whose identity differs from the stale expected key", () => {
    // Simulate: a stale dead-pid record was read, but by the time cleanup
    // runs the on-disk file has already been overwritten by a fresh
    // respawn with a different identity. We can't hit the exact race
    // window, but we can prove the underlying primitive protects a fresh
    // record even under attachLive's real read path by writing the fresh
    // record with an identity that differs from what a stale read would
    // have captured, then invoking removeDiscoveryIfMatches with the
    // stale key directly (the same call attachLive makes internally).
    const freshIdentity = captureIdentity(process.pid) ?? "fresh-identity";
    writeDiscovery(
      rosterPath,
      makeDiscovery({ pid: process.pid, identity: freshIdentity }),
    );
    removeDiscoveryIfMatches(rosterPath, {
      pid: process.pid,
      identity: "stale-identity-from-dead-record",
    });
    expect(existsSync(discoveryFilePath(rosterPath))).toBe(true);
  });
});
