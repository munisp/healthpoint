/**
 * routes.ts — tRPC surface for the CMS federal IDR portal RPA driver.
 *
 * Thin wrappers only: all fail-closed behavior lives in driver.ts /
 * config.ts / checkpoint-queue.ts. This router never returns credential
 * values or full sensitive field values; filledFields are already redacted
 * by the driver, and parked storage state / internal indices are stripped.
 *
 * TRUST BOUNDARY (wave p30, audit gap R-2 — SEAM CLOSED): clients NEVER
 * supply portal field content. `startRun` / `resumeRun` / `resolveCheckpoint`
 * take a `packageId` referencing a persisted submission package
 * (idr_submission_packages, package-store.ts) that was:
 *   1. built server-side by buildSubmissionPackage (45 CFR 149.510(b)
 *      completeness + NPI/TIN/date format validation),
 *   2. registered via `registerPackage` (owner-bound), and
 *   3. integrity-verified on every read (sha256 of canonicalJson — a
 *      tampered payload fails closed with PackageIntegrityError).
 * Runs require package.complete === true; an incomplete package is rejected
 * PRECONDITION_FAILED with the missing-element list.
 */
import { z } from "zod";
import { TRPCError } from "@trpc/server";
import { router, protectedProcedure } from "../../_core/trpc";
import {
  PORTAL_MAP_VERSION,
  countUnverifiedSelectors,
  loadPortalMap,
  PortalMapError,
} from "./config";
import {
  PortalRpaDriver,
  createEnvCredentialResolver,
  createStorageEvidenceSink,
  type RunInput,
  type RunResult,
} from "./driver";
import { type CheckpointEntry } from "./checkpoint-queue";
import {
  getPortalRpaRunStore,
  getPortalRpaCheckpointQueue,
  publishRunEvent,
} from "./store";
import {
  getSubmissionPackageStore,
  PackageIntegrityError,
  type StoredSubmissionPackage,
} from "./package-store";
import { buildSubmissionPackage } from "../submission-automation/package-builder";
import {
  recordRunOwner,
  getRunOwner,
  recordCheckpointOwner,
  getCheckpointOwner,
} from "./run-owners";

/** X4: only the run's owner (or an admin) may read/act on a run. */
async function assertRunAccess(ctx: { user: { id: string; role: string } }, runId: string): Promise<void> {
  if (ctx.user.role === "admin") return;
  const owner = await getRunOwner(runId);
  // Fail closed: unknown owner (e.g. pre-fix run) denies non-admin callers.
  if (!owner || owner !== ctx.user.id) {
    throw new TRPCError({ code: "FORBIDDEN", message: "You do not own this portal run" });
  }
}

async function entryVisibleTo(ctx: { user: { id: string; role: string } }, entry: CheckpointEntry): Promise<boolean> {
  if (ctx.user.role === "admin") return true;
  const owner = (await getCheckpointOwner(entry.checkpointId)) ?? (await getRunOwner(entry.runId));
  return owner === ctx.user.id;
}

/** Local admin procedure (same pattern as sibling route files; cannot import
 * the one in routers.ts due to circularity). */
const adminProcedure = protectedProcedure.use(async ({ ctx, next }) => {
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required" });
  }
  return next();
});

// --- Durable stores (Postgres-backed; see store.ts) -----------------------
// Module-scope in-memory singletons were replaced by lazy getters so runs and
// checkpoints survive process restarts.

let cachedDriver: PortalRpaDriver | null = null;
async function getDriver(): Promise<PortalRpaDriver> {
  if (cachedDriver) return cachedDriver;
  const portalMap = loadPortalMap(process.env as Parameters<typeof loadPortalMap>[0]); // throws (fail-closed) on mismatch
  const credentialResolver = await createEnvCredentialResolver();
  cachedDriver = new PortalRpaDriver({
    portalMap,
    credentialResolver,
    evidenceSink: createStorageEvidenceSink(),
    runStore: getPortalRpaRunStore(),
    pageFactory: (opts) =>
      import("./driver").then((m) => m.createPlaywrightPage(portalMap.baseUrl, opts)),
    onEvent: (e) => {
      console.info(`[portal-rpa] ${e.type} run=${e.runId} submission=${e.submissionId}`);
      publishRunEvent(e); // rpa.run.* via server/events/bus.ts → event_log
    },
  });
  return cachedDriver;
}

// Wave p30 (R-2): run inputs carry a packageId, never portal content. The
// portalFields map is loaded server-side from the persisted package.
const runInputSchema = z.object({
  submissionId: z.string().min(1).max(128),
  packageId: z.string().min(1).max(64),
  documents: z.array(z.string().max(2048)).max(100).optional(),
  credentialsRef: z.string().min(1).max(256),
  mode: z.enum(["DRY_RUN", "LIVE"]).default("DRY_RUN"),
});

/** Registration input mirrors submission-automation's disputeInputSchema
 * (kept local: that router's schema is not exported) plus the Phase 16
 * third-party representative block (45 CFR 149.510(b)(2)(ii)(A)(3)). */
const registerPackageInputSchema = z.object({
  submissionRef: z.string().min(1).max(128),
  disputeId: z.string().min(1).max(64).optional(),
  initiatingPartyName: z.string().max(255).optional(),
  initiatingPartyContactEmail: z.string().email().max(255).optional(),
  initiatingPartyContactPhone: z.string().max(64).optional(),
  initiatingPartyNpi: z.string().max(10).optional(),
  initiatingPartyTin: z.string().max(32).optional(),
  respondingPartyName: z.string().max(255).optional(),
  respondingPartyContactEmail: z.string().email().max(255).optional(),
  respondingPartyContactPhone: z.string().max(64).optional(),
  respondingPartyTin: z.string().max(32).optional(),
  claimNumber: z.string().max(128).optional(),
  serviceCode: z.string().max(32).optional(),
  dateOfService: z.string().max(32).optional(),
  billedCharge: z.number().nonnegative().optional(),
  qualifyingPaymentAmount: z.number().nonnegative().optional(),
  initialPlanPayment: z.number().nonnegative().optional(),
  openNegotiationInitiationDate: z.string().max(32).optional(),
  openNegotiationNoticeProofRef: z.string().max(512).optional(),
  certificationAttestedAt: z.string().max(64).optional(),
  certificationAttestorName: z.string().max(255).optional(),
  supportingDocuments: z.array(z.string().max(2048)).max(100).optional(),
  initiatingOffer: z.number().nonnegative().optional(),
  initiatingPartyType: z.enum(["provider", "facility", "oqp", "plan", "issuer"]).optional(),
  adminFeeAmount: z.number().nonnegative().optional(),
  cmsDisputeReferenceNumber: z.string().max(64).optional(),
  strictMode: z.boolean().optional(),
  representative: z.object({
    legalBusinessName: z.string().max(255).optional(),
    contactName: z.string().max(255).optional(),
    email: z.string().email().max(255).optional(),
    phone: z.string().max(64).optional(),
    mailingAddress: z.string().max(1024).optional(),
    attestationRef: z.string().max(2048).optional(),
    adminFeeDebtAccepted: z.boolean().optional(),
  }).optional(),
});

/**
 * Load a registered package for a run, enforcing ownership, integrity, and
 * completeness. Fail-closed at every step: unknown package → NOT_FOUND;
 * tampered payload → PackageIntegrityError (500, never runs the driver);
 * foreign package → FORBIDDEN; incomplete package → PRECONDITION_FAILED
 * with the missing-element list.
 */
async function loadPackageForRun(
  ctx: { user: { id: string; role: string } },
  packageId: string
): Promise<StoredSubmissionPackage> {
  let stored: StoredSubmissionPackage | undefined;
  try {
    stored = await getSubmissionPackageStore().get(packageId);
  } catch (err) {
    if (err instanceof PackageIntegrityError) {
      throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err.message });
    }
    throw err;
  }
  if (!stored) throw new TRPCError({ code: "NOT_FOUND", message: "Submission package not found" });
  if (ctx.user.role !== "admin") {
    // Fail closed: unknown owner (e.g. pre-fix package) denies non-admin callers.
    if (!stored.ownerUserId || stored.ownerUserId !== ctx.user.id) {
      throw new TRPCError({ code: "FORBIDDEN", message: "You do not own this submission package" });
    }
  }
  if (!stored.package.complete) {
    throw new TRPCError({
      code: "PRECONDITION_FAILED",
      message: `Submission package is incomplete — missing: ${stored.package.missing.join("; ")}`,
    });
  }
  return stored;
}

/** Strip anything that must never cross the API boundary. */
function publicRun(run: RunResult) {
  return {
    runId: run.runId,
    submissionId: run.submissionId,
    mode: run.mode,
    status: run.status,
    attestation: run.attestation,
    cmsDisputeReferenceNumber: run.cmsDisputeReferenceNumber,
    checkpoint: run.checkpoint,
    resumeToken: run.resumeToken,
    evidence: run.evidence,
    filledFields: run.filledFields, // values already "[REDACTED]" for sensitive keys
    timeline: run.timeline,
    startedAt: run.startedAt,
    completedAt: run.completedAt,
  };
}

export const portalRpaRouter = router({
  /** Register a submission package for portal automation. The package is
   * built and validated SERVER-SIDE (buildSubmissionPackage); the persisted,
   * hash-verified artifact is what startRun consumes. Returns the package id
   * plus the validation outcome (complete/missing/warnings). */
  registerPackage: protectedProcedure
    .input(registerPackageInputSchema)
    .mutation(async ({ input, ctx }) => {
      const { submissionRef, disputeId, ...disputeInput } = input;
      const pkg = buildSubmissionPackage(disputeInput);
      const stored = await getSubmissionPackageStore().save({
        submissionRef,
        disputeId,
        ownerUserId: ctx.user.id,
        package: pkg,
      });
      return {
        packageId: stored.packageId,
        contentHash: stored.contentHash,
        complete: pkg.complete,
        missing: pkg.missing,
        warnings: pkg.warnings,
        generatedAt: pkg.generatedAt,
      };
    }),

  /** Start a portal submission run (default DRY_RUN). Portal field content is
   * loaded server-side from the registered package — clients never supply it.
   * Checkpoints raised during the run are enqueued for human resolution. */
  startRun: protectedProcedure
    .input(runInputSchema)
    .mutation(async ({ input, ctx }) => {
      const stored = await loadPackageForRun(ctx, input.packageId);
      const driver = await getDriver();
      const { packageId: _pkg, ...rest } = input;
      const runInput: RunInput = { ...rest, portalFields: stored.package.portalFields, actorId: ctx.user.id };
      const result = await driver.runPortalSubmission(runInput);
      // X4: bind the run (and any parked checkpoint) to the calling user.
      recordRunOwner(result.runId, ctx.user.id);
      if (result.status === "CHECKPOINT_REQUIRED") {
        const entry = await getPortalRpaCheckpointQueue().enqueue(result);
        recordCheckpointOwner(entry.checkpointId, ctx.user.id);
      }
      return publicRun(result);
    }),

  getRun: protectedProcedure
    .input(z.object({ runId: z.string().min(1) }))
    .query(async ({ input, ctx }) => {
      const record = await getPortalRpaRunStore().get(input.runId);
      if (!record) throw new TRPCError({ code: "NOT_FOUND", message: "Run not found" });
      await assertRunAccess(ctx, input.runId);
      return publicRun(record);
    }),

  listCheckpoints: protectedProcedure.query(async ({ ctx }) => {
    // X4: callers only see checkpoints for their own runs; admins see all.
    const entries = await getPortalRpaCheckpointQueue().list();
    // entryVisibleTo is async (owner lookups hit the durable store) — a plain
    // .filter would treat the returned Promises as always-truthy and leak
    // every checkpoint; resolve visibility explicitly per entry.
    const visible = await Promise.all(entries.map((e) => entryVisibleTo(ctx, e)));
    return entries.filter((_, i) => visible[i]);
  }),

  /** Resolve a checkpoint (supply MFA code / human-completed flag) and
   * resume the run in one call. The MFA code is consumed in-memory and
   * never stored or returned. */
  resolveCheckpoint: protectedProcedure
    .input(runInputSchema.extend({
      checkpointId: z.string().min(1),
      mfaCode: z.string().min(1).max(64).optional(),
      humanCompleted: z.boolean().optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { checkpointId, mfaCode, humanCompleted, ...runInputRaw } = input;
      // X4: the checkpoint must belong to one of the caller's runs.
      const pending = await getPortalRpaCheckpointQueue().list({ includeResolved: true });
      const target = pending.find((e) => e.checkpointId === checkpointId);
      if (target && !(await entryVisibleTo(ctx, target))) {
        throw new TRPCError({ code: "FORBIDDEN", message: "You do not own this checkpoint" });
      }
      const entry = await getPortalRpaCheckpointQueue().resolve(checkpointId, { mfaCode, humanCompleted }).catch((err) => {
        throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : String(err) });
      });
      const stored = await loadPackageForRun(ctx, runInputRaw.packageId);
      const driver = await getDriver();
      const { packageId: _pkg, ...rest } = runInputRaw;
      const result = await driver.resumeRun(
        entry.resumeToken,
        { ...rest, portalFields: stored.package.portalFields, actorId: ctx.user.id },
        { mfaCode }
      );
      if (result.status === "CHECKPOINT_REQUIRED") {
        recordRunOwner(result.runId, ctx.user.id);
        const parked = await getPortalRpaCheckpointQueue().enqueue(result); // re-parked (e.g. CAPTCHA still present)
        recordCheckpointOwner(parked.checkpointId, ctx.user.id);
      }
      return publicRun(result);
    }),

  resumeRun: protectedProcedure
    .input(runInputSchema.extend({
      resumeToken: z.string().min(1),
      mfaCode: z.string().min(1).max(64).optional(),
    }))
    .mutation(async ({ input, ctx }) => {
      const { resumeToken, mfaCode, ...runInputRaw } = input;
      const stored = await loadPackageForRun(ctx, runInputRaw.packageId);
      const driver = await getDriver();
      const { packageId: _pkg, ...rest } = runInputRaw;
      try {
        const result = await driver.resumeRun(
          resumeToken,
          { ...rest, portalFields: stored.package.portalFields, actorId: ctx.user.id },
          { mfaCode }
        );
        recordRunOwner(result.runId, ctx.user.id);
        if (result.status === "CHECKPOINT_REQUIRED") {
          const parked = await getPortalRpaCheckpointQueue().enqueue(result);
          recordCheckpointOwner(parked.checkpointId, ctx.user.id);
        }
        return publicRun(result);
      } catch (err) {
        throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : String(err) });
      }
    }),

  /** Portal map metadata for operators: version + verification status. */
  portalMapInfo: adminProcedure.query(() => {
    try {
      const map = loadPortalMap(process.env as Parameters<typeof loadPortalMap>[0]);
      return {
        loaded: true as const,
        version: PORTAL_MAP_VERSION,
        baseUrl: map.baseUrl,
        stepCount: map.steps.length,
        stepIds: map.steps.map((s) => s.stepId),
        unverifiedSelectors: countUnverifiedSelectors(map),
        liveEnabled: process.env.RPA_LIVE_ENABLED === "true",
        tosAcknowledged: process.env.RPA_TOS_ACKNOWLEDGED === "true",
      };
    } catch (err) {
      if (err instanceof PortalMapError) {
        return { loaded: false as const, error: err.message, version: PORTAL_MAP_VERSION };
      }
      throw err;
    }
  }),

  /** Selector audit (wave p30, gap R-1): replay every portal-map selector
   * against recorded DOM fixtures under a real headless browser and report
   * per-selector resolution counts (exactly-one enforcement, checkpoint
   * presence/absence, confirmation-reference capture). The report is
   * honestly labeled: fixtures under RPA_FIXTURE_DIR are treated as recorded
   * captures; the bundled synthetic harness pages are labeled
   * `synthetic-recorded-fixtures` and livePortalValidated stays false until
   * a supervised dry-run validates against the real portal. */
  selectorAudit: adminProcedure.query(async () => {
    const map = loadPortalMap(process.env as Parameters<typeof loadPortalMap>[0]);
    const { runSelectorAudit } = await import("./selector-harness");
    try {
      return await runSelectorAudit(map, { fixtureDir: process.env.RPA_FIXTURE_DIR || undefined });
    } catch (err) {
      throw new TRPCError({
        code: "PRECONDITION_FAILED",
        message: err instanceof Error ? err.message : String(err),
      });
    }
  }),
});

export type PortalRpaRouter = typeof portalRpaRouter;
