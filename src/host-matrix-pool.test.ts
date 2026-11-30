/**
 * `pool` (scripts/verify-host-matrix.ts) runs the matrix cells. Each cell owns
 * live hosts that its own `finally` tears down inside the shared work dir, and
 * main() now removes that work dir on the fatal path too. So a rejecting cell
 * must not let the pool settle while a sibling is still tearing down, or the
 * cleanup deletes the dir out from under it (and process.exit can cut the
 * teardown short, stranding the host).
 */
import { describe, expect, test } from "bun:test";
import {
  existsSync,
  mkdtempSync,
  realpathSync,
  rmSync,
  writeFileSync,
} from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pool } from "../scripts/verify-host-matrix";

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));

describe("pool: a failing cell drains its siblings before it settles", () => {
  test("cleanup after a rejecting cell runs only once the sibling has finished tearing down", async () => {
    const dir = realpathSync(
      mkdtempSync(join(tmpdir(), "space-bus-pool-test-")),
    );
    const events: string[] = [];
    const work = async (cell: string) => {
      events.push(`start ${cell}`);
      if (cell === "fails") throw new Error("evidence write failed");
      try {
        await sleep(60); // a live host that is still running
      } finally {
        // the sibling's teardown writes into the shared work dir
        events.push(existsSync(dir) ? `teardown ${cell}` : `LOST ${cell}`);
        if (existsSync(dir)) writeFileSync(join(dir, `${cell}.down`), "");
      }
    };

    try {
      await pool(["fails", "slow", "never-1", "never-2"], 2, work);
      throw new Error("pool should have rejected");
    } catch (e) {
      expect((e as Error).message).toBe("evidence write failed");
    } finally {
      events.push("cleanup");
      rmSync(dir, { recursive: true, force: true });
    }

    // the sibling finished its teardown before cleanup, and nothing new was
    // scheduled once a cell had failed
    expect(events).toEqual([
      "start fails",
      "start slow",
      "teardown slow",
      "cleanup",
    ]);
  });

  test("a clean run still runs every cell, `size` at a time", async () => {
    let active = 0;
    let peak = 0;
    const seen: number[] = [];
    await pool([1, 2, 3, 4, 5], 2, async (n) => {
      active++;
      peak = Math.max(peak, active);
      await sleep(5);
      seen.push(n);
      active--;
    });
    expect(seen.sort()).toEqual([1, 2, 3, 4, 5]);
    expect(peak).toBe(2);
  });

  test("when several cells fail, the first failure is the one reported", async () => {
    await expect(
      pool(["a", "b"], 2, async (cell) => {
        await sleep(cell === "a" ? 5 : 30);
        throw new Error(`cell ${cell}`);
      }),
    ).rejects.toThrow("cell a");
  });
});
