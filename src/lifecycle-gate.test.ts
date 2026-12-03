import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  mkdirSync,
  mkdtempSync,
  rmSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";

import {
  assertLifecycleAllowed,
  inspectLifecycleTarget,
  lifecycleRefusal,
} from "./lifecycle-gate";

// Pure-ish unit tests for the Node-only lifecycle guard: it reads ONE roster
// file (never discovery, never registration) and decides whether lifecycle
// verbs may touch the target.

const SECRET_PATH = "/run/secret-location/registration.json";

let dir: string;
let rosterPath: string;

function writeRoster(value: unknown): void {
  writeFileSync(
    rosterPath,
    typeof value === "string" ? value : JSON.stringify(value),
  );
}

beforeEach(() => {
  dir = mkdtempSync(join(tmpdir(), "space-bus-lifecycle-gate-"));
  rosterPath = join(dir, "spacebus.json");
});

afterEach(() => {
  rmSync(dir, { recursive: true, force: true });
});

describe("inspectLifecycleTarget", () => {
  test("a missing roster is open (deleted-v1 uninstall stays possible)", () => {
    expect(inspectLifecycleTarget(rosterPath)).toEqual({
      kind: "open",
      basis: "missing",
    });
  });

  test.each([
    ["a non-directory path component", "ENOTDIR"],
    ["a symlink loop", "ELOOP"],
    ["an over-long path", "ENAMETOOLONG"],
  ])(
    "a roster path that cannot be resolved (%s) is refused, not missing",
    (kind) => {
      let target = rosterPath;
      if (kind === "a non-directory path component") {
        writeFileSync(join(dir, "file"), "x");
        target = join(dir, "file", "spacebus.json");
      } else if (kind === "a symlink loop") {
        symlinkSync(join(dir, "b.json"), rosterPath);
        symlinkSync(rosterPath, join(dir, "b.json"));
      } else {
        target = join(dir, "x".repeat(5000), "spacebus.json");
      }
      const result = inspectLifecycleTarget(target);
      expect(result).toMatchObject({ kind: "refused", reason: "unreadable" });
      if (result.kind === "refused") expect(result.error).toContain(target);
    },
  );

  test("a dangling symlink alias is missing", () => {
    symlinkSync(join(dir, "gone.json"), rosterPath);
    expect(inspectLifecycleTarget(rosterPath)).toEqual({
      kind: "open",
      basis: "missing",
    });
  });

  test.each([
    [
      "external",
      { server: { baseUrl: "http://127.0.0.1:4096" }, projects: [] },
    ],
    ["managed", { server: { managed: {} }, projects: [] }],
    [
      "managed with unknown sibling keys (v1 leniency)",
      {
        server: { managed: {}, note: "x" },
        projects: [],
      },
    ],
    [
      "no server block at all (v1-invalid, not a designation)",
      { projects: [] },
    ],
    ["empty object", {}],
    ["a JSON array", []],
    ["a JSON scalar", 7],
  ])("v1 / non-designation roster is open: %s", (_name, roster) => {
    writeRoster(roster);
    expect(inspectLifecycleTarget(rosterPath)).toEqual({
      kind: "open",
      basis: "not-shared",
    });
  });

  test("a valid shared designation is refused as shared", () => {
    writeRoster({
      server: { shared: { registrationPath: SECRET_PATH } },
      projects: [],
    });
    expect(inspectLifecycleTarget(rosterPath)).toMatchObject({
      kind: "refused",
      reason: "shared",
    });
  });

  test.each([
    [
      "shared + baseUrl",
      {
        baseUrl: "http://127.0.0.1:1",
        shared: { registrationPath: SECRET_PATH },
      },
    ],
    [
      "shared + managed",
      { managed: {}, shared: { registrationPath: SECRET_PATH } },
    ],
    [
      "shared + unknown sibling",
      { shared: { registrationPath: SECRET_PATH }, extra: 1 },
    ],
    ["shared: null", { shared: null }],
    ["shared: {}", { shared: {} }],
    ["shared: string", { shared: "x" }],
    ["shared: array", { shared: [] }],
    [
      "relative registrationPath",
      { shared: { registrationPath: "relative.json" } },
    ],
    [
      "shared with extra designation key",
      { shared: { registrationPath: SECRET_PATH, url: "http://x" } },
    ],
  ])(
    "ambiguous or malformed designation is refused as ambiguous: %s",
    (_n, server) => {
      writeRoster({ server, projects: [] });
      expect(inspectLifecycleTarget(rosterPath)).toMatchObject({
        kind: "refused",
        reason: "ambiguous",
      });
    },
  );

  test("invalid JSON cannot prove the target is not v2: refused", () => {
    writeRoster("{ not json");
    expect(inspectLifecycleTarget(rosterPath)).toMatchObject({
      kind: "refused",
      reason: "invalid",
    });
  });

  test("an unreadable roster (directory in its place) is refused as unreadable", () => {
    mkdirSync(rosterPath);
    expect(inspectLifecycleTarget(rosterPath)).toMatchObject({
      kind: "refused",
      reason: "unreadable",
    });
  });

  test.skipIf(process.getuid?.() === 0)(
    "a permission-denied roster is refused as unreadable",
    () => {
      writeRoster({ server: { baseUrl: "http://127.0.0.1:1" } });
      chmodSync(rosterPath, 0o000);
      try {
        expect(inspectLifecycleTarget(rosterPath)).toMatchObject({
          kind: "refused",
          reason: "unreadable",
        });
      } finally {
        chmodSync(rosterPath, 0o600);
      }
    },
  );

  test("refusal text never echoes the registration path, a secret, or roster contents", () => {
    writeRoster({
      server: {
        shared: { registrationPath: SECRET_PATH },
        baseUrl: "http://user:hunter2@127.0.0.1:1",
      },
      projects: [],
    });
    const result = inspectLifecycleTarget(rosterPath);
    expect(result.kind).toBe("refused");
    if (result.kind !== "refused") return;
    expect(result.error).not.toContain(SECRET_PATH);
    expect(result.error).not.toContain("hunter2");
    expect(result.error).toContain(rosterPath);
  });
});

describe("lifecycleRefusal / assertLifecycleAllowed", () => {
  test("mutation mode refuses every refused kind; names the verb", () => {
    writeRoster("{ nope");
    const message = lifecycleRefusal(rosterPath, "stop");
    expect(message).toContain("stop");
    expect(() => assertLifecycleAllowed(rosterPath, "stop")).toThrow(/stop/);
  });

  test("mutation mode is null for missing and v1", () => {
    expect(lifecycleRefusal(rosterPath, "uninstall")).toBeNull();
    writeRoster({ server: { managed: {} }, projects: [] });
    expect(lifecycleRefusal(rosterPath, "install")).toBeNull();
    expect(() => assertLifecycleAllowed(rosterPath, "install")).not.toThrow();
  });

  test("read mode refuses only proven/ambiguous v2; unreadable or invalid stays readable", () => {
    writeRoster("{ nope");
    expect(lifecycleRefusal(rosterPath, "status", "read")).toBeNull();
    writeRoster({ server: { shared: { registrationPath: SECRET_PATH } } });
    expect(lifecycleRefusal(rosterPath, "status", "read")).not.toBeNull();
    writeRoster({ server: { shared: null } });
    expect(lifecycleRefusal(rosterPath, "status", "read")).not.toBeNull();
  });
});
