/**
 * server/scheduled/rpaCheckpointSweep.ts
 * Wave p30 (CMS RPA robustness, gap R-3): scheduled expiry sweep for parked
 * portal-RPA checkpoints.
 *
 * PostgresCheckpointQueue.sweepExpired() marks every live checkpoint whose
 * TTL (default 30 min) has elapsed as resolved/expired and emits
 * rpa.checkpoint.expired per entry. Before this module nothing ever CALLED
 * it — expired checkpoints lingered as "awaiting human action" forever
 * (audit finding: monitoring 5/10).
 *
 * Two drivers, mirroring the retention-worker pattern:
 *   1. External cron: POST /api/scheduled/rpa-checkpoint-sweep behind
 *      scheduledAuth (mounted in server/_core/index.ts).
 *   2. In-process interval fallback: startRpaCheckpointSweepWorker(),
 *      env RPA_SWEEP_INTERVAL_MS (default 5 min; 0 disables — e.g. when an
 *      external cron drives the endpoint above).
 */

import { Request, Response } from "express";
import { getPortalRpaCheckpointQueue } from "../idr/portal-rpa/store";

/** Exported for tests (clock injection) and the journey. */
export async function runRpaCheckpointSweep(nowMs?: number): Promise<{ expired: number }> {
  const expired = await getPortalRpaCheckpointQueue().sweepExpired(nowMs);
  return { expired };
}

export async function rpaCheckpointSweepHandler(req: Request, res: Response) {
  try {
    const result = await runRpaCheckpointSweep();
    if (result.expired > 0) {
      console.info(`[rpa-checkpoint-sweep] expired ${result.expired} checkpoint(s)`);
    }
    return res.json({ ok: true, ...result, timestamp: new Date().toISOString() });
  } catch (err: unknown) {
    const message = err instanceof Error ? err.message : String(err);
    console.error("[rpa-checkpoint-sweep] Error:", message);
    return res.status(500).json({ error: message, timestamp: new Date().toISOString() });
  }
}

/** Start the in-process sweep interval. Returns a stop function. */
export function startRpaCheckpointSweepWorker(intervalMs = 5 * 60 * 1000): () => void {
  const timer = setInterval(() => {
    void runRpaCheckpointSweep().catch((err) =>
      console.warn("[rpa-checkpoint-sweep] sweep failed:", err instanceof Error ? err.message : String(err))
    );
  }, intervalMs);
  timer.unref?.();
  return () => clearInterval(timer);
}
