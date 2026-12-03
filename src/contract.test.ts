import { describe, expect, test } from "bun:test";
import { readFileSync } from "node:fs";
import { join } from "node:path";
import {
  busContextSchema,
  classifyServerBlock,
  discoveryManagedOrigin,
  hasSharedDesignation,
  managedBaseUrlOk,
  parseManagedOrigin,
  pendingQuestionEntrySchema,
  sessionSchema,
  sessionStateInfoSchema,
  sessionStateSchema,
  sessionStatusMapSchema,
  sharedRegistrationPathIssue,
  turnMessageSchema,
  vcsStatusEntrySchema,
} from "./contract";

describe("contract schemas", () => {
  test("sessionSchema parses a representative session", () => {
    const parsed = sessionSchema.parse({
      id: "ses_1",
      directory: "/tmp/proj",
      title: "hello",
    });
    expect(parsed).toEqual({
      id: "ses_1",
      directory: "/tmp/proj",
      title: "hello",
    });
  });

  test("sessionSchema passthrough preserves unknown fields", () => {
    const parsed = sessionSchema.parse({
      id: "ses_1",
      unknownField: "surprise",
    });
    expect((parsed as Record<string, unknown>)["unknownField"]).toBe(
      "surprise",
    );
  });

  test("sessionStatusMapSchema parses a representative status map", () => {
    const parsed = sessionStatusMapSchema.parse({
      ses_1: { type: "busy" },
      ses_2: { type: "idle", extra: "field" },
    });
    expect(parsed["ses_1"]?.type).toBe("busy");
    expect((parsed["ses_2"] as Record<string, unknown>)["extra"]).toBe("field");
  });

  test("sessionStateSchema accepts the 5 normalized states", () => {
    for (const s of [
      "running",
      "blocked",
      "complete",
      "failed",
      "not_found",
    ] as const) {
      expect(sessionStateSchema.parse(s)).toBe(s);
    }
  });

  test("sessionStateSchema rejects an unknown string", () => {
    expect(() => sessionStateSchema.parse("bogus")).toThrow();
  });

  test("sessionStateInfoSchema round-trips a full object", () => {
    const input = {
      sessionId: "ses_1",
      project: "alpha",
      state: "blocked" as const,
      resultAvailable: false,
      pendingQuestion: { preview: "Proceed?", options: ["Yes", "No"] },
    };
    expect(sessionStateInfoSchema.parse(input)).toEqual(input);
  });

  test("sessionStateInfoSchema round-trips an object without pendingQuestion", () => {
    const input = {
      sessionId: "ses_2",
      project: "beta",
      state: "complete" as const,
      resultAvailable: true,
    };
    expect(sessionStateInfoSchema.parse(input)).toEqual(input);
  });

  test("turnMessageSchema parses info.summary.diffs", () => {
    const parsed = turnMessageSchema.parse({
      info: {
        role: "user",
        summary: {
          diffs: [
            { file: "a.ts", additions: 1, deletions: 0, status: "modified" },
          ],
        },
      },
    });
    expect(parsed.info.summary?.diffs?.[0]?.file).toBe("a.ts");
  });

  test("turnMessageSchema passthrough preserves unknown fields on info", () => {
    const parsed = turnMessageSchema.parse({
      info: { role: "user", weirdField: 42 },
      extraTopLevel: true,
    });
    expect((parsed.info as Record<string, unknown>)["weirdField"]).toBe(42);
    expect((parsed as Record<string, unknown>)["extraTopLevel"]).toBe(true);
  });

  test("pendingQuestionEntrySchema parses questions/options", () => {
    const parsed = pendingQuestionEntrySchema.parse({
      id: "q_1",
      sessionID: "ses_1",
      questions: [
        {
          question: "Pick one",
          options: [{ label: "A" }, { label: "B", weight: 2 }],
        },
      ],
    });
    expect(parsed.questions?.[0]?.question).toBe("Pick one");
    expect(parsed.questions?.[0]?.options?.map((o) => o.label)).toEqual([
      "A",
      "B",
    ]);
    // passthrough on option objects
    expect(parsed.questions?.[0]?.options?.[1]).toHaveProperty("weight", 2);
  });

  test("vcsStatusEntrySchema parses a representative entry", () => {
    const parsed = vcsStatusEntrySchema.parse({
      file: "b.ts",
      additions: 3,
      deletions: 1,
      status: "modified",
    });
    expect(parsed).toEqual({
      file: "b.ts",
      additions: 3,
      deletions: 1,
      status: "modified",
    });
  });

  test("vcsStatusEntrySchema passthrough preserves unknown fields", () => {
    const parsed = vcsStatusEntrySchema.parse({
      file: "b.ts",
      additions: 3,
      deletions: 1,
      commitHash: "deadbeef",
    });
    expect((parsed as Record<string, unknown>)["commitHash"]).toBe("deadbeef");
  });
});

describe("contract module purity", () => {
  test("src/contract.ts imports only zod", () => {
    const source = readFileSync(join(import.meta.dir, "contract.ts"), "utf8");
    const importLines = source
      .split("\n")
      .filter((line) => /^\s*import\b/.test(line));
    expect(importLines.length).toBeGreaterThan(0);
    for (const line of importLines) {
      expect(line).toMatch(/from\s+["']zod["']/);
    }
  });
});

// Synthetic strings only: this validates the shape of a recorded endpoint, it
// never connects anywhere.
describe("managedBaseUrlOk", () => {
  test.each([
    ["http://127.0.0.1:4096", 4096],
    ["http://127.0.0.1:4096/", 4096],
    ["http://localhost:4096", 4096],
    ["http://LOCALHOST:4096", 4096],
    ["http://[::1]:4096", 4096],
    ["http://[::1]:4096/", 4096],
    ["http://127.0.0.1:80", 80],
    ["http://127.0.0.1", 80],
    ["http://127.0.0.1:65535", 65535],
  ] as const)(
    "accepts the legitimate loopback form %s (recorded port %d)",
    (url, port) => {
      expect(managedBaseUrlOk(url, port)).toBe(true);
      expect(managedBaseUrlOk(url)).toBe(true); // no recorded port: shape only
    },
  );

  test.each([
    ["not a url", 4096],
    ["", 4096],
    ["https://127.0.0.1:4096", 4096],
    ["ftp://127.0.0.1:4096", 4096],
    ["http://example.com:4096", 4096],
    ["http://127.0.0.1.example.com:4096", 4096],
    ["http://user:pass@127.0.0.1:4096", 4096],
    ["http://user@127.0.0.1:4096", 4096],
    ["http://127.0.0.1:4096@example.com", 4096],
    ["http://127.0.0.1:4096/session", 4096],
    ["http://127.0.0.1:4096/?x=1", 4096],
    ["http://127.0.0.1:4096?x=1", 4096],
    ["http://127.0.0.1:4096?", 4096],
    ["http://127.0.0.1:4096#frag", 4096],
    ["http://127.0.0.1:4096//", 4096],
    ["http://127.0.0.1:04096", 4096],
    ["http://127.1:4096", 4096],
    ["http://0x7f.1:4096", 4096],
    ["http://2130706433:4096", 4096],
    ["http://[0:0:0:0:0:0:0:1]:4096", 4096],
    ["http://127.0.0.1:0", 0],
  ] as const)(
    "rejects %p (recorded port %d): not a canonical managed origin",
    (url, port) => {
      expect(managedBaseUrlOk(url, port)).toBe(false);
    },
  );

  test("rejects a URL port that differs from the recorded port, in every form", () => {
    expect(managedBaseUrlOk("http://127.0.0.1:4096", 4097)).toBe(false);
    expect(managedBaseUrlOk("http://[::1]:4096", 1)).toBe(false);
    expect(managedBaseUrlOk("http://127.0.0.1", 4096)).toBe(false); // implicit :80
    expect(managedBaseUrlOk("http://127.0.0.1:80", 4096)).toBe(false);
  });
});

describe("parseManagedOrigin (canonical managed origin)", () => {
  test.each([
    ["http://127.0.0.1:4096", 4096, "http://127.0.0.1:4096"],
    ["http://127.0.0.1:4096/", 4096, "http://127.0.0.1:4096"],
    ["http://LOCALHOST:4096/", 4096, "http://localhost:4096"],
    ["http://localhost:6001", 6001, "http://localhost:6001"],
    ["http://[::1]:5000/", 5000, "http://[::1]:5000"],
    ["http://127.0.0.1", 80, "http://127.0.0.1:80"],
    ["http://127.0.0.1:80/", 80, "http://127.0.0.1:80"],
    ["http://127.0.0.1:65535", 65535, "http://127.0.0.1:65535"],
  ] as const)(
    "%s (port %d) => %s, built from the host literal and port, never the input",
    (input, port, canonical) => {
      expect(parseManagedOrigin(input, port)).toBe(canonical);
      expect(parseManagedOrigin(input)).toBe(canonical); // shape only
    },
  );

  test("the returned origin is always http://<allowed literal>:<numeric port>", () => {
    for (const url of [
      "http://127.0.0.1:4096/",
      "HTTP://LocalHost:4096",
      "http://[::1]:4096/",
    ]) {
      expect(parseManagedOrigin(url)).toMatch(
        /^http:\/\/(127\.0\.0\.1|localhost|\[::1\]):[1-9][0-9]{0,4}$/,
      );
    }
  });

  test.each([
    "not a url",
    "https://127.0.0.1:4096",
    "http://user:pw@127.0.0.1:4096",
    "http://127.0.0.1:4096/session",
    "http://127.0.0.1:4096?x=1",
    "http://127.0.0.1:4096//",
    "http://127.0.0.1:04096",
    "http://0x7f.1:4096",
    "http://[0:0:0:0:0:0:0:1]:4096",
    "http://example.com:4096",
    "http://127.0.0.1:0",
  ])("%p => null", (input) => {
    expect(parseManagedOrigin(input)).toBeNull();
  });

  test("a recorded-port mismatch is null", () => {
    expect(parseManagedOrigin("http://127.0.0.1:4096", 4097)).toBeNull();
    expect(parseManagedOrigin("http://127.0.0.1", 4096)).toBeNull();
  });

  test("managedBaseUrlOk stays the boolean view of the same parser", () => {
    for (const [url, port] of [
      ["http://127.0.0.1:4096/", 4096],
      ["http://[::1]:5000", 5000],
      ["http://127.0.0.1:4096/x", 4096],
      ["http://127.0.0.1:4097", 4096],
    ] as const) {
      expect(managedBaseUrlOk(url, port)).toBe(
        parseManagedOrigin(url, port) !== null,
      );
    }
  });

  test("discoveryManagedOrigin checks the RAW spelling before schema normalization", () => {
    expect(
      discoveryManagedOrigin({ baseUrl: "http://LOCALHOST:4096/" }, 4096),
    ).toBe("http://localhost:4096");
    for (const raw of [" http://127.0.0.1:4096", "http://127.0.0.1:4096\t"]) {
      expect(discoveryManagedOrigin({ baseUrl: raw }, 4096)).toBeNull();
    }
    expect(discoveryManagedOrigin(null, 4096)).toBeNull();
    expect(discoveryManagedOrigin({ baseUrl: 4096 }, 4096)).toBeNull();
  });
});

// --- v2 shared-service designation discriminator ----------------------------
//
// `classifyServerBlock` is the pure, browser-safe discriminator the lifecycle,
// attach and selection lanes share. It sees the RAW `server` value (before any
// zod strip) so a v2 designation can never be mistaken for, or silently
// downgraded to, a v1 block.

describe("classifyServerBlock (v1/v2 discriminator)", () => {
  const SHARED = { shared: { registrationPath: "/var/run/opencode/reg.json" } };

  test("v1 external and v1 managed classify by their single designator", () => {
    expect(classifyServerBlock({ baseUrl: "http://127.0.0.1:4096" })).toEqual({
      ok: true,
      kind: "external",
    });
    expect(classifyServerBlock({ managed: {} })).toEqual({
      ok: true,
      kind: "managed",
    });
  });

  test("v1 blocks keep their old leniency: unknown sibling keys do not reclassify", () => {
    expect(
      classifyServerBlock({ baseUrl: "http://127.0.0.1:4096", note: "x" }),
    ).toEqual({ ok: true, kind: "external" });
  });

  test("a pure v2 designation classifies as shared and echoes the path verbatim", () => {
    expect(classifyServerBlock(SHARED)).toEqual({
      ok: true,
      kind: "shared",
      registrationPath: "/var/run/opencode/reg.json",
    });
  });

  test("shared + baseUrl or managed is mixed and never classifies as v1", () => {
    for (const mixed of [
      { ...SHARED, baseUrl: "http://127.0.0.1:4096" },
      { ...SHARED, managed: {} },
      { ...SHARED, baseUrl: "http://127.0.0.1:4096", managed: {} },
    ]) {
      const result = classifyServerBlock(mixed);
      expect(result.ok).toBe(false);
    }
  });

  test("v2 blocks carry no other keys (no URL, secret or unknown field)", () => {
    for (const bad of [
      { ...SHARED, password: "hunter2" },
      { ...SHARED, extra: true },
      { shared: { registrationPath: "/a/b.json", password: "hunter2" } },
      { shared: { registrationPath: "/a/b.json", baseUrl: "http://x" } },
      { shared: { registrationPath: "/a/b.json", extra: 1 } },
    ]) {
      expect(classifyServerBlock(bad).ok).toBe(false);
    }
  });

  test("malformed v2 never falls through to v1", () => {
    for (const bad of [
      { shared: {} },
      { shared: null },
      { shared: "/a/b.json" },
      { shared: [] },
      { shared: true },
      { shared: { registrationPath: 7 } },
      { shared: { registrationPath: null } },
      { shared: { registrationPath: "" } },
    ]) {
      const result = classifyServerBlock(bad);
      expect(result.ok).toBe(false);
    }
  });

  test("neither, non-object and non-plain inputs are invalid", () => {
    for (const bad of [{}, null, undefined, "x", 3, [], [{ shared: {} }]]) {
      expect(classifyServerBlock(bad).ok).toBe(false);
    }
  });

  test("hasSharedDesignation only looks at an own, defined `shared` key", () => {
    expect(hasSharedDesignation(SHARED)).toBe(true);
    expect(hasSharedDesignation({ shared: null })).toBe(true);
    expect(hasSharedDesignation({ shared: {} })).toBe(true);
    expect(
      hasSharedDesignation({ baseUrl: "http://127.0.0.1:1", ...SHARED }),
    ).toBe(true);
    expect(hasSharedDesignation({ baseUrl: "http://127.0.0.1:1" })).toBe(false);
    expect(hasSharedDesignation({ shared: undefined })).toBe(false);
    expect(hasSharedDesignation(null)).toBe(false);
    expect(hasSharedDesignation("shared")).toBe(false);
    expect(hasSharedDesignation(Object.create({ shared: {} }))).toBe(false);
  });

  test("an inherited `shared` key is not a designation", () => {
    const inherited = Object.create({ shared: { registrationPath: "/a/b" } });
    inherited.baseUrl = "http://127.0.0.1:4096";
    expect(classifyServerBlock(inherited)).toEqual({
      ok: true,
      kind: "external",
    });
  });

  test("errors never echo the registrationPath or secret values", () => {
    const result = classifyServerBlock({
      shared: { registrationPath: "/a/b.json", password: "hunter2-SECRET" },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) expect(result.error).not.toContain("hunter2-SECRET");
    const urlish = classifyServerBlock({
      shared: { registrationPath: "http://user:SECRET@127.0.0.1:1/x" },
    });
    expect(urlish.ok).toBe(false);
    if (!urlish.ok) expect(urlish.error).not.toContain("SECRET");
  });
});

describe("sharedRegistrationPathIssue", () => {
  test("accepts absolute, canonical, file-shaped local paths", () => {
    for (const ok of [
      "/a",
      "/var/run/opencode/reg.json",
      "/Users/me/.local/state/opencode/service.json",
      "C:\\ProgramData\\opencode\\reg.json",
      "D:/opencode/reg.json",
    ]) {
      expect(sharedRegistrationPathIssue(ok)).toBeNull();
    }
  });

  test("rejects relative, home-relative, URL, UNC, non-canonical and control-character paths", () => {
    for (const bad of [
      "",
      "reg.json",
      "./reg.json",
      "../reg.json",
      "~/reg.json",
      "file:///var/run/reg.json",
      "http://127.0.0.1:4096/reg.json",
      "https://example.com/reg.json",
      "//host/share/reg.json",
      "\\\\host\\share\\reg.json",
      "/a/../b.json",
      "/a/./b.json",
      "/a/b/",
      "/",
      "/a\u0000b",
      "/a\nb",
      "/a//b.json",
      "/a/b?x=1://y",
    ]) {
      expect(sharedRegistrationPathIssue(bad)).not.toBeNull();
    }
  });
});

describe("BusContext stays v1-only", () => {
  const base = {
    roster: {
      server: { baseUrl: "http://127.0.0.1:4096" },
      projects: [],
    },
  };

  test("a v1 context still parses", () => {
    expect(busContextSchema.safeParse(base).success).toBe(true);
  });

  test("a v2 designation, alone or smuggled next to baseUrl, is rejected rather than stripped", () => {
    const shared = { registrationPath: "/var/run/opencode/reg.json" };
    for (const server of [
      { shared },
      { baseUrl: "http://127.0.0.1:4096", shared },
      { baseUrl: "http://127.0.0.1:4096", shared: null },
    ]) {
      expect(
        busContextSchema.safeParse({ roster: { server, projects: [] } })
          .success,
      ).toBe(false);
    }
  });
});
