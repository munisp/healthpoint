/**
 * rpaCheckpointSweep.test.ts — wave p30 (R-3): the checkpoint expiry sweep
 * finally has a caller. Verifies the sweep function, the express handler,
 * and the in-process worker helper against an in-memory checkpoint queue.
 */
import { describe, it, expect, afterEach } from "vitest";
import { InMemoryCheckpointQueue, type CheckpointEventType, type CheckpointEntry } from "../idr/portal-rpa/checkpoint-queue";
import { setPortalRpaStoresForTests } from "../idr/portal-rpa/store";
import type { RunResult } from "../idr/portal-rpa/driver";
import { runRpaCheckpointSweep, rpaCheckpointSweepHandler } from "./rpaCheckpointSweep";

const T0 = 1_800_000_000_000; // fixed clock

function parkedRun(runId: string): RunResult {
  return {
    runId,
    submissionId: `sub-${runId}`,
    mode: "DRY_RUN",
    status: "CHECKPOINT_REQUIRED",
    checkpoint: { kind: "MFA", reason: "login.gov MFA challenge detected", stepId: "DASHBOARD" },
    resumeToken: `tok-${runId}`,
    evidence: [],
    filledFields: [],
    timeline: [],
    startedAt: new Date(T0).toISOString(),
  };
}

function makeQueue(ttlMs: number) {
  const events: Array<{ type: CheckpointEventType; entry: CheckpointEntry }> = [];
  let now = T0;
  const queue = new InMemoryCheckpointQueue({
    ttlMs,
    now: () => now,
    emit: (type, entry) => events.push({ type, entry }),
  });
  return {
    queue,
    events,
    advance: (ms: number) => { now += ms; },
  };
}

afterEach(() => {
  // Restore a throwaway in-memory queue so no test leaks a Postgres singleton.
  setPortalRpaStoresForTests({ checkpointQueue: new InMemoryCheckpointQueue() });
});

describe("rpa checkpoint sweep (R-3)", () => {
  it("sweepExpires marks only expired live checkpoints and emits rpa.checkpoint.expired", async () => {
    const { queue, events, advance } = makeQueue(60_000);
    await queue.enqueue(parkedRun("run-old"));
    await queue.enqueue(parkedRun("run-new"));
    setPortalRpaStoresForTests({ checkpointQueue: queue });

    advance(61_000); // run-old expired; run-new still within TTL? both enqueued at T0...
    const result = await runRpaCheckpointSweep();
    // Both were enqueued at T0 with the same TTL — both expire together.
    expect(result.expired).toBe(2);
    expect(events.filter((e) => e.type === "rpa.checkpoint.expired").length).toBe(2);

    const remaining = await queue.list();
    expect(remaining.length).toBe(0);
    // Swept entries are resolved AND expired — both flags needed to see them.
    const withResolved = await queue.list({ includeResolved: true, includeExpired: true });
    expect(withResolved.length).toBe(2);
    expect(withResolved.every((e) => e.resolvedAt)).toBe(true);
  });

  it("sweep is idempotent — a second pass expires nothing", async () => {
    const { queue, advance } = makeQueue(60_000);
    await queue.enqueue(parkedRun("run-x"));
    setPortalRpaStoresForTests({ checkpointQueue: queue });
    advance(120_000);
    expect((await runRpaCheckpointSweep()).expired).toBe(1);
    expect((await runRpaCheckpointSweep()).expired).toBe(0);
  });

  it("live checkpoints within TTL are untouched", async () => {
    const { queue } = makeQueue(30 * 60 * 1000);
    await queue.enqueue(parkedRun("run-live"));
    setPortalRpaStoresForTests({ checkpointQueue: queue });
    expect((await runRpaCheckpointSweep()).expired).toBe(0);
    expect((await queue.list()).length).toBe(1);
  });

  it("express handler returns ok + expired count", async () => {
    const { queue, advance } = makeQueue(1_000);
    await queue.enqueue(parkedRun("run-h"));
    setPortalRpaStoresForTests({ checkpointQueue: queue });
    advance(2_000);

    let statusCode = 0;
    let body: unknown;
    const res = {
      status(code: number) { statusCode = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    };
    await rpaCheckpointSweepHandler({} as never, res as never);
    expect(statusCode).toBe(0); // res.json without res.status → 200 path
    expect((body as { ok: boolean }).ok).toBe(true);
    expect((body as { expired: number }).expired).toBe(1);
    expect((body as { timestamp: string }).timestamp).toBeTruthy();
  });

  it("handler returns 500 when the queue throws", async () => {
    setPortalRpaStoresForTests({
      checkpointQueue: {
        enqueue: async () => { throw new Error("unused"); },
        list: async () => [],
        claim: async () => { throw new Error("unused"); },
        resolve: async () => { throw new Error("unused"); },
        sweepExpired: async () => { throw new Error("db down"); },
      },
    });
    let statusCode = 0;
    let body: unknown;
    const res = {
      status(code: number) { statusCode = code; return this; },
      json(payload: unknown) { body = payload; return this; },
    };
    await rpaCheckpointSweepHandler({} as never, res as never);
    expect(statusCode).toBe(500);
    expect((body as { error: string }).error).toContain("db down");
  });
});
