import { afterEach, beforeEach, describe, expect, test } from "bun:test";
import {
  chmodSync,
  existsSync,
  mkdirSync,
  mkdtempSync,
  readFileSync,
  rmSync,
  statSync,
  symlinkSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import {
  isSharedManifest,
  manifestSchema,
  parseRosterManifest,
} from "./config";
import {
  captureIdentity,
  discoveryFilePath,
  removeDiscovery,
  writeDiscovery,
} from "./discovery";
import { readRegistry } from "./registry";
import {
  addProject,
  createRoster,
  editServer,
  removeProject,
  updateProject,
} from "./roster-edit";

// Each test gets its own fresh XDG_CONFIG_HOME (registry writes) in addition
// to test/setup.ts's suite-wide preload, plus its own scratch dir for
// roster files — same isolation pattern as registry.test.ts.
let perTestConfigHome: string;
let scratchDir: string;

beforeEach(() => {
  perTestConfigHome = mkdtempSync(
    join(tmpdir(), "space-bus-roster-edit-config-"),
  );
  process.env["XDG_CONFIG_HOME"] = perTestConfigHome;
  scratchDir = mkdtempSync(join(tmpdir(), "space-bus-roster-edit-scratch-"));
});

afterEach(() => {
  rmSync(perTestConfigHome, { recursive: true, force: true });
  rmSync(scratchDir, { recursive: true, force: true });
});

function rosterPathFor(): string {
  return join(scratchDir, "spacebus.json");
}

describe("roster-edit: createRoster", () => {
  test("happy path: writes a valid managed-mode file and registers it", () => {
    const path = rosterPathFor();
    const result = createRoster({ name: "alpha", rosterPath: path });
    expect(result).toEqual({ ok: true });

    const raw = readFileSync(path, "utf8");
    const parsed = manifestSchema.safeParse(JSON.parse(raw));
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.server.managed).toEqual({});
      expect(parsed.data.projects).toEqual([]);
    }

    const registry = readRegistry();
    expect(registry.ok).toBe(true);
    if (registry.ok) {
      expect(
        registry.registry.rosters.find((r) => r.name === "alpha"),
      ).toBeDefined();
    }
  });

  test("refuses to overwrite an existing file", () => {
    const path = rosterPathFor();
    writeFileSync(
      path,
      JSON.stringify({ server: { managed: {} }, projects: [] }),
    );
    const result = createRoster({ name: "beta", rosterPath: path });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("overwrite");
    }
  });

  test("registration collision (name already registered): preflight rejects BEFORE any write — no file created", () => {
    const firstPath = rosterPathFor();
    expect(createRoster({ name: "gamma", rosterPath: firstPath })).toEqual({
      ok: true,
    });

    const secondPath = join(scratchDir, "second-spacebus.json");
    const result = createRoster({ name: "gamma", rosterPath: secondPath });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("gamma");
    }
    // Preflight collision check runs before any write — the file must NOT
    // exist on disk.
    expect(existsSync(secondPath)).toBe(false);
  });
});

describe("roster-edit: createRoster mode + concurrency", () => {
  test("created file is mode 0644", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "modetest", rosterPath: path })).toEqual({
      ok: true,
    });
    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o644);
  });

  test("concurrent createRoster at the same path: exactly one wins, the other fails, file is valid", async () => {
    const path = rosterPathFor();
    const [a, b] = await Promise.all([
      Promise.resolve().then(() =>
        createRoster({ name: "race-a", rosterPath: path }),
      ),
      Promise.resolve().then(() =>
        createRoster({ name: "race-b", rosterPath: path }),
      ),
    ]);
    const results = [a, b];
    const oks = results.filter((r) => r.ok);
    const fails = results.filter((r) => !r.ok);
    expect(oks.length).toBe(1);
    expect(fails.length).toBe(1);

    const parsed = manifestSchema.safeParse(
      JSON.parse(readFileSync(path, "utf8")),
    );
    expect(parsed.success).toBe(true);
  });
});

describe("roster-edit: symlinked roster edit refusal", () => {
  test("editing a symlinked roster file is rejected, link and target left byte-identical", () => {
    const targetPath = rosterPathFor();
    expect(createRoster({ name: "symtarget", rosterPath: targetPath })).toEqual(
      { ok: true },
    );
    const linkPath = join(scratchDir, "spacebus-link.json");
    symlinkSync(targetPath, linkPath);

    const beforeTarget = readFileSync(targetPath);
    const beforeLinkResolved = readFileSync(linkPath); // via symlink, same bytes

    const result = addProject(linkPath, {
      name: "svc-a",
      path: "~/a",
      description: "A",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("symlink");
    }

    const afterTarget = readFileSync(targetPath);
    const afterLinkResolved = readFileSync(linkPath);
    expect(Buffer.compare(beforeTarget, afterTarget)).toBe(0);
    expect(Buffer.compare(beforeLinkResolved, afterLinkResolved)).toBe(0);
  });
});

describe("roster-edit: mode preservation on edit", () => {
  test("editing a 0600 roster file preserves 0600", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "modepreserve", rosterPath: path })).toEqual({
      ok: true,
    });
    chmodSync(path, 0o600);

    expect(
      addProject(path, { name: "svc-a", path: "~/a", description: "A" }),
    ).toEqual({ ok: true });

    const mode = statSync(path).mode & 0o777;
    expect(mode).toBe(0o600);
  });
});

describe("roster-edit: updateProject rename collision", () => {
  test("renaming a project to an already-existing name is rejected", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "renametest", rosterPath: path })).toEqual({
      ok: true,
    });
    expect(
      addProject(path, { name: "svc-a", path: "~/a", description: "A" }),
    ).toEqual({ ok: true });
    expect(
      addProject(path, { name: "svc-b", path: "~/b", description: "B" }),
    ).toEqual({ ok: true });

    const result = updateProject(path, "svc-a", { name: "svc-b" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("svc-b");
    }
  });

  test("hand-authored roster with duplicate project names is rejected by mutation validation", () => {
    const path = rosterPathFor();
    writeFileSync(
      path,
      JSON.stringify({
        server: { managed: {} },
        projects: [
          { name: "dup", path: "~/a", description: "A" },
          { name: "dup", path: "~/b", description: "B" },
        ],
      }),
    );
    const result = updateProject(path, "dup", { description: "changed" });
    expect(result.ok).toBe(false);
  });
});

describe("roster-edit: editServer live-daemon guard", () => {
  test("editServer is rejected when a live discovery record exists for the roster", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "livedaemon", rosterPath: path })).toEqual({
      ok: true,
    });

    const identity = captureIdentity(process.pid) ?? "";
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity,
      password: "test-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });

    const result = editServer(path, { baseUrl: "http://127.0.0.1:5000" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("stop");
    }

    removeDiscovery(path);
  });
});

describe("roster-edit: project round-trip", () => {
  test("addProject / updateProject / removeProject round-trip", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "delta", rosterPath: path })).toEqual({
      ok: true,
    });

    expect(
      addProject(path, {
        name: "svc-a",
        path: "~/code/svc-a",
        description: "Service A",
      }),
    ).toEqual({ ok: true });

    let manifest = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(manifest.projects).toEqual([
      { name: "svc-a", path: "~/code/svc-a", description: "Service A" },
    ]);

    expect(
      updateProject(path, "svc-a", { description: "Service A, updated" }),
    ).toEqual({ ok: true });
    manifest = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(manifest.projects[0]?.description).toBe("Service A, updated");

    expect(removeProject(path, "svc-a")).toEqual({ ok: true });
    manifest = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(manifest.projects).toEqual([]);
  });

  test("addProject duplicate name is rejected", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "epsilon", rosterPath: path })).toEqual({
      ok: true,
    });
    expect(
      addProject(path, { name: "svc-a", path: "~/a", description: "A" }),
    ).toEqual({ ok: true });

    const dup = addProject(path, {
      name: "svc-a",
      path: "~/b",
      description: "B",
    });
    expect(dup.ok).toBe(false);
    if (!dup.ok) expect(dup.error).toContain("svc-a");
  });

  test("removeProject unknown name lists known projects", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "zeta", rosterPath: path })).toEqual({
      ok: true,
    });
    expect(
      addProject(path, { name: "svc-a", path: "~/a", description: "A" }),
    ).toEqual({ ok: true });

    const result = removeProject(path, "svc-nonexistent");
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("svc-nonexistent");
      expect(result.error).toContain("svc-a");
    }
  });

  test("updateProject unknown name lists known projects", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "eta", rosterPath: path })).toEqual({
      ok: true,
    });
    const result = updateProject(path, "svc-nonexistent", {
      description: "x",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain("svc-nonexistent");
    }
  });

  test("removeProject leaving zero projects still produces a valid roster", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "theta", rosterPath: path })).toEqual({
      ok: true,
    });
    expect(
      addProject(path, { name: "only", path: "~/only", description: "Only" }),
    ).toEqual({ ok: true });
    expect(removeProject(path, "only")).toEqual({ ok: true });

    const manifest = manifestSchema.safeParse(
      JSON.parse(readFileSync(path, "utf8")),
    );
    expect(manifest.success).toBe(true);
    if (manifest.success) expect(manifest.data.projects).toEqual([]);
  });
});

describe("roster-edit: editServer", () => {
  test("managed -> baseUrl(loopback) -> managed round-trip", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "iota", rosterPath: path })).toEqual({
      ok: true,
    });

    expect(editServer(path, { baseUrl: "http://127.0.0.1:4096" })).toEqual({
      ok: true,
    });
    let manifest = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(manifest.server.baseUrl).toBe("http://127.0.0.1:4096");
    expect(manifest.server.managed).toBeUndefined();

    expect(editServer(path, { managed: {} })).toEqual({ ok: true });
    manifest = manifestSchema.parse(JSON.parse(readFileSync(path, "utf8")));
    expect(manifest.server.managed).toEqual({});
    expect(manifest.server.baseUrl).toBeUndefined();
  });

  test("non-loopback baseUrl is rejected AND the file is left byte-identical", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "kappa", rosterPath: path })).toEqual({
      ok: true,
    });
    const before = readFileSync(path);

    const result = editServer(path, {
      baseUrl: "http://evil.example:4096",
    });
    expect(result.ok).toBe(false);

    const after = readFileSync(path);
    expect(Buffer.compare(before, after)).toBe(0);
  });
});

describe("roster-edit: rejected baseUrl never reflects the URL", () => {
  // Fake sentinels only — never real credentials.
  const USERINFO = "fake-user:fake-pass-SENTINEL";
  const QUERY_TOKEN = "fake-query-token-SENTINEL";
  const FRAGMENT = "fake-fragment-SENTINEL";
  const leakyUrls = [
    `http://${USERINFO}@evil.example:4096/path?token=${QUERY_TOKEN}#${FRAGMENT}`,
    `https://${USERINFO}@evil.example/?token=${QUERY_TOKEN}#${FRAGMENT}`,
  ];
  const SENTINELS = [
    "fake-user",
    "fake-pass-SENTINEL",
    QUERY_TOKEN,
    FRAGMENT,
    "evil.example",
    "?token=",
  ];

  function expectNoLeak(error: string): void {
    for (const s of SENTINELS) expect(error).not.toContain(s);
    // Operator guidance is retained.
    expect(error).toContain("localhost");
    expect(error).toContain("refusing to send credentials off-machine");
  }

  for (const url of leakyUrls) {
    test(`editServer rejection omits the URL (${new URL(url).protocol})`, () => {
      const path = rosterPathFor();
      expect(createRoster({ name: "leak-edit", rosterPath: path }).ok).toBe(
        true,
      );
      const before = readFileSync(path);
      const result = editServer(path, { baseUrl: url });
      expect(result.ok).toBe(false);
      if (!result.ok) expectNoLeak(result.error);
      expect(Buffer.compare(before, readFileSync(path))).toBe(0);
    });

    test(`createRoster rejection omits the URL (${new URL(url).protocol})`, () => {
      const path = rosterPathFor();
      const result = createRoster({
        name: "leak-create",
        rosterPath: path,
        server: { baseUrl: url },
      });
      expect(result.ok).toBe(false);
      if (!result.ok) expectNoLeak(result.error);
      expect(existsSync(path)).toBe(false);
    });
  }

  test("schema-invalid baseUrl error does not echo the URL either", () => {
    const path = rosterPathFor();
    const bad = `http://${USERINFO}@:bad port?token=${QUERY_TOKEN}#${FRAGMENT}`;
    const result = createRoster({
      name: "leak-schema",
      rosterPath: path,
      server: { baseUrl: bad },
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      for (const s of [
        "fake-user",
        "fake-pass-SENTINEL",
        QUERY_TOKEN,
        FRAGMENT,
      ]) {
        expect(result.error).not.toContain(s);
      }
    }
  });
});

describe("roster-edit: error cases on the file itself", () => {
  test("edit on a missing roster file is ok:false with an actionable message", () => {
    const path = join(scratchDir, "does-not-exist.json");
    const result = addProject(path, {
      name: "svc-a",
      path: "~/a",
      description: "A",
    });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).toContain(path);
    }
  });

  test("edit on a schema-invalid roster file is ok:false and the file is untouched", () => {
    const path = rosterPathFor();
    const invalidContent = JSON.stringify({ nonsense: true });
    writeFileSync(path, invalidContent);

    const result = addProject(path, {
      name: "svc-a",
      path: "~/a",
      description: "A",
    });
    expect(result.ok).toBe(false);

    const after = readFileSync(path, "utf8");
    expect(after).toBe(invalidContent);
  });
});

describe("roster-edit: integration (F2 flow)", () => {
  test("createRoster + addProject twice + readRegistry + parse through manifestSchema", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "lambda", rosterPath: path })).toEqual({
      ok: true,
    });
    expect(
      addProject(path, { name: "svc-a", path: "~/a", description: "A" }),
    ).toEqual({ ok: true });
    expect(
      addProject(path, { name: "svc-b", path: "~/b", description: "B" }),
    ).toEqual({ ok: true });

    const registry = readRegistry();
    expect(registry.ok).toBe(true);
    if (registry.ok) {
      const entry = registry.registry.rosters.find((r) => r.name === "lambda");
      expect(entry).toBeDefined();
    }

    const parsed = manifestSchema.safeParse(
      JSON.parse(readFileSync(path, "utf8")),
    );
    expect(parsed.success).toBe(true);
    if (parsed.success) {
      expect(parsed.data.projects.map((p) => p.name).sort()).toEqual([
        "svc-a",
        "svc-b",
      ]);
    }
  });
});

// --- v2 shared designation (operator-only) ----------------------------------

describe("roster-edit: v2 shared designation", () => {
  const REG_PATH = "/var/run/opencode/reg.json";
  const V2_SERVER = { shared: { registrationPath: REG_PATH } };

  function writeV2(path: string, extra: Record<string, unknown> = {}): string {
    const doc = {
      server: V2_SERVER,
      projects: [{ name: "svc-a", path: "~/code/svc-a", description: "A" }],
      ...extra,
    };
    writeFileSync(path, JSON.stringify(doc, null, 2));
    return readFileSync(path, "utf8");
  }

  function staleDiscovery(path: string): string {
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity: "not-this-process",
      password: "stale-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });
    return readFileSync(discoveryFilePath(path), "utf8");
  }

  test("add/update/remove project on a v2 roster preserve the designation verbatim", () => {
    const path = rosterPathFor();
    writeV2(path);

    expect(
      addProject(path, {
        name: "svc-b",
        path: "~/code/svc-b",
        description: "B",
      }),
    ).toEqual({ ok: true });
    expect(updateProject(path, "svc-a", { description: "A2" })).toEqual({
      ok: true,
    });
    expect(updateProject(path, "svc-b", { name: "svc-c" })).toEqual({
      ok: true,
    });
    expect(removeProject(path, "svc-a")).toEqual({ ok: true });

    const written = JSON.parse(readFileSync(path, "utf8"));
    expect(written.server).toEqual(V2_SERVER);
    expect(written.projects).toEqual([
      { name: "svc-c", path: "~/code/svc-b", description: "B" },
    ]);
    const parsed = parseRosterManifest(written);
    expect(parsed.ok && isSharedManifest(parsed.manifest)).toBe(true);
  });

  test("project edits on a v2 roster never touch v1 discovery state and preserve the file mode", () => {
    const path = rosterPathFor();
    writeV2(path);
    chmodSync(path, 0o640);
    const record = staleDiscovery(path);
    try {
      expect(
        addProject(path, { name: "x", path: "~/x", description: "x" }),
      ).toEqual({ ok: true });
      expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(record);
      expect(statSync(path).mode & 0o777).toBe(0o640);
    } finally {
      removeDiscovery(path);
    }
  });

  test("a rejected project edit leaves a v2 roster byte-identical", () => {
    const path = rosterPathFor();
    const before = writeV2(path);
    expect(removeProject(path, "nope").ok).toBe(false);
    expect(
      addProject(path, { name: "svc-a", path: "~/dup", description: "dup" }).ok,
    ).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(before);
  });

  test("editServer refuses a v2 roster before probing discovery; file and discovery untouched", () => {
    const path = rosterPathFor();
    const before = writeV2(path);
    const record = staleDiscovery(path);
    try {
      for (const server of [
        { baseUrl: "http://127.0.0.1:5000" },
        { managed: {} },
      ]) {
        const result = editServer(path, server);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatch(/v2|shared/i);
      }
      expect(readFileSync(path, "utf8")).toBe(before);
      // inspectLive would have reaped this stale record had it run.
      expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(record);
    } finally {
      removeDiscovery(path);
    }
  });

  test("editServer cannot convert a v1 roster to v2 or smuggle `shared` in, before any discovery probe", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "to-v2", rosterPath: path })).toEqual({
      ok: true,
    });
    const before = readFileSync(path, "utf8");
    const record = staleDiscovery(path);
    try {
      for (const server of [
        V2_SERVER,
        { ...V2_SERVER, baseUrl: "http://127.0.0.1:5000" },
        { ...V2_SERVER, managed: {} },
        { baseUrl: "http://127.0.0.1:5000", shared: null },
      ]) {
        const result = editServer(path, server as never);
        expect(result.ok).toBe(false);
        if (!result.ok) expect(result.error).toMatch(/operator|shared|v2/i);
      }
      expect(readFileSync(path, "utf8")).toBe(before);
      expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(record);
    } finally {
      removeDiscovery(path);
    }
  });

  test("editServer on a malformed or mixed v2 file is refused before discovery probing", () => {
    const path = rosterPathFor();
    const mixed = JSON.stringify({
      server: { baseUrl: "http://127.0.0.1:4096", ...V2_SERVER },
      projects: [],
    });
    writeFileSync(path, mixed);
    const record = staleDiscovery(path);
    try {
      expect(editServer(path, { baseUrl: "http://127.0.0.1:5000" }).ok).toBe(
        false,
      );
      expect(readFileSync(path, "utf8")).toBe(mixed);
      expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(record);
    } finally {
      removeDiscovery(path);
    }
  });

  test("project edits refuse a mixed v2 roster without rewriting it", () => {
    const path = rosterPathFor();
    const mixed = JSON.stringify({
      server: { baseUrl: "http://127.0.0.1:4096", ...V2_SERVER },
      projects: [{ name: "a", path: "~/a", description: "a" }],
    });
    writeFileSync(path, mixed);
    expect(
      addProject(path, { name: "b", path: "~/b", description: "b" }).ok,
    ).toBe(false);
    expect(updateProject(path, "a", { description: "z" }).ok).toBe(false);
    expect(removeProject(path, "a").ok).toBe(false);
    expect(readFileSync(path, "utf8")).toBe(mixed);
  });

  test("createRoster refuses any server block carrying `shared`: no file, no registration", () => {
    for (const server of [
      V2_SERVER,
      { ...V2_SERVER, baseUrl: "http://127.0.0.1:5000" },
      { baseUrl: "http://127.0.0.1:5000", shared: {} },
    ]) {
      const path = join(scratchDir, `reject-${Math.random()}.json`);
      const result = createRoster({
        name: "nope",
        rosterPath: path,
        server: server as never,
      });
      expect(result.ok).toBe(false);
      expect(existsSync(path)).toBe(false);
    }
    const registry = readRegistry();
    expect(registry.ok && registry.registry.rosters.length).toBe(0);
  });
});

// --- editServer requires a readable, valid roster BEFORE any discovery access --
//
// inspectLive reaps a dead owner's discovery record, so editServer must prove
// the roster is a readable, valid v1 document first. A roster it cannot read
// or validate is refused with discovery state byte-identical.

describe("roster-edit: editServer preflight precedes discovery access", () => {
  const SECRET = "SECRET-TOKEN-do-not-echo";

  function seedStale(path: string): string {
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity: "not-this-process",
      password: "stale-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });
    return readFileSync(discoveryFilePath(path), "utf8");
  }

  function expectRefusedUntouched(
    path: string,
    record: string,
    fileBefore: string | undefined,
  ): void {
    const result = editServer(path, { baseUrl: "http://127.0.0.1:5000" });
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.error).not.toContain(SECRET);
      expect(result.error).not.toContain("stale-password");
    }
    // inspectLive would have reaped this stale record had it run.
    expect(existsSync(discoveryFilePath(path))).toBe(true);
    expect(readFileSync(discoveryFilePath(path), "utf8")).toBe(record);
    if (fileBefore !== undefined) {
      expect(readFileSync(path, "utf8")).toBe(fileBefore);
    }
  }

  test("malformed JSON: refused, roster and discovery byte-identical, no content echoed", () => {
    const path = rosterPathFor();
    const body = `{ "server": { "baseUrl": "${SECRET}" `;
    writeFileSync(path, body);
    const record = seedStale(path);
    try {
      expectRefusedUntouched(path, record, body);
    } finally {
      removeDiscovery(path);
    }
  });

  test("schema-invalid roster: refused, roster and discovery byte-identical", () => {
    for (const doc of [
      { server: {}, projects: [] },
      { server: { baseUrl: "http://127.0.0.1:4096" }, projects: "nope" },
      { server: { baseUrl: `http://${SECRET}.example.com` }, projects: [] },
      [],
    ]) {
      const path = join(scratchDir, `invalid-${Math.random()}.json`);
      const body = JSON.stringify(doc);
      writeFileSync(path, body);
      const record = seedStale(path);
      try {
        expectRefusedUntouched(path, record, body);
      } finally {
        removeDiscovery(path);
      }
    }
  });

  test("unreadable roster (permission denied): refused, discovery byte-identical", () => {
    if (process.getuid?.() === 0) return; // root ignores mode bits
    const path = rosterPathFor();
    const body = JSON.stringify({
      server: { managed: {} },
      projects: [],
    });
    writeFileSync(path, body);
    const record = seedStale(path);
    chmodSync(path, 0o000);
    try {
      expectRefusedUntouched(path, record, undefined);
    } finally {
      chmodSync(path, 0o644);
      removeDiscovery(path);
    }
    expect(readFileSync(path, "utf8")).toBe(body);
  });

  test("missing roster and directory-as-roster: refused, discovery byte-identical", () => {
    const missing = join(scratchDir, "missing.json");
    const missingRecord = seedStale(missing);
    const asDir = join(scratchDir, "dir.json");
    mkdirSync(asDir);
    const dirRecord = seedStale(asDir);
    try {
      expectRefusedUntouched(missing, missingRecord, undefined);
      expectRefusedUntouched(asDir, dirRecord, undefined);
    } finally {
      removeDiscovery(missing);
      removeDiscovery(asDir);
    }
  });

  test("symlinked roster: refused before discovery, link and target untouched", () => {
    const target = join(scratchDir, "target.json");
    const body = JSON.stringify({ server: { managed: {} }, projects: [] });
    writeFileSync(target, body);
    const link = join(scratchDir, "link.json");
    symlinkSync(target, link);
    const record = seedStale(link);
    try {
      expectRefusedUntouched(link, record, body);
    } finally {
      removeDiscovery(link);
    }
  });

  test("positive control: a readable, valid v1 roster proceeds; the stale record is reaped and the edit lands", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "v1-ctl", rosterPath: path })).toEqual({
      ok: true,
    });
    seedStale(path);
    try {
      expect(editServer(path, { baseUrl: "http://127.0.0.1:5000" })).toEqual({
        ok: true,
      });
      expect(existsSync(discoveryFilePath(path))).toBe(false);
      expect(JSON.parse(readFileSync(path, "utf8")).server).toEqual({
        baseUrl: "http://127.0.0.1:5000",
      });
    } finally {
      removeDiscovery(path);
    }
  });

  test("positive control: a live record on a valid v1 roster still blocks the edit", () => {
    const path = rosterPathFor();
    expect(createRoster({ name: "v1-live", rosterPath: path })).toEqual({
      ok: true,
    });
    writeDiscovery(path, {
      port: 4096,
      pid: process.pid,
      identity: captureIdentity(process.pid) ?? "",
      password: "live-password",
      spawnConfig: {},
      baseUrl: "http://127.0.0.1:4096",
      rosterPath: path,
    });
    try {
      const result = editServer(path, { baseUrl: "http://127.0.0.1:5000" });
      expect(result.ok).toBe(false);
      if (!result.ok) expect(result.error).toContain("stop");
    } finally {
      removeDiscovery(path);
    }
  });
});
