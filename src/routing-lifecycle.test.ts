/**
 * The v2 directory-routing verifier must funnel every outcome, a failed
 * sandbox self-test (exit 3) included, through one finalization: the summary
 * is written, then the owned work dir is removed. Before, a failed self-test
 * `return`ed from inside the try block, so neither happened.
 *
 * Host startup is stubbed: `flows` is a spy, the work dir is a real temp dir
 * carrying the work marker, and nothing here touches a sandbox or a host.
 */
import { afterEach, describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  readFileSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { basename, join } from "node:path";
import { ownsWorkDir, WORK_MARKER } from "../scripts/verify-host-matrix";
import {
  finalizeRouting,
  runRoutingLifecycle,
} from "../scripts/verify-v2-directory-routing";

const cleanup: string[] = [];
afterEach(() => {
  for (const d of cleanup.splice(0))
    rmSync(d, { recursive: true, force: true });
});

function fixture() {
  const work = realpathSync(
    mkdtempSync(join(tmpdir(), "space-bus-host-matrix-")),
  );
  writeFileSync(join(work, WORK_MARKER), "");
  // the summary lives outside the work dir, like .context/ does in production
  const evidence = mkdtempSync(join(tmpdir(), "space-bus-routing-evidence-"));
  cleanup.push(work, evidence);
  const summaryPath = join(evidence, "summary.json");
  return {
    work,
    summaryPath,
    readSummary: () => JSON.parse(readFileSync(summaryPath, "utf8")),
    finalize:
      (opts: {
        keep?: boolean;
        harnessBad?: boolean;
        routingBad?: boolean;
        routingRan?: number;
        failWrite?: boolean;
      }) =>
      (gate: "proven" | "not-proven") =>
        finalizeRouting({
          gate,
          harnessBad: opts.harnessBad ?? false,
          routingBad: opts.routingBad ?? false,
          routingRan: opts.routingRan ?? 3,
          keep: opts.keep ?? false,
          own: ownsWorkDir(work),
          workName: basename(work),
          writeSummary: (exit) => {
            if (opts.failWrite) throw new Error("ENOSPC");
            writeFileSync(summaryPath, JSON.stringify({ exit }));
          },
          removeWorkDir: () => rmSync(work, { recursive: true, force: true }),
          log: () => {},
        }),
  };
}

describe("a failed sandbox self-test", () => {
  test("skips host startup, writes an exit-3 summary, then removes the owned work dir", async () => {
    const f = fixture();
    const calls: string[] = [];
    const exit = await runRoutingLifecycle({
      selfTest: async () => {
        calls.push("selfTest");
        return false;
      },
      flows: async () => {
        calls.push("flows"); // host startup: must not run
      },
      onFatal: () => calls.push("fatal"),
      teardown: async () => {
        calls.push("teardown");
      },
      finalize: f.finalize({ harnessBad: true, routingRan: 0 }),
    });

    expect(exit).toBe(3);
    expect(calls).toEqual(["selfTest", "teardown"]);
    expect(f.readSummary()).toEqual({ exit: 3 });
    expect(existsSync(f.work)).toBe(false);
  });

  test("--keep still retains the dir and still returns 3", async () => {
    const f = fixture();
    const exit = await runRoutingLifecycle({
      selfTest: async () => false,
      flows: async () => {},
      onFatal: () => {},
      teardown: async () => {},
      finalize: f.finalize({ keep: true, harnessBad: true, routingRan: 0 }),
    });
    expect(exit).toBe(3);
    expect(f.readSummary()).toEqual({ exit: 3 });
    expect(existsSync(f.work)).toBe(true);
  });

  test("if the summary cannot be written the run is invalid (1) and the dir is kept", async () => {
    const f = fixture();
    const exit = await runRoutingLifecycle({
      selfTest: async () => false,
      flows: async () => {},
      onFatal: () => {},
      teardown: async () => {},
      finalize: f.finalize({
        failWrite: true,
        harnessBad: true,
        routingRan: 0,
      }),
    });
    expect(exit).toBe(1);
    expect(existsSync(f.summaryPath)).toBe(false);
    expect(existsSync(f.work)).toBe(true);
  });
});

describe("a proven sandbox", () => {
  test("runs the flows, then tears down, then finalizes: exit 0 and the owned dir removed", async () => {
    const f = fixture();
    const calls: string[] = [];
    const exit = await runRoutingLifecycle({
      selfTest: async () => true,
      flows: async () => {
        calls.push("flows");
      },
      onFatal: () => calls.push("fatal"),
      teardown: async () => {
        calls.push("teardown");
      },
      finalize: (gate) => {
        calls.push("finalize");
        return f.finalize({})(gate);
      },
    });
    expect(calls).toEqual(["flows", "teardown", "finalize"]);
    expect(exit).toBe(0);
    expect(existsSync(f.work)).toBe(false);
  });

  test("a flow that throws is recorded as fatal, teardown still runs, and the run is invalid (1)", async () => {
    const f = fixture();
    const calls: string[] = [];
    const exit = await runRoutingLifecycle({
      selfTest: async () => true,
      flows: async () => {
        throw new Error("host crashed");
      },
      onFatal: () => calls.push("fatal"),
      teardown: async () => {
        calls.push("teardown");
      },
      // the fatal check is a harness failure in the real script
      finalize: f.finalize({ harnessBad: true, routingRan: 1 }),
    });
    expect(calls).toEqual(["fatal", "teardown"]);
    expect(exit).toBe(1);
    expect(f.readSummary()).toEqual({ exit: 1 });
  });

  test("a routing finding is exit 2", async () => {
    const f = fixture();
    const exit = await runRoutingLifecycle({
      selfTest: async () => true,
      flows: async () => {},
      onFatal: () => {},
      teardown: async () => {},
      finalize: f.finalize({ routingBad: true }),
    });
    expect(exit).toBe(2);
  });
});
