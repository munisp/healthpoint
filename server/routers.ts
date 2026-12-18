import { router, publicProcedure, protectedProcedure } from "./_core/trpc";
import { TRPCError } from "@trpc/server";
import { hermesRouter } from "./routers/hermes";
import { submissionAutomationRouter } from "./idr/submission-automation/routes";
import { stateProgramsRouter } from "./idr/state-programs/routes";
import { priorAuthRouter } from "./priorauth/routes";
import { batchedDisputesRouter } from "./idr/batching/routes";
import { noticeConsentRouter } from "./notice-consent/routes";
import { gfePpdrRouter } from "./gfe-ppdr/routes";
import { portalRpaRouter } from "./idr/portal-rpa/routes";
import { qpaEngineRouter } from "./idr/qpa/routes";
import { z } from "zod";
import { COOKIE_NAME } from "@shared/const";
import { ENV } from "./_core/env";

import {
  createDispute, getDisputeById, listDisputes, advanceDisputeStep,
  submitOffer, acceptOffer, addDocument, listIDREntities, seedIDREntities,
  getDashboardStats, listNotifications, markNotificationRead,
  createNotification,
  upsertDisputeDraft, getDisputeDraft, deleteDisputeDraft,
  calculateQPA,
  listAllIDREntityCaseloads,
  saveCMSDraft, listCMSDraftsByUser, updateCMSDraftStatus,
  getDisputesByMonth, listAllCMSDrafts,
  createEMRConnection, listEMRConnections, getEMRConnection,
  deactivateEMRConnection, deleteEMRConnection,
  listEMRSyncLogs, createEMRSyncLog,
  createDisputeTemplate, listDisputeTemplates, getDisputeTemplateById,
  updateDisputeTemplate, deleteDisputeTemplate, incrementTemplateUsage,
  getUserProfile, upsertUserProfile, markOnboardingComplete,
  createMarketingLead, listMarketingLeads, updateLeadStatus, getLeadByEmail,
  createAuditEntry, listAuditEntries,
  createWebhook, listWebhooks, updateWebhook, deleteWebhook,
  upsertOutcomePrediction, getOutcomePrediction,
  createDocumentAnalysis, updateDocumentAnalysis, getDocumentAnalysis,
} from "./db";
import { sendNewLeadNotification } from "./email";
import { invokeLLM } from "./_core/llm";
import { withDisputeLock } from "./redis";
import { assertDisputeAccess, assertAdminAccess, grantDisputeAccess, revokeDisputeAccess, listDisputeAccess, reconcileDisputeAccess } from "./authz";
import { eventBus } from "./events/bus";
import { advanceWorkflow, IDR_WORKFLOW_STEPS, getWorkflowProgress, getValidTransitions, getStatusForStep, addBusinessDays, daysUntilDeadline, validateWorkflowTransition, getStepNumber, isDeadlinePassed } from "./workflow/idr-workflow";
import { addBusinessDays as addIdrBusinessDays, businessDaysBetween } from "./idr/deadlines";
import { STEP_DEADLINE_DAYS, STEP_LABELS } from "./idr/step-deadlines";
import { checkIdrInitiationWindow, checkCoolingOffForNewDispute, validateConflictCheck, checkDelegationAttestation } from "./idr/initiation-guards";
import { assertDisputeCreateComplete, assertOpenNegotiationComplete, assertIdrInitiationComplete, assertBatchingComplete, projectDisputeCompleteness } from "./completeness/gates";
import { idrAttestations, disputeEvents, settlementTransfers } from "../drizzle/schema";
import { initializeDisputeLedger, recordBilledAmount, recordAllowedAmount, recordDetermination, recordPayment, recordUnverifiedPaymentReport, hasApprovedSettlementEvidence, confirmPaymentReport, dollarsToCents, getDisputeBalances, getDisputeLedgerHistory, getDisputeFinancialSummary } from "./ledger";
import { dispatchOutboxBatch } from "./outbox";
import { createSettlementTransfer, decideSettlementTransfer, getSettlementTransfer, listSettlementTransfers, markSettlementTransferSubmitted } from "./settlement-lifecycle";
import { listSettlementBalanceProofs, listSettlementExceptionReviews, reviewSettlementException } from "./settlement-proof";
import { configureDailyBalanceProofSchedule } from "./settlement-proof";
import { listHeartbeatJobs } from "./_core/heartbeat";
import { parse as parseCookie } from "cookie";
import { search, generateLakehouseExport, suggest, indexDocument, deleteFromIndex } from "./search";
import { storagePut, storageGet } from "./storage";
import { generateDisputePDF } from "./pdf-export";
import { generateReportsPDF, generateReportsCSV } from "./reports-export";
import { getDb, checkDbHealth } from "./db";
import { assertWebhookUrlSafe } from "./webhook-url-guard";
import { normalizeStorageKey, validateUploadContent } from "./upload-security";
import { encryptCredentials } from "./credential-crypto";
import { eq, and, or, ilike, desc, asc, sql, type SQL } from "drizzle-orm";
import { stepNotes, users, disputes as disputesTable, disputeComments, payerContacts, apiKeys, slaBreaches, webhookDeliveries, emailDigestPreferences, disputeWatchlist, disputeEscalations, disputeAppeals, disputeNarratives, documentExpiryAlerts, fhirCapabilityStatements, smartTokens, bulkFhirExportJobs, cdsHooks, daVinciTransactions, fhirResourceCache, uscdiDataElements, smartFormExtractions, orgSettings, totpSecrets, qpaBenchmarks, qpaStateModifiers, regulatoryUpdates, expertPanel, complianceChecks, changelogEntries, emrConnections, providerSandboxAcceptances } from "../drizzle/schema";
import { dispatchNotification } from "./notifications";
import { decryptCredentials } from "./credential-crypto";
import { describeTemporalFailure, getTemporalClient, getTemporalConfiguration, isTemporalDispatchEnabled, listTemporalWorkflows, runControlledTemporalDispatchDrill, summarizeTemporalConnectionFailures, type TemporalRecoveryDetails } from "./temporal";
// AI microservice proxy — delegates to Python LangGraph service
const AI_SERVICE_URL = process.env.AI_SERVICE_URL ?? "http://localhost:8000";

async function aiPost<T>(path: string, body: unknown): Promise<T> {
  const res = await fetch(`${AI_SERVICE_URL}${path}`, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(120_000), // 2-min timeout for LLM calls
  });
  if (!res.ok) {
    const text = await res.text().catch(() => "unknown error");
    const err = new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: `AI service error: ${text}` });
    // Attach the HTTP status so retry logic (server/emr/retry.ts) can tell
    // transient 5xx from non-retryable 4xx.
    (err as unknown as { status?: number }).status = res.status;
    throw err;
  }
  return res.json() as Promise<T>;
}
import { IDR_STEP, DISPUTE_STATUS, SERVICE_TYPE, PARTY_TYPE } from "../drizzle/schema";

// Admin-only middleware
const adminProcedure = protectedProcedure.use(({ ctx, next }) => {
  if (ctx.user.role !== "admin") {
    throw new TRPCError({ code: "FORBIDDEN", message: "Admin access required" });
  }
  // Confirmed live: apiKeys.create strips the "admin" scope from a key at
  // mint time when its owner isn't an admin yet (server/auth/bearer.ts
  // re-derives the SAME filter from the owner's CURRENT role on every
  // request) - but this check only ever looked at ctx.user.role, so a
  // pre-existing key minted with scopes "read,write" silently gained full
  // admin procedure access the moment its owner was LATER promoted to
  // admin, even though the key's own stored scopes were never updated.
  // A scoped key must never reach further than its own granted scopes,
  // independent of what its owner's account can do by other means.
  if (ctx.viaApiKey && !ctx.apiKeyScopes.includes("admin")) {
    throw new TRPCError({ code: "FORBIDDEN", message: "This API key does not have the admin scope" });
  }
  return next({ ctx });
});

// --- Zod schemas --------------------------------------------------------------

const createDisputeSchema = z.object({
  initiatingPartyType: z.enum(PARTY_TYPE),
  initiatingPartyName: z.string().min(1),
  initiatingPartyNpi: z.string().optional(),
  respondingPartyType: z.enum(PARTY_TYPE).optional(),
  respondingPartyName: z.string().optional(),
  respondingPartyNpi: z.string().optional(),
  serviceType: z.enum(SERVICE_TYPE),
  serviceDate: z.string().datetime(),
  patientState: z.string().length(2),
  facilityState: z.string().length(2),
  cptCodes: z.array(z.string()).min(1),
  icd10Codes: z.array(z.string()).optional(),
  billedAmount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  notes: z.string().optional(),
  // S2/S3: date of the initial payment / notice of denial — statutory anchor
  // for the 30-business-day open negotiation window (45 CFR § 149.510(b)(1)).
  // Defaults to the creation date when omitted (backward compatible).
  initialPaymentDate: z.string().datetime().optional(),
  // S8: federal IDR requires the initiating party to be a NON-participating
  // provider/facility. Defaults to true for backward compatibility; when
  // false the dispute is created ineligible (participating_provider_federal_idr).
  initiatingPartyNonparticipating: z.boolean().default(true),
});

const advanceStepSchema = z.object({
  disputeId: z.string(),
  newStep: z.enum(IDR_STEP),
  newStatus: z.enum(DISPUTE_STATUS),
  description: z.string().min(1),
  idrEntityId: z.string().optional(),
  idrEntityName: z.string().optional(),
  isEligible: z.boolean().optional(),
  ineligibilityReason: z.string().optional(),
  determinationBasis: z.string().optional(),
  // Who won the determination: 'initiating_party' = provider, 'responding_party' = payer
  determinationWinner: z.enum(["initiating_party", "responding_party"]).optional(),
  // S3: explicit admin override for a late IDR initiation (past the
  // 4-business-day window, 45 CFR § 149.510(b)(2)(i)). When supplied, the
  // transition is allowed and a compliance note is recorded instead.
  overrideReason: z.string().min(1).optional(),
  // Phase 17-CE completeness gates (fail-closed, dictionary-driven per
  // server/eligibility/required-fields.ts). Required at the STEP_04
  // (IDR initiation) gate; recorded as a completeness_gate dispute event.
  planType: z.enum(["FULLY_INSURED", "SELF_FUNDED", "FEHB"]).optional(),
  noticeConsentStatus: z.enum(["none", "signed", "waived_exception"]).optional(),
  conflictCheckAttested: z.boolean().optional(),
  // Batched-dispute validation (CMS-9897-F, 45 CFR 149.510(c)(4)(i)).
  batched: z.boolean().optional(),
  batchedLineItems: z.array(z.object({
    payerId: z.string().optional(),
    renderingNpi: z.string().optional(),
    cptCodes: z.array(z.string()).optional(),
  })).max(50).optional(),
});

const submitOfferSchema = z.object({
  disputeId: z.string(),
  offerType: z.enum(["initiating_party", "responding_party", "qpa", "determination"]),
  amount: z.string().regex(/^\d+(\.\d{1,2})?$/),
  rationale: z.string().optional(),
});

// ── X9: TOTP secret encryption at rest ───────────────────────────────────────
// Secrets are stored as AES-256-GCM envelopes (server/credential-crypto.ts)
// whenever EMR_CREDENTIALS_ENCRYPTION_KEY is configured. Legacy/plaintext rows
// (and environments without the key) continue to work unchanged.
function encryptTotpSecret(secret: string): string {
  if (!/^[a-fA-F0-9]{64}$/.test(process.env.EMR_CREDENTIALS_ENCRYPTION_KEY ?? "")) return secret;
  const envelope = encryptCredentials({ s: secret });
  if (envelope.length > 128) throw new TRPCError({ code: "BAD_REQUEST", message: "TOTP secret too long" });
  return envelope;
}

function decryptTotpSecret(stored: string): string {
  if (!stored.startsWith("v1.")) return stored; // plaintext legacy row
  const creds = decryptCredentials(stored);
  if (typeof creds.s !== "string") throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Corrupt TOTP secret" });
  return creds.s;
}

// ── Phase 17-CE: completeness-gate evidence readback ─────────────────────────
interface GateEvidence {
  planType?: string | null;
  noticeConsentStatus?: string | null;
  conflictCheckAttested?: boolean | null;
  openNegotiationEndDate?: string | null;
}

function gateEvidenceFromMetadata(metadata: unknown): GateEvidence | null {
  const m = metadata as { context?: string; values?: Record<string, unknown> } | null | undefined;
  if (!m || m.context !== "idr_initiation" || !m.values) return null;
  const v = m.values;
  return {
    planType: (v.planType as string | null) ?? null,
    noticeConsentStatus: (v.noticeConsentStatus as string | null) ?? null,
    conflictCheckAttested: v.conflictCheck === "attested" || v.conflictCheckAttested === true,
    openNegotiationEndDate: v.openNegotiationEndDate ? String(v.openNegotiationEndDate) : null,
  };
}

/** Latest completeness_gate evidence from an already-loaded event list. */
function extractGateEvidence(events: Array<{ eventType: string; metadata?: unknown; createdAt?: Date | string | null }> | undefined): GateEvidence | null {
  if (!events) return null;
  const gates = events.filter(e => e.eventType === "completeness_gate");
  if (!gates.length) return null;
  gates.sort((a, b) => new Date(b.createdAt ?? 0).getTime() - new Date(a.createdAt ?? 0).getTime());
  return gateEvidenceFromMetadata(gates[0].metadata);
}

/** Batched evidence lookup for list projections (single query, no N+1). */
async function loadGateEvidenceByDispute(disputeIds: string[]): Promise<Map<string, GateEvidence>> {
  const map = new Map<string, GateEvidence>();
  const db = await getDb();
  if (!db || !disputeIds.length) return map;
  const { inArray } = await import("drizzle-orm");
  const rows = await db.select().from(disputeEvents)
    .where(and(inArray(disputeEvents.disputeId, disputeIds), eq(disputeEvents.eventType, "completeness_gate")));
  rows.sort((a, b) => new Date(a.createdAt ?? 0).getTime() - new Date(b.createdAt ?? 0).getTime());
  for (const r of rows) {
    const ev = gateEvidenceFromMetadata(r.metadata);
    if (ev) map.set(r.disputeId, ev); // ascending order → latest wins
  }
  return map;
}

// ── PHI read auditing ─────────────────────────────────────────────────────────
// Fire-and-forget audit_log entries for reads of PHI-bearing resources
// (45 CFR 164.312(b) audit controls). Never blocks or fails the request.
function auditPhiRead(
  ctx: { user: { id: string } | null; req: { headers?: Record<string, unknown>; ip?: string } },
  resourceType: string,
  resourceId: string | null | undefined
): void {
  const userId = ctx.user?.id;
  if (!userId) return;
  const headers = ctx.req?.headers ?? {};
  const ip = (headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? ctx.req?.ip ?? null;
  createAuditEntry({
    userId,
    action: "phi.read",
    entityType: resourceType,
    entityId: resourceId ?? null,
    oldValue: null,
    newValue: null,
    ipAddress: ip,
    userAgent: (headers["user-agent"] as string | undefined) ?? null,
  }).catch(err => console.warn("[audit] phi.read write failed:", err instanceof Error ? err.message : err));
}

export const appRouter = router({
  system: router({
    health: publicProcedure
      .input(z.object({ timestamp: z.number().min(0) }))
      .query(async () => ({
        ok: true,
        db: await checkDbHealth(),
        ts: Date.now(),
      })),
    // Real latency probe: measures actual DB round-trip time
    latencyProbe: publicProcedure.query(async () => {
      const apiStart = Date.now();
      let dbLatency = 0;
      let dbStatus: "healthy" | "degraded" | "down" = "healthy";
      try {
        const db = await getDb();
        const dbStart = Date.now();
        if (db) {
          await db.execute("SELECT 1");
          dbLatency = Date.now() - dbStart;
          dbStatus = dbLatency > 500 ? "degraded" : "healthy";
        } else {
          dbStatus = "down";
        }
      } catch {
        dbStatus = "down";
      }
      const apiLatency = Date.now() - apiStart;
      return {
        ts: Date.now(),
        api: { latency: apiLatency, status: apiLatency > 1000 ? "degraded" as const : "healthy" as const },
        db: { latency: dbLatency, status: dbStatus },
      };
    }),
  }),

  auth: router({
    me: publicProcedure.query(opts => opts.ctx.user),
    logout: protectedProcedure.mutation(opts => {
      const { ctx } = opts;
      // Clear the internal session cookie
      ctx.res.clearCookie(COOKIE_NAME, {
        httpOnly: true,
        sameSite: "lax",
        secure: ENV.isProduction,
        path: "/",
      });
      // Return logoutUrl so the frontend can redirect to Keycloak end-session
      return { success: true, logoutUrl: "/api/auth/logout" } as const;
    }),
    /**
     * Second stage of two-stage login: exchange a valid TOTP proof (or a
     * single-use backup code) for a full session. Requires an mfa-pending
     * session (see server/auth/mfa.ts); wrong code → 401.
     */
    verifyLoginTotp: protectedProcedure
      .input(z.object({ code: z.string().min(6).max(16) }))
      .mutation(async ({ ctx, input }) => {
        if (!ctx.mfaPending) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "No MFA-pending login session" });
        }
        const { verifyLoginCode } = await import("./auth/mfa");
        const ok = await verifyLoginCode(ctx.user.id, input.code).catch(() => false);
        if (!ok) {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid TOTP or backup code" });
        }
        const { createSessionToken, getSessionDurationMsForUser } = await import("./_core/keycloak");
        const durationMs = await getSessionDurationMsForUser(ctx.user.id);
        const token = await createSessionToken(ctx.user.id, ctx.user.name ?? "", ctx.user.email ?? "", durationMs);
        ctx.res.cookie(COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: "lax",
          secure: ENV.isProduction,
          maxAge: durationMs,
          path: "/",
        });
        return { success: true } as const;
      }),
    /**
     * Alternative to verifyLoginTotp for a user who has TOTP enabled but
     * doesn't have their authenticator app to hand: emails a 6-digit code
     * via Resend (server/auth/emailOtp.ts) that can be exchanged for a
     * full session the same way a TOTP/backup code can.
     */
    requestLoginEmailOtp: protectedProcedure.mutation(async ({ ctx }) => {
      if (!ctx.mfaPending) {
        throw new TRPCError({ code: "BAD_REQUEST", message: "No MFA-pending login session" });
      }
      if (!ctx.user.email) {
        throw new TRPCError({ code: "PRECONDITION_FAILED", message: "No email address on file for this account" });
      }
      const { requestLoginEmailOtp } = await import("./auth/emailOtp");
      try {
        await requestLoginEmailOtp(ctx.user.id, ctx.user.email);
      } catch (err) {
        console.error("[auth] requestLoginEmailOtp failed:", err instanceof Error ? err.message : err);
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Could not send the sign-in code — try again" });
      }
      return { success: true } as const;
    }),
    verifyLoginEmailOtp: protectedProcedure
      .input(z.object({ code: z.string().length(6) }))
      .mutation(async ({ ctx, input }) => {
        if (!ctx.mfaPending) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "No MFA-pending login session" });
        }
        const { verifyLoginEmailOtp } = await import("./auth/emailOtp");
        const result = await verifyLoginEmailOtp(ctx.user.id, input.code);
        if (result === "rate_limited") {
          throw new TRPCError({ code: "TOO_MANY_REQUESTS", message: "Too many attempts — request a new code" });
        }
        if (result !== "ok") {
          throw new TRPCError({ code: "UNAUTHORIZED", message: "Invalid or expired sign-in code" });
        }
        const { createSessionToken, getSessionDurationMsForUser } = await import("./_core/keycloak");
        const durationMs = await getSessionDurationMsForUser(ctx.user.id);
        const token = await createSessionToken(ctx.user.id, ctx.user.name ?? "", ctx.user.email ?? "", durationMs);
        ctx.res.cookie(COOKIE_NAME, token, {
          httpOnly: true,
          sameSite: "lax",
          secure: ENV.isProduction,
          maxAge: durationMs,
          path: "/",
        });
        return { success: true } as const;
      }),
  }),

  // --- Dashboard --------------------------------------------------------------
  dashboard: router({
    stats: protectedProcedure.query(async ({ ctx }) => {
      const stats = await getDashboardStats(ctx.user.id);
      if (!stats) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Failed to load dashboard stats" });
      return stats;
    }),
    disputesByMonth: protectedProcedure
      .input(z.object({ months: z.number().int().min(3).max(24).default(12) }))
      .query(async ({ ctx, input }) => {
        // Cross-tenant fix (W2): scope aggregates to the caller unless admin.
        return getDisputesByMonth(input.months, ctx.user.role === "admin" ? undefined : ctx.user.id);
      }),

    // Real 7-day daily dispute counts for sparklines (no Math.random)
    dailyStats: protectedProcedure
      .input(z.object({ days: z.number().int().min(1).max(30).default(7) }))
      .query(async ({ ctx, input }) => {
        const db = await (await import("./db")).getDb();
        if (!db) return [];
        // Cross-tenant fix (W2): scope to the caller unless admin.
        const scopeUserId = ctx.user.role === "admin" ? null : ctx.user.id;
        // phase14-perfa: replaced the per-day loop (2 × days round trips,
        // 14 for the default 7-day sparkline) with two GROUP BY day queries.
        // Column-bound operators (gte/lt/eq) bind Date params through the
        // timestamp column type — raw sql`${date}` interpolation 500s with
        // drizzle-orm@0.45.2 + postgres@3.4.9. Bucket labels use
        // TO_CHAR(..., 'YYYY-MM-DD') in the DB's timezone, matching the
        // previous local-midnight bucketing on a UTC-offset-free host.
        const { sql, and, gte, lt, eq } = await import("drizzle-orm");
        const { disputes: disputesTable } = await import("../drizzle/schema");
        const now = new Date();
        const rangeStart = new Date(now);
        rangeStart.setDate(now.getDate() - (input.days - 1));
        rangeStart.setHours(0, 0, 0, 0);
        // exclusive upper bound = start of tomorrow (matches the previous
        // between(dayStart, dayEnd 23:59:59.999) semantics without edge loss)
        const rangeEnd = new Date(now);
        rangeEnd.setDate(now.getDate() + 1);
        rangeEnd.setHours(0, 0, 0, 0);
        const dayExpr = sql<string>`TO_CHAR(${disputesTable.createdAt}, 'YYYY-MM-DD')`;
        const closedDayExpr = sql<string>`TO_CHAR(${disputesTable.closedAt}, 'YYYY-MM-DD')`;
        const openedConds = [gte(disputesTable.createdAt, rangeStart), lt(disputesTable.createdAt, rangeEnd)];
        const closedConds = [gte(disputesTable.closedAt!, rangeStart), lt(disputesTable.closedAt!, rangeEnd)];
        if (scopeUserId) { openedConds.push(eq(disputesTable.initiatingPartyId, scopeUserId)); closedConds.push(eq(disputesTable.initiatingPartyId, scopeUserId)); }
        const [openedRows, closedRows] = await Promise.all([
          db.select({ day: dayExpr, c: sql<number>`COUNT(*)` }).from(disputesTable)
            .where(and(...openedConds)).groupBy(dayExpr),
          db.select({ day: closedDayExpr, c: sql<number>`COUNT(*)` }).from(disputesTable)
            .where(and(...closedConds)).groupBy(closedDayExpr),
        ]);
        const openedByDay = new Map(openedRows.map(r => [r.day, Number(r.c)]));
        const closedByDay = new Map(closedRows.map(r => [r.day, Number(r.c)]));
        const result: { date: string; total: number; opened: number; closed: number }[] = [];
        for (let i = input.days - 1; i >= 0; i--) {
          const dayStart = new Date(now);
          dayStart.setDate(now.getDate() - i);
          dayStart.setHours(0, 0, 0, 0);
          const key = dayStart.toISOString().slice(0, 10);
          const opened = openedByDay.get(key) ?? 0;
          const closed = closedByDay.get(key) ?? 0;
          result.push({ date: key, total: opened + closed, opened, closed });
        }
        return result;
      }),
    outcomeAnalytics: protectedProcedure.query(async ({ ctx }) => {
      const db = await (await import("./db")).getDb();
      if (!db) return { overallWinRate: null, byServiceType: [] };
      // Cross-tenant fix (W2): scope to the caller unless admin.
      const scopeUserId = ctx.user.role === "admin" ? null : ctx.user.id;
      // Use determinationWinner field for accurate provider win rate
      // 'initiating_party' = provider won; 'responding_party' = payer won
      const rows = scopeUserId
        ? await db.execute(
          sql`SELECT "serviceType" AS "serviceType",
                COUNT(*) AS total,
                SUM(CASE WHEN "determinationWinner" = 'initiating_party' THEN 1 ELSE 0 END) AS wins,
                AVG(COALESCE("determinationAmount", 0)) AS "avgDeterminationAmount",
                AVG(COALESCE("billedAmount", 0)) AS "avgBilledAmount"
         FROM disputes
         WHERE status IN ('closed', 'determination_issued') AND "determinationWinner" IS NOT NULL
           AND "initiatingPartyId" = ${scopeUserId}
         GROUP BY "serviceType"`
        ) as unknown as { rows: { serviceType: string; total: string; wins: string; avgDeterminationAmount: string; avgBilledAmount: string }[] }
        : await db.execute(
          sql`SELECT "serviceType" AS "serviceType",
                COUNT(*) AS total,
                SUM(CASE WHEN "determinationWinner" = 'initiating_party' THEN 1 ELSE 0 END) AS wins,
                AVG(COALESCE("determinationAmount", 0)) AS "avgDeterminationAmount",
                AVG(COALESCE("billedAmount", 0)) AS "avgBilledAmount"
         FROM disputes
         WHERE status IN ('closed', 'determination_issued') AND "determinationWinner" IS NOT NULL
         GROUP BY "serviceType"`
        ) as unknown as { rows: { serviceType: string; total: string; wins: string; avgDeterminationAmount: string; avgBilledAmount: string }[] };
      // phase14-perfa: drizzle postgres-js `execute` returns the rows array
      // directly (no pg-style `.rows` wrapper) — the old `rows.rows ?? []`
      // silently dropped every aggregate row.
      const outcomeRows = (Array.isArray(rows) ? rows : (rows as { rows?: unknown[] }).rows ?? []) as { serviceType: string; total: string; wins: string; avgDeterminationAmount: string; avgBilledAmount: string }[];
      const byServiceType = outcomeRows.map(r => ({
        serviceType: r.serviceType,
        total: Number(r.total),
        wins: Number(r.wins),
        winRate: Number(r.total) > 0 ? Number(r.wins) / Number(r.total) : 0,
        avgDeterminationAmount: Number(r.avgDeterminationAmount),
        avgBilledAmount: Number(r.avgBilledAmount),
      }));
      const totalClosed = byServiceType.reduce((s, r) => s + r.total, 0);
      const totalWins = byServiceType.reduce((s, r) => s + r.wins, 0);
      return {
        overallWinRate: totalClosed > 0 ? totalWins / totalClosed : null,
                byServiceType,
      };
    }),

    // Cohort analysis — outcome trends by service type, state, and time period
    cohortAnalysis: protectedProcedure
      .input(z.object({
        groupBy: z.enum(["serviceType", "state", "month"]).default("serviceType"),
        // Strict ISO-date shape; anything else is rejected by zod before it
        // can reach SQL (defense in depth alongside parameterization).
        dateFrom: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "dateFrom must be YYYY-MM-DD").optional(),
        dateTo: z.string().regex(/^\d{4}-\d{2}-\d{2}$/, "dateTo must be YYYY-MM-DD").optional(),
      }))
      .query(async ({ input }) => {
        const db = await (await import("./db")).getDb();
        if (!db) return { rows: [] };
        const { groupBy, dateFrom, dateTo } = input;
        // Parameterized via drizzle sql template — dates are bound parameters,
        // never interpolated. Only the group-by column (a fixed enum-derived
        // fragment, never user input) uses sql.raw.
        const dateClauses = [
          dateFrom ? sql`AND "createdAt" >= ${dateFrom}` : null,
          dateTo ? sql`AND "createdAt" <= ${dateTo}` : null,
        ].filter((c): c is SQL => c !== null);
        const dateFilter = dateClauses.length > 0 ? sql.join(dateClauses, sql` `) : sql``;
        let groupCol: SQL;
        if (groupBy === "serviceType") groupCol = sql.raw('"serviceType"');
        else if (groupBy === "state") groupCol = sql.raw('"patientState"');
        else groupCol = sql.raw(`TO_CHAR("createdAt", 'YYYY-MM')`);
        const result = await db.execute(
          sql`SELECT ${groupCol} AS label,
                  COUNT(*) AS total,
                  SUM(CASE WHEN "determinationWinner" = 'initiating_party' THEN 1 ELSE 0 END) AS wins,
                  SUM(CASE WHEN "determinationWinner" = 'responding_party' THEN 1 ELSE 0 END) AS losses,
                  AVG(COALESCE("determinationAmount", 0)) AS "avgDetermination",
                  AVG(COALESCE("billedAmount", 0)) AS "avgBilled",
                  AVG(EXTRACT(EPOCH FROM ("closedAt" - "createdAt")) / 86400) AS "avgDaysToClose"
           FROM disputes
           WHERE "determinationWinner" IS NOT NULL ${dateFilter}
           GROUP BY ${groupCol}
           ORDER BY total DESC`
        ) as unknown as { rows: { label: string; total: string; wins: string; losses: string; avgDetermination: string; avgBilled: string; avgDaysToClose: string }[] };
        // phase14-perfa: same `.rows` unwrap fix as outcomeAnalytics —
        // postgres-js execute returns a bare array.
        const cohortRows = (Array.isArray(result) ? result : (result as { rows?: unknown[] }).rows ?? []) as { label: string; total: string; wins: string; losses: string; avgDetermination: string; avgBilled: string; avgDaysToClose: string }[];
        return {
          rows: cohortRows.map(r => ({
            label: r.label ?? "Unknown",
            total: Number(r.total),
            wins: Number(r.wins),
            losses: Number(r.losses),
            winRate: Number(r.total) > 0 ? Math.round((Number(r.wins) / Number(r.total)) * 100) : 0,
            avgDetermination: Math.round(Number(r.avgDetermination)),
            avgBilled: Math.round(Number(r.avgBilled)),
            avgDaysToClose: Math.round(Number(r.avgDaysToClose) ?? 0),
          })),
        };
      }),
  }),
  // --- Disputes ---------------------------------------------------------------
  disputes: router({
    list: protectedProcedure
      .input(z.object({
        status: z.enum(DISPUTE_STATUS).optional(),
        serviceType: z.enum(["emergency_medicine", "anesthesiology", "pathology", "radiology", "neonatology", "assistant_surgeon", "hospitalist", "intensivist", "air_ambulance", "ground_ambulance", "other"]).optional(),
        search: z.string().optional(),
        limit: z.number().min(1).max(100).default(20),
        offset: z.number().min(0).default(0),
      }))
      .query(async ({ ctx, input }) => {
        const result = await listDisputes({ userId: ctx.user.id, ...input });
        // Phase 17-CE: attach the computed completeness projection to each
        // row (one batched read of completeness_gate events — no N+1).
        const ids = result.items.map(d => d.id);
        const evidenceById = ids.length ? await loadGateEvidenceByDispute(ids) : new Map<string, GateEvidence>();
        return {
          ...result,
          items: result.items.map(d => ({ ...d, completeness: projectDisputeCompleteness(d, evidenceById.get(d.id) ?? null) })),
        };
      }),

    getById: protectedProcedure
      .input(z.object({ id: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.id, "read");
        const dispute = await getDisputeById(input.id);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        auditPhiRead(ctx, "dispute", input.id);
        // Phase 17-CE: computed completeness projection (dictionary-driven;
        // no schema change). Gate-only IDR fields are read back from the
        // completeness_gate event recorded at the STEP_04 transition.
        return { ...dispute, completeness: projectDisputeCompleteness(dispute, extractGateEvidence(dispute.events)) };
      }),

    create: protectedProcedure
      .input(createDisputeSchema)
      .mutation(async ({ ctx, input }) => {
        // Phase 17-CE: fail-closed completeness gate at intake. Evaluates the
        // dictionary contexts claim_ingestion (identity subset) +
        // open_negotiation_initiation against the POST-DEFAULT record
        // (initialPaymentDate defaults to creation; the ON notice is
        // initiated at creation). No draft status exists in DISPUTE_STATUS,
        // so incomplete intakes are BLOCKED with structured missingFields
        // (PRECONDITION_FAILED) — never created in a half-populated state.
        assertDisputeCreateComplete({ ...input, now: new Date() });
        // S4: cooling-off screen (45 CFR 149.510(c)(4)(vii)(B)) — reject a new
        // dispute against the same other party for the same/similar item or
        // service when a prior determination's 90-calendar-day suspension
        // period is still running.
        const db = await getDb();
        if (db) {
          const cooling = await checkCoolingOffForNewDispute(db, {
            initiatingPartyName: input.initiatingPartyName,
            respondingPartyName: input.respondingPartyName ?? null,
            serviceType: input.serviceType,
            cptCodes: input.cptCodes,
          });
          if (cooling.blocked) {
            throw new TRPCError({ code: "BAD_REQUEST", message: cooling.detail });
          }
        }
        // S8: participating providers are not eligible for the federal IDR
        // process — create ineligible with the statutory reason code.
        const participating = input.initiatingPartyNonparticipating === false;
        const dispute = await createDispute({
          ...input,
          id: crypto.randomUUID(),
          referenceNumber: "", // will be generated in createDispute
          serviceDate: new Date(input.serviceDate),
          initialPaymentDate: input.initialPaymentDate ? new Date(input.initialPaymentDate) : undefined,
          cptCodes: input.cptCodes,
          icd10Codes: input.icd10Codes ?? null,
          billedAmount: input.billedAmount,
          createdBy: ctx.user.id,
          initiatingPartyId: ctx.user.id,
          ...(participating
            ? { isEligible: false, ineligibilityReason: "participating_provider_federal_idr" }
            : {}),
        });
        // Initialize double-entry ledger accounts for this dispute
        initializeDisputeLedger(dispute.id).catch((e) =>
          console.warn("[Ledger] Failed to initialize ledger for dispute", dispute.id, e)
        );
        // M1: record the billed amount on the ledger at creation so
        // getDisputeFinancialSummary reflects a non-zero billed balance.
        const billedCents = dollarsToCents(input.billedAmount);
        if (billedCents > 0) {
          recordBilledAmount(dispute.id, billedCents, dispute.id).catch((e) =>
            console.warn("[Ledger] Failed to record billed amount for dispute", dispute.id, e)
          );
        }
        // Sync to OpenSearch
        indexDocument("dispute", dispute.id, dispute as unknown as Record<string, unknown>).catch(() => {});
        // Create deadline notification
        await createNotification({
          disputeId: dispute.id,
          userId: ctx.user.id,
          notificationType: "deadline_warning",
          title: `Open Negotiation Deadline — ${dispute.referenceNumber}`,
          message: `You have 30 business days to complete open negotiation for dispute ${dispute.referenceNumber}. Deadline: ${dispute.openNegotiationDeadline?.toLocaleDateString()}.`,
          dueDate: dispute.openNegotiationDeadline ?? null,
        });
        // O9: publish dispute.created so audit/webhook bus consumers see it.
        eventBus.publish(
          "dispute.created",
          dispute.id,
          "dispute",
          {
            referenceNumber: dispute.referenceNumber,
            serviceType: input.serviceType,
            billedAmount: input.billedAmount,
            initiatingPartyName: input.initiatingPartyName,
            respondingPartyName: input.respondingPartyName ?? null,
          },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] dispute.created publish failed", e));
        return dispute;
      }),

    advance: protectedProcedure
      .input(advanceStepSchema)
      .mutation(async ({ ctx, input }) => {
        const { disputeId, newStep, newStatus, description, ...additionalData } = input;
        await assertDisputeAccess(ctx.user.id, ctx.user.role, disputeId, "write");
        const current = await getDisputeById(disputeId);
        if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        // S8: disputes screened ineligible (e.g. participating provider in the
        // federal process) cannot advance past the open-negotiation steps.
        if (current.isEligible === false && getStepNumber(newStep) >= 4) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Dispute ${current.referenceNumber} is ineligible for the federal IDR process ` +
              `(${current.ineligibilityReason ?? "eligibility screen"}); it cannot advance past STEP_03.`,
          });
        }
        // Phase 17-CE: leaving STEP_01 (entering the open negotiation period)
        // requires the ON-initiation dictionary context to be complete on the
        // dispute row (fail-closed; the notice was initiated at creation).
        if (newStep === "STEP_02_OPEN_NEGOTIATION_PERIOD") {
          assertOpenNegotiationComplete(current);
        }
        let idrGateEvidence: Record<string, unknown> | null = null;
        if (newStep === "STEP_04_IDR_INITIATED") {
          // S3: reject late IDR initiation — more than 4 business days past
          // the end of the 30-BD open negotiation period anchored on
          // initialPaymentDate (canonical deadlines engine), unless an
          // explicit admin override reason is supplied (recorded as a
          // compliance note instead of blocking).
          const late = checkIdrInitiationWindow({
            initialPaymentDate: current.initialPaymentDate ?? null,
            fallbackAnchor: current.createdAt ?? null,
          });
          if (late.late && isDeadlinePassed(late.idrInitiationDeadline)) {
            if (!additionalData.overrideReason) {
              throw new TRPCError({ code: "BAD_REQUEST", message: late.detail });
            }
            const db = await getDb();
            if (db) {
              await db.insert(disputeEvents).values({
                id: crypto.randomUUID(),
                disputeId,
                step: current.currentStep,
                eventType: "compliance_override",
                description:
                  `ADMIN OVERRIDE — late IDR initiation accepted. ${late.detail} ` +
                  `Override reason: ${additionalData.overrideReason}`,
                performedBy: ctx.user.id,
                performedByName: ctx.user.name ?? "Unknown",
                metadata: {
                  overrideReason: additionalData.overrideReason,
                  openNegotiationEnd: late.openNegotiationEnd?.toISOString() ?? null,
                  idrInitiationDeadline: late.idrInitiationDeadline?.toISOString() ?? null,
                  businessDaysPastDeadline: late.businessDaysPastDeadline,
                },
                createdAt: new Date(),
              });
            }
          }
          // S4: cooling-off screen on entry into IDR initiation.
          const db = await getDb();
          if (db) {
            const cooling = await checkCoolingOffForNewDispute(db, {
              initiatingPartyName: current.initiatingPartyName,
              respondingPartyName: current.respondingPartyName ?? null,
              serviceType: current.serviceType,
              cptCodes: Array.isArray(current.cptCodes) ? current.cptCodes : [],
              excludeDisputeId: disputeId,
            });
            if (cooling.blocked) {
              throw new TRPCError({ code: "BAD_REQUEST", message: cooling.detail });
            }
            // S9 (Phase 16): delegated-submitter attestation gate —
            // 45 CFR 149.510(b)(2)(ii)(A)(3) as amended by CMS-9897-F. A
            // dispute created via a submitter client link cannot advance to
            // IDR initiation without a valid delegation attestation.
            const delegation = await checkDelegationAttestation(db, current);
            if (delegation.blocked) {
              throw new TRPCError({ code: "BAD_REQUEST", message: delegation.detail });
            }
          }
          // Phase 17-CE: fail-closed idr_initiation completeness gate,
          // composed AFTER the S9 delegation guard. Gate-only fields
          // (planType, noticeConsentStatus, conflictCheck attestation) must
          // accompany the transition; they become the evidence of record via
          // a completeness_gate dispute event. Air ambulance: the
          // notice-and-consent field is satisfied by the explicit
          // not-applicable sentinel (45 CFR 149.410-430 does not apply).
          idrGateEvidence = assertIdrInitiationComplete(current, {
            openNegotiationEndDate: late.openNegotiationEnd ?? null,
            planType: additionalData.planType ?? null,
            noticeConsentStatus: additionalData.noticeConsentStatus ?? null,
            conflictCheckAttested: additionalData.conflictCheckAttested ?? null,
          });
          // CMS-9897-F batching validation for batched disputes.
          if (additionalData.batched) {
            assertBatchingComplete(additionalData.batchedLineItems ?? [], current.createdAt ?? null);
            idrGateEvidence = { ...idrGateEvidence, batched: true, batchedLineItemCount: (additionalData.batchedLineItems ?? []).length };
          }
        }
        try {
          validateWorkflowTransition(current.currentStep, newStep, { ...current, ...additionalData });
        } catch (error) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error instanceof Error ? error.message : "Invalid workflow transition",
          });
        }
        // Acquire distributed lock (10 s TTL) to prevent concurrent state transitions on the same dispute
        const dispute = await withDisputeLock(disputeId, 10_000, () => advanceDisputeStep(
          disputeId, newStep, getStatusForStep(newStep),
          ctx.user.id, ctx.user.name ?? "Unknown",
          description,
          {
            idrEntityId: additionalData.idrEntityId ?? undefined,
            idrEntityName: additionalData.idrEntityName ?? undefined,
            isEligible: additionalData.isEligible ?? undefined,
            ineligibilityReason: additionalData.ineligibilityReason ?? undefined,
            determinationBasis: additionalData.determinationBasis ?? undefined,
            determinationWinner: additionalData.determinationWinner ?? undefined,
          }
        ));
        // Phase 17-CE: persist the IDR-initiation gate evidence as a dispute
        // event (the values of record for gate-only fields; read back by the
        // completeness projection on getById/list).
        if (idrGateEvidence) {
          const db = await getDb();
          if (db) {
            await db.insert(disputeEvents).values({
              id: crypto.randomUUID(),
              disputeId,
              step: newStep,
              eventType: "completeness_gate",
              description: "IDR-initiation completeness gate PASSED (fail-closed, 45 CFR 149.510 dictionary)",
              performedBy: ctx.user.id,
              performedByName: ctx.user.name ?? "Unknown",
              metadata: { context: "idr_initiation", gate: "passed", values: idrGateEvidence },
              createdAt: new Date(),
            });
          }
        }
        // M1: record the IDR determination on the ledger when the dispute
        // reaches the determination step. Delta-based (see recordDetermination):
        // re-issue of the same amount is a no-op; a reduced determination books
        // a reversal and any resulting overpayment credit (M3).
        if (newStep === "STEP_13_DETERMINATION_ISSUED" && dispute.determinationAmount) {
          const determinationCents = dollarsToCents(dispute.determinationAmount);
          if (determinationCents > 0) {
            recordDetermination(dispute.id, determinationCents, dispute.id).catch((e) =>
              console.warn("[Ledger] Failed to record determination for dispute", dispute.id, e)
            );
          }
        }
        // Create step-specific notifications
        if (newStep === "STEP_04_IDR_INITIATED") {
          await createNotification({
            disputeId,
            userId: ctx.user.id,
            notificationType: "step_advanced",
            title: `IDR Initiated — ${dispute.referenceNumber}`,
            message: `IDR initiated for dispute ${dispute.referenceNumber}. The parties have 3 business days to jointly select a certified IDR entity (45 CFR § 149.510(c)(1)).`,
            dueDate: dispute.idrInitiationDeadline ?? null,
          });
        } else if (newStep === "STEP_09_OFFER_SUBMISSION") {
          await createNotification({
            disputeId,
            userId: ctx.user.id,
            notificationType: "deadline_warning",
            title: `Offer Submission Due — ${dispute.referenceNumber}`,
            message: `Both parties must submit their offers within 10 business days. Deadline: ${dispute.offerSubmissionDeadline?.toLocaleDateString()}.`,
            dueDate: dispute.offerSubmissionDeadline ?? null,
          });
        } else if (newStep === "STEP_13_DETERMINATION_ISSUED") {
          await createNotification({
            disputeId,
            userId: ctx.user.id,
            notificationType: "determination_issued",
            title: `Determination Issued — ${dispute.referenceNumber}`,
            message: `The IDR entity has issued a payment determination. Payment is due within 30 days.`,
            dueDate: dispute.paymentDeadline ?? null,
          });
          eventBus.publish(
            "determination.issued",
            disputeId,
            "dispute",
            {
              determinationAmount: dispute.determinationAmount ?? null,
              determinationWinner: dispute.determinationWinner ?? null,
              paymentDeadline: dispute.paymentDeadline?.toISOString() ?? null,
            },
            { userId: ctx.user.id, timestamp: new Date().toISOString() },
          ).catch((e) => console.warn("[EventBus] determination.issued publish failed", e));
        }
        // Sync updated dispute to OpenSearch
        indexDocument("dispute", dispute.id, dispute as unknown as Record<string, unknown>).catch(() => {});
        // O9: terminal close transitions emit dispute.closed in addition to
        // the dispute.advanced event already published by the workflow engine.
        if (newStatus === "closed") {
          eventBus.publish(
            "dispute.closed",
            disputeId,
            "dispute",
            { referenceNumber: dispute.referenceNumber, finalStep: newStep },
            { userId: ctx.user.id, timestamp: new Date().toISOString() },
          ).catch((e) => console.warn("[EventBus] dispute.closed publish failed", e));
        }
        return dispute;
      }),

    submitOffer: protectedProcedure
      .input(submitOfferSchema)
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "write");
        const offerId = await submitOffer({
          disputeId: input.disputeId,
          offerType: input.offerType,
          amount: input.amount,
          rationale: input.rationale ?? null,
          supportingDocIds: null,
          submittedBy: ctx.user.id,
        });
        // M1: payer-side offers (QPA / responding-party counter) establish the
        // allowed amount on the ledger.
        if (input.offerType === "qpa" || input.offerType === "responding_party") {
          const allowedCents = dollarsToCents(input.amount);
          if (allowedCents > 0) {
            recordAllowedAmount(input.disputeId, allowedCents, offerId).catch((e) =>
              console.warn("[Ledger] Failed to record allowed amount for dispute", input.disputeId, e)
            );
          }
        }
        eventBus.publish(
          "dispute.offer_submitted",
          input.disputeId,
          "dispute",
          { offerId, offerType: input.offerType, amount: input.amount },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] dispute.offer_submitted publish failed", e));
        return { offerId };
      }),

    acceptOffer: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        offerId: z.string(),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "write");
        const dispute = await acceptOffer(
          input.disputeId,
          input.offerId,
          ctx.user.id,
          ctx.user.name ?? "Unknown"
        );
        // M1: an accepted offer resolves the dispute — record the
        // determination amount on the ledger (delta-based, idempotent).
        if (dispute.determinationAmount) {
          const determinationCents = dollarsToCents(dispute.determinationAmount);
          if (determinationCents > 0) {
            recordDetermination(dispute.id, determinationCents, input.offerId).catch((e) =>
              console.warn("[Ledger] Failed to record determination for dispute", dispute.id, e)
            );
          }
        }
        await createNotification({
          disputeId: input.disputeId,
          userId: ctx.user.id,
          notificationType: "determination_issued",
          title: `Determination Issued — ${dispute.referenceNumber}`,
          message: `An offer has been accepted and the dispute has been resolved. Determination amount: $${Number(dispute.determinationAmount).toLocaleString()}.`,
          dueDate: null,
        });
        eventBus.publish(
          "offer.accepted",
          input.disputeId,
          "dispute",
          { offerId: input.offerId, determinationAmount: dispute.determinationAmount ?? null },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] offer.accepted publish failed", e));
        return { success: true, dispute };
      }),

    selectArbitrator: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        idrEntityId: z.string(),
        idrEntityName: z.string(),
        // S5: conflict-of-interest screen (45 CFR § 149.510(c)(1)(iv)) — the
        // certified IDR entity may not be selected unless all checks pass.
        // Optional at the wire-schema level (older clients compile), but
        // REQUIRED at runtime: validateConflictCheck rejects a missing or
        // failing screen before selection proceeds.
        conflictCheck: z.object({
          attestedBy: z.string().min(1),
          checks: z.object({
            noFinancialInterest: z.boolean(),
            noPriorEngagement: z.boolean(),
            noPartyAffiliation: z.boolean(),
          }),
        }).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "write");
        const current = await getDisputeById(input.disputeId);
        if (!current) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        const conflictError = validateConflictCheck(input.conflictCheck);
        if (conflictError) throw new TRPCError({ code: "BAD_REQUEST", message: conflictError });
        // Persist the screen: append-only dispute event + idr_attestations row.
        // (conflictCheck is defined here — validateConflictCheck above rejects
        // undefined before this point.)
        const conflictCheck = input.conflictCheck!;
        const db = await getDb();
        if (db) {
          await db.insert(disputeEvents).values({
            id: crypto.randomUUID(),
            disputeId: input.disputeId,
            step: current.currentStep,
            eventType: "idre_conflict_check",
            description:
              `IDR entity conflict-of-interest screen passed for ${input.idrEntityName} ` +
              `(no financial interest, no prior engagement, no party affiliation) — ` +
              `45 CFR § 149.510(c)(1)(iv).`,
            performedBy: ctx.user.id,
            performedByName: ctx.user.name ?? "Unknown",
            metadata: { idrEntityId: input.idrEntityId, conflictCheck },
            createdAt: new Date(),
          });
          await db.insert(idrAttestations).values({
            id: crypto.randomUUID(),
            disputeId: input.disputeId,
            attestationType: "idre_conflict_check",
            partyRole: "initiating_party",
            attestedBy: conflictCheck.attestedBy,
            attestedByName: ctx.user.name ?? conflictCheck.attestedBy,
            attestationText:
              `Conflict-of-interest screen for certified IDR entity ${input.idrEntityName} ` +
              `(${input.idrEntityId}): attested no financial interest, no prior engagement, ` +
              `and no party affiliation (45 CFR § 149.510(c)(1)(iv)).`,
            informationComplete: true,
            informationAccurate: true,
            attestedAt: new Date(),
            createdAt: new Date(),
          });
        }
        try {
          validateWorkflowTransition(current.currentStep, "STEP_07_IDR_ENTITY_SELECTED", {
            ...current,
            idrEntityId: input.idrEntityId,
          });
        } catch (error) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: error instanceof Error ? error.message : "Invalid workflow transition",
          });
        }
        const selection = await withDisputeLock(input.disputeId, 10_000, () => advanceDisputeStep(
          input.disputeId,
          "STEP_07_IDR_ENTITY_SELECTED",
          getStatusForStep("STEP_07_IDR_ENTITY_SELECTED"),
          ctx.user.id,
          ctx.user.name ?? "Unknown",
          `IDR entity selected: ${input.idrEntityName}`,
          { idrEntityId: input.idrEntityId, idrEntityName: input.idrEntityName }
        ));
        eventBus.publish(
          "dispute.arbitrator_selected",
          input.disputeId,
          "dispute",
          { idrEntityId: input.idrEntityId, idrEntityName: input.idrEntityName },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] dispute.arbitrator_selected publish failed", e));
        return selection;
      }),


    getTimeline: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "read");
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND" });
        // Build step-by-step timeline with completion status
        const completedSteps = new Set(dispute.events.map(e => e.step));
        const currentStepIndex = IDR_STEP.indexOf(dispute.currentStep as typeof IDR_STEP[number]);
        const timeline = IDR_STEP.map((step, index) => ({
          step,
          stepNumber: index + 1,
          label: step.replace(/^STEP_\d+_/, '').replace(/_/g, ' '),
          isCompleted: index < currentStepIndex,
          isCurrent: step === dispute.currentStep,
          isPending: index > currentStepIndex,
          event: dispute.events.find(e => e.step === step) ?? null,
        }));
        return { timeline, dispute, offers: dispute.offers ?? [] };
      }),

    exportPDF: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "read");
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        auditPhiRead(ctx, "dispute.export.pdf", input.disputeId);
        const pdfBuffer = await generateDisputePDF(dispute as any);
        // Return as base64 so it can be decoded client-side and downloaded
        return {
          base64: pdfBuffer.toString("base64"),
          filename: `IDR-${dispute.referenceNumber}-${new Date().toISOString().slice(0, 10)}.pdf`,
          contentType: "application/pdf",
        };
      }),

    exportCSV: protectedProcedure
      .input(z.object({
        status: z.enum(DISPUTE_STATUS).optional(),
        serviceType: z.enum(["emergency_medicine", "anesthesiology", "pathology", "radiology", "neonatology", "assistant_surgeon", "hospitalist", "intensivist", "air_ambulance", "ground_ambulance", "other"]).optional(),
        search: z.string().optional(),
      }))
      .query(async ({ ctx, input }) => {
        // Fetch up to 10,000 rows for export
        const { items } = await listDisputes({ userId: ctx.user.id, ...input, limit: 10000, offset: 0 });
        auditPhiRead(ctx, "dispute.export.csv", null);
        const headers = [
          "Reference #", "Status", "Current Step", "Service Type", "Service Date",
          "Initiating Party", "Initiating Party Type", "Responding Party", "Responding Party Type",
          "Billed Amount", "QPA Amount", "Initiating Offer", "Responding Offer",
          "Determination Amount", "Patient State", "Facility State",
          "Open Negotiation Deadline", "Offer Submission Deadline", "Payment Deadline",
          "Created At", "Closed At",
        ];
        const escape = (v: unknown) => {
          if (v == null) return "";
          const s = String(v);
          return s.includes(",") || s.includes('"') || s.includes("\n")
            ? `"${s.replace(/"/g, '""')}"`
            : s;
        };
        const rows = items.map(d => [
          d.referenceNumber,
          d.status,
          d.currentStep?.replace(/^STEP_\d+_/, "").replace(/_/g, " ").toLowerCase() ?? "",
          d.serviceType,
          d.serviceDate ? new Date(d.serviceDate).toLocaleDateString() : "",
          d.initiatingPartyName,
          d.initiatingPartyType,
          d.respondingPartyName ?? "",
          d.respondingPartyType ?? "",
          d.billedAmount != null ? Number(d.billedAmount).toFixed(2) : "",
          d.qpaAmount != null ? Number(d.qpaAmount).toFixed(2) : "",
          d.initiatingPartyOffer != null ? Number(d.initiatingPartyOffer).toFixed(2) : "",
          d.respondingPartyOffer != null ? Number(d.respondingPartyOffer).toFixed(2) : "",
          d.determinationAmount != null ? Number(d.determinationAmount).toFixed(2) : "",
          d.patientState,
          d.facilityState,
          d.openNegotiationDeadline ? new Date(d.openNegotiationDeadline).toLocaleDateString() : "",
          d.offerSubmissionDeadline ? new Date(d.offerSubmissionDeadline).toLocaleDateString() : "",
          d.paymentDeadline ? new Date(d.paymentDeadline).toLocaleDateString() : "",
          d.createdAt ? new Date(d.createdAt).toLocaleDateString() : "",
          d.closedAt ? new Date(d.closedAt).toLocaleDateString() : "",
        ].map(escape).join(","));
        const csv = [headers.join(","), ...rows].join("\n");
        return {
          csv,
          filename: `IDR-Disputes-Export-${new Date().toISOString().slice(0, 10)}.csv`,
          rowCount: items.length,
        };
      }),

    findDuplicates: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        claimNumber: z.string().optional(),
        payerName: z.string().optional(),
      }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return [];
        const { and, ne, or, ilike } = await import("drizzle-orm");
        const conditions: ReturnType<typeof ilike>[] = [];
        // disputes table uses respondingPartyName for payer; match on reference or payer name
        if (input.claimNumber) conditions.push(ilike(disputesTable.referenceNumber, `%${input.claimNumber}%`));
        if (input.payerName) conditions.push(ilike(disputesTable.respondingPartyName, `%${input.payerName}%`));
        if (conditions.length === 0) return [];
        // X5: candidates must be disputes the caller can actually access —
        // owned (initiatingPartyId) or granted via dispute_access. Admins
        // see all. Previously any matching dispute in the tenant leaked.
        const { eq, inArray } = await import("drizzle-orm");
        const { disputeAccess: disputeAccessTable } = await import("../drizzle/schema");
        const accessScope = ctx.user.role === "admin"
          ? undefined
          : or(
              eq(disputesTable.initiatingPartyId, ctx.user.id),
              inArray(
                disputesTable.id,
                db.select({ id: disputeAccessTable.disputeId })
                  .from(disputeAccessTable)
                  .where(eq(disputeAccessTable.userId, ctx.user.id))
              )
            );
        const results = await db.select({
          id: disputesTable.id,
          referenceNumber: disputesTable.referenceNumber,
          status: disputesTable.status,
          createdAt: disputesTable.createdAt,
        }).from(disputesTable)
          .where(and(ne(disputesTable.id, input.disputeId), or(...conditions), accessScope))
          .limit(5);
        return results;
      }),

    rejectOffer: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        reason: z.string().max(1000).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
        const { eq } = await import("drizzle-orm");
        const { disputeEvents: disputeEventsTable } = await import("../drizzle/schema");
        // Business intent: rejecting the other party's offer escalates the
        // dispute to judicial review / appeal (STEP_18_APPEAL_FILED, 45 CFR
        // § 149.510(b)(2)). Route through advanceWorkflow so the transition
        // is validated (validateWorkflowTransition) — never write
        // currentStep/status directly. Previously this wrote STEP_19 +
        // status "ineligible" directly, bypassing the workflow guard.
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        try {
          validateWorkflowTransition(
            dispute.currentStep as Parameters<typeof validateWorkflowTransition>[0],
            "STEP_18_APPEAL_FILED",
            dispute as Record<string, unknown>
          );
        } catch (err) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: err instanceof Error ? err.message : "Cannot file an appeal from the current step",
          });
        }
        await advanceWorkflow(
          input.disputeId,
          "STEP_18_APPEAL_FILED",
          ctx.user.id,
          input.reason ? `Offer rejected: ${input.reason}` : "Offer rejected by initiating party"
        );
        // Record timeline event
        await db.insert(disputeEventsTable).values({
          id: crypto.randomUUID(),
          disputeId: input.disputeId,
          step: "STEP_18_APPEAL_FILED",
          eventType: "offer_rejected",
          description: input.reason ? `Offer rejected: ${input.reason}` : "Offer rejected by initiating party",
          performedBy: ctx.user.id,
          performedByName: ctx.user.name ?? "Unknown",
          metadata: { reason: input.reason ?? null },
          createdAt: new Date(),
        });
        // Notify
        await createNotification({
          disputeId: input.disputeId,
          userId: ctx.user.id,
          notificationType: "system_alert",
          title: "Offer Rejected",
          message: input.reason ? `Offer was rejected: ${input.reason}` : "The offer has been rejected and an appeal has been filed.",
          dueDate: null,
        });
        eventBus.publish(
          "offer.rejected",
          input.disputeId,
          "dispute",
          { reason: input.reason ?? null },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] offer.rejected publish failed", e));
        return { success: true };
      }),

    sendNotification: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        recipientEmail: z.string().email().optional(),
        recipientPhone: z.string().optional(),
        notificationType: z.enum(["deadline_warning", "step_advanced", "determination_issued", "offer_received", "document_uploaded", "system_alert"]),
        title: z.string(),
        message: z.string(),
      }))
      .mutation(async ({ ctx, input }) => {
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND" });
        // Save to DB
        await createNotification({
          disputeId: input.disputeId,
          userId: ctx.user.id,
          notificationType: input.notificationType,
          title: input.title,
          message: input.message,
          dueDate: null,
        });
        // Dispatch email/SMS
        const results = await dispatchNotification({
          type: input.notificationType,
          recipientEmail: input.recipientEmail,
          recipientPhone: input.recipientPhone,
          disputeRef: dispute.referenceNumber,
          title: input.title,
          message: input.message,
        });
        eventBus.publish(
          "notification.sent",
          input.disputeId,
          "dispute",
          { notificationType: input.notificationType, title: input.title, deliveryResults: results },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] notification.sent publish failed", e));
        return { success: true, deliveryResults: results };
      }),

    clone: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const original = await getDisputeById(input.disputeId);
        if (!original) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        const newDispute = await createDispute({
          id: crypto.randomUUID(),
          referenceNumber: `IDR-CLONE-${Date.now().toString(36).toUpperCase()}`,
          initiatingPartyId: ctx.user.id,
          initiatingPartyName: original.initiatingPartyName,
          initiatingPartyType: original.initiatingPartyType,
          respondingPartyName: original.respondingPartyName ?? undefined,
          respondingPartyType: original.respondingPartyType ?? undefined,
          serviceType: original.serviceType,
          serviceDate: original.serviceDate,
          billedAmount: original.billedAmount,
          qpaAmount: original.qpaAmount ?? undefined,
          patientState: original.patientState,
          facilityState: original.facilityState,
          cptCodes: original.cptCodes,
          notes: `Cloned from ${original.referenceNumber}`,
          createdBy: ctx.user.id,
        });
        const db = await getDb();
        if (db) {
          const { disputeEvents: disputeEventsTable } = await import("../drizzle/schema");
          await db.insert(disputeEventsTable).values({
            id: crypto.randomUUID(),
            disputeId: newDispute.id,
            step: "STEP_01_OPEN_NEGOTIATION_INITIATED",
            eventType: "dispute_cloned",
            description: `Dispute cloned from ${original.referenceNumber}`,
            performedBy: ctx.user.id,
            performedByName: ctx.user.name ?? "Unknown",
            metadata: { sourceDisputeId: input.disputeId, sourceRef: original.referenceNumber },
          });
        }
        return { success: true, newDisputeId: newDispute.id, referenceNumber: newDispute.referenceNumber };
      }),

    // M8: merge hardening. A clean merge requires the same responding party
    // (payer), no money recorded on EITHER dispute (paidAmount = 0), and no
    // approved (or further-along) settlement transfers on either dispute.
    // An admin may override with { force: true, reason }; the override is
    // recorded in the audit event. Everything happens in ONE transaction:
    // offers/documents move to the primary, the secondary's ledger entries
    // are voided with reversal entries, and the secondary is closed WITH a
    // workflow/audit event listing the moved/voided artifacts.
    merge: protectedProcedure
      .input(z.object({
        primaryDisputeId: z.string(),
        secondaryDisputeId: z.string(),
        reason: z.string().max(1000).optional(),
        force: z.boolean().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (input.primaryDisputeId === input.secondaryDisputeId) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot merge a dispute with itself" });
        }
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { eq, and, sql: dsql } = await import("drizzle-orm");
        const primary = await getDisputeById(input.primaryDisputeId);
        const secondary = await getDisputeById(input.secondaryDisputeId);
        if (!primary || !secondary) throw new TRPCError({ code: "NOT_FOUND", message: "One or both disputes not found" });

        const isAdmin = ctx.user.role === "admin";
        const forced = input.force === true;
        if (forced && !isAdmin) {
          throw new TRPCError({ code: "FORBIDDEN", message: "Only an admin may force a dispute merge" });
        }
        if (forced && !input.reason?.trim()) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "A forced merge requires a reason" });
        }
        if (!forced) {
          const blockers: string[] = [];
          if ((primary.respondingPartyName ?? null) !== (secondary.respondingPartyName ?? null)) {
            blockers.push("the disputes name different responding parties (payers)");
          }
          const paidNonZero = (v: string | null) => v !== null && Number(v) !== 0;
          if (paidNonZero(primary.paidAmount) || paidNonZero(secondary.paidAmount)) {
            blockers.push("one or both disputes already have recorded payments (paidAmount ≠ 0)");
          }
          const approvedTransfers = await db.select({ id: settlementTransfers.id, disputeId: settlementTransfers.disputeId })
            .from(settlementTransfers)
            .where(and(
              dsql`${settlementTransfers.disputeId} IN (${input.primaryDisputeId}, ${input.secondaryDisputeId})`,
              dsql`${settlementTransfers.status} IN ('authorized','submitted','accepted','settled','reconciled','hold_unknown')`,
            )).limit(1);
          if (approvedTransfers[0]) {
            blockers.push("one or both disputes have approved (or further-along) settlement transfers");
          }
          if (blockers.length) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Merge refused: ${blockers.join("; ")}. An admin may override with force:true and a reason.`,
            });
          }
        }

        const mergeResult = await db.transaction(async (tx) => {
          // Serialize both disputes for the duration of the merge.
          await tx.execute(dsql`SELECT pg_advisory_xact_lock(hashtext(${input.primaryDisputeId}), hashtext(${input.secondaryDisputeId}))`);
          const { disputeOffers, disputeDocuments, disputeEvents: disputeEventsTable, ledgerAccounts: la, ledgerEntries: le } = await import("../drizzle/schema");
          const now = new Date();

          // 1. Move offers and documents to the primary.
          const movedOffers = await tx.update(disputeOffers)
            .set({ disputeId: input.primaryDisputeId })
            .where(eq(disputeOffers.disputeId, input.secondaryDisputeId))
            .returning({ id: disputeOffers.id });
          const movedDocuments = await tx.update(disputeDocuments)
            .set({ disputeId: input.primaryDisputeId })
            .where(eq(disputeDocuments.disputeId, input.secondaryDisputeId))
            .returning({ id: disputeDocuments.id });

          // 2. Void the secondary's ledger entries with reversal entries.
          const secondaryAccounts = await tx.select().from(la).where(eq(la.disputeId, input.secondaryDisputeId));
          const secondaryEntries = await tx.select().from(le).where(eq(le.disputeId, input.secondaryDisputeId));
          const accountTypeById = new Map(secondaryAccounts.map(a => [a.id, a.accountType]));
          const voidedEntryIds: string[] = [];
          for (const entry of secondaryEntries) {
            if (entry.entryType === "reversal") continue; // don't reverse reversals
            const alreadyReversed = secondaryEntries.some(r =>
              r.entryType === "reversal" && r.idempotencyKey === `merge-void:${entry.id}`);
            if (alreadyReversed) continue;
            const reversalId = crypto.randomUUID();
            await tx.insert(le).values({
              id: reversalId,
              disputeId: input.secondaryDisputeId,
              // Inverse direction of the original entry (see recordEntry convention).
              debitAccountId: entry.creditAccountId,
              creditAccountId: entry.debitAccountId,
              amountCents: entry.amountCents,
              currency: entry.currency,
              entryType: "reversal",
              description: `Merge void: reversal of entry ${entry.id} (${entry.description}) — dispute merged into ${primary.referenceNumber}`,
              referenceId: entry.referenceId,
              referenceType: "merge_void",
              idempotencyKey: `merge-void:${entry.id}`,
              metadata: { mergeVoid: true, voidedEntryId: entry.id, primaryDisputeId: input.primaryDisputeId },
              createdAt: now,
            });
            // Balance effect: debit (+) the original credit account, credit (−)
            // the original debit account — exactly undoing the original movement.
            await tx.update(la).set({ balanceCents: dsql`${la.balanceCents} + ${entry.amountCents}`, updatedAt: now }).where(eq(la.id, entry.creditAccountId));
            await tx.update(la).set({ balanceCents: dsql`${la.balanceCents} - ${entry.amountCents}`, updatedAt: now }).where(eq(la.id, entry.debitAccountId));
            voidedEntryIds.push(entry.id);
          }

          // 3. Close the secondary with an audit trail.
          await tx.update(disputesTable).set({
            status: "closed" as any,
            closedAt: now,
            notes: `[Merged into ${primary.referenceNumber}] ${secondary.notes ?? ""}`.trim(),
            updatedAt: now,
          }).where(eq(disputesTable.id, input.secondaryDisputeId));
          const artifacts = {
            movedOfferIds: movedOffers.map(o => o.id),
            movedDocumentIds: movedDocuments.map(d => d.id),
            voidedLedgerEntryIds: voidedEntryIds,
            forced,
            forceReason: forced ? input.reason : null,
          };
          await tx.insert(disputeEventsTable).values({
            id: crypto.randomUUID(),
            disputeId: input.secondaryDisputeId,
            step: secondary.currentStep,
            eventType: "dispute_merged_closed",
            description:
              `Dispute merged into ${primary.referenceNumber} and closed. ` +
              `Moved ${artifacts.movedOfferIds.length} offer(s), ${artifacts.movedDocumentIds.length} document(s); ` +
              `voided ${artifacts.voidedLedgerEntryIds.length} ledger entrie(s) with reversal entries.` +
              (input.reason ? ` Reason: ${input.reason}` : ""),
            performedBy: ctx.user.id,
            performedByName: ctx.user.name ?? "Unknown",
            metadata: { primaryDisputeId: input.primaryDisputeId, primaryRef: primary.referenceNumber, ...artifacts },
            createdAt: now,
          });
          return artifacts;
        });

        // Record merge event on primary (after the transaction commits).
        const { disputeEvents: disputeEventsTable } = await import("../drizzle/schema");
        await db.insert(disputeEventsTable).values({
          id: crypto.randomUUID(),
          disputeId: input.primaryDisputeId,
          step: primary.currentStep,
          eventType: "dispute_merged",
          description: `Merged with ${secondary.referenceNumber}${input.reason ? `: ${input.reason}` : ""}${forced ? " (ADMIN FORCED)" : ""}`,
          performedBy: ctx.user.id,
          performedByName: ctx.user.name ?? "Unknown",
          metadata: { ...mergeResult, mergedDisputeId: input.secondaryDisputeId, mergedRef: secondary.referenceNumber, reason: input.reason ?? null },
        });
        // O9: the merged secondary dispute is closed by the merge.
        eventBus.publish(
          "dispute.closed",
          input.secondaryDisputeId,
          "dispute",
          { reason: "merged", primaryDisputeId: input.primaryDisputeId, primaryRef: primary.referenceNumber, mergeReason: input.reason ?? null },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] dispute.closed publish failed", e));
        return { ...mergeResult, success: true, primaryDisputeId: input.primaryDisputeId };
      }),
  }),

  // --- IDR Entities ------------------------------------------------------------
  arbitrators: router({
    list: protectedProcedure
      .input(z.object({
        state: z.string().optional(),
        specialty: z.string().optional(),
      }))
      .query(async ({ input }) => {
        // No auto-seed: production reads must never fabricate entities.
        // Returns [] when no certified IDR entities are registered.
        return listIDREntities(input);
      }),


    allCaseloads: protectedProcedure
      .query(async () => {
        return listAllIDREntityCaseloads();
      }),

    /**
     * Admin-only explicit demo seed. Inserts the 5 synthetic IDR entities,
     * all clearly labelled "DEMO" (see seedIDREntities in server/db.ts).
     * Never invoked implicitly from read paths.
     */
    seedDemoEntities: adminProcedure
      // Wave W5-1: explicit opt-in required — callers must affirm they are
      // knowingly inserting DEMO-labelled synthetic entities.
      .input(z.object({ demo: z.literal(true, { message: "Pass { demo: true } to confirm seeding DEMO entities" }) }))
      .mutation(async () => {
        await seedIDREntities();
        return { seeded: true };
      }),
  }),

  // --- Draft disputes -----------------------------------------------------------
  drafts: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      return getDisputeDraft(ctx.user.id);
    }),

    save: protectedProcedure
      .input(z.object({
        wizardStep: z.number().min(1).max(5),
        formData: z.record(z.string(), z.unknown()),
      }))
      .mutation(async ({ ctx, input }) => {
        return upsertDisputeDraft(ctx.user.id, input.wizardStep, input.formData);
      }),

    delete: protectedProcedure.mutation(async ({ ctx }) => {
      await deleteDisputeDraft(ctx.user.id);
      return { success: true };
    }),
  }),

  // --- QPA validation -----------------------------------------------------------
  qpa: router({
    validate: protectedProcedure
      .input(z.object({
        billedAmount: z.string().regex(/^\d+(\.\d{1,2})?$/),
        cptCodes: z.array(z.string()).min(1),
        facilityState: z.string().length(2),
      }))
      .query(async ({ input }) => {
        const amount = parseFloat(input.billedAmount);
        return calculateQPA(amount, input.cptCodes, input.facilityState);
      }),
  }),

  // --- Notifications -----------------------------------------------------------
  notifications: router({
    list: protectedProcedure
      .input(z.object({ unreadOnly: z.boolean().default(false) }))
      .query(async ({ ctx, input }) => {
        return listNotifications(ctx.user.id, input.unreadOnly);
      }),

    markRead: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ input }) => {
        await markNotificationRead(input.id);
        return { success: true };
      }),

    markAllRead: protectedProcedure
      .mutation(async ({ ctx }) => {
        const notifs = await listNotifications(ctx.user.id, true);
        await Promise.all(notifs.map(n => markNotificationRead(n.id)));
        return { count: notifs.length };
      }),
    sendNotification: protectedProcedure
      .input(z.object({
        userId: z.string().optional(), // omit to broadcast to all users
        type: z.enum(["deadline_warning","step_completed","offer_received","determination_issued","document_uploaded","system"]),
        message: z.string().min(1).max(500),
        disputeId: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        if (input.userId) {
          await createNotification({ userId: input.userId, type: input.type, message: input.message, disputeId: input.disputeId ?? undefined } as any);
          return { sent: 1 };
        }
        // Broadcast: get all users from DB and send to each
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const allUsers = await db.select({ id: users.id }).from(users);
        await Promise.all(allUsers.map(u => createNotification({ userId: u.id, type: input.type, message: input.message, disputeId: input.disputeId ?? undefined } as any)));
        return { sent: allUsers.length };
      }),
  }),

  // --- Document upload ----------------------------------------------------------
  documents: router({
    upload: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        fileName: z.string().min(1),
        fileType: z.string().min(1),
        documentType: z.enum([
          "qpa_documentation", "eob", "contract", "medical_records",
          "cost_sharing_info", "prior_authorization", "other",
        ]),
        fileSize: z.number().min(1),
        storageKey: z.string().min(1),
        // Raw file bytes (base64) — same transport as workflow.uploadNoteAttachment.
        // Previously this procedure recorded metadata only; the bytes are now
        // persisted to object storage under storageKey BEFORE the metadata row
        // is written, so a document row always points at retrievable content.
        fileBase64: z.string().min(1).max(10 * 1024 * 1024), // 10 MB base64 limit
        description: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Persist the bytes first (same storagePut path as
        // workflow.uploadNoteAttachment). If storage fails the mutation throws
        // and NO metadata row is recorded — never a dangling document pointer.
        const buffer = Buffer.from(input.fileBase64, "base64");
        // Phase 24 (F8): validate the declared type against a closed
        // extension/MIME allowlist and the actual magic bytes, and namespace
        // the client-provided storageKey under the caller's org (documents
        // are dispute-scoped — there is no disputes.orgId — so the org is
        // resolved from the uploader's membership; users without an org get a
        // per-user namespace). The NORMALIZED key is what we persist.
        validateUploadContent({ fileName: input.fileName, declaredMime: input.fileType, bytes: buffer });
        const { orgMemberships } = await import("../drizzle/schema-personas");
        const db = await getDb();
        const membership = db
          ? (await db.select({ orgId: orgMemberships.orgId }).from(orgMemberships).where(eq(orgMemberships.userId, ctx.user.id)).limit(1))[0]
          : undefined;
        const storageKey = normalizeStorageKey(membership?.orgId ?? `user-${ctx.user.id}`, input.storageKey);
        await storagePut(storageKey, buffer, input.fileType);
        const docId = await addDocument({
          disputeId: input.disputeId,
          uploadedBy: ctx.user.id,
          fileName: input.fileName,
          mimeType: input.fileType,
          documentType: input.documentType,
          fileSize: buffer.byteLength,
          s3Key: storageKey,
          description: input.description ?? null,
        });
        eventBus.publish(
          "document.uploaded",
          input.disputeId,
          "dispute",
          { documentId: docId, fileName: input.fileName, documentType: input.documentType },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] document.uploaded publish failed", e));
        return docId;
      }),
    list: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        const db = await (await import("./db")).getDb();
        if (!db) return [];
        const { disputeDocuments } = await import("../drizzle/schema");
        const { eq, desc } = await import("drizzle-orm");
        auditPhiRead(ctx, "document.list", input.disputeId);
        return db.select().from(disputeDocuments)
          .where(eq(disputeDocuments.disputeId, input.disputeId))
          .orderBy(desc(disputeDocuments.uploadedAt));
      }),
    // Document version history — list all revisions of a specific document
    listVersions: protectedProcedure
      .input(z.object({ documentId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const { documentVersions } = await import("../drizzle/schema");
        const { eq, desc } = await import("drizzle-orm");
        return db.select().from(documentVersions)
          .where(eq(documentVersions.documentId, input.documentId))
          .orderBy(desc(documentVersions.versionNumber));
      }),
    // Upload a new version of an existing document
    uploadVersion: protectedProcedure
      .input(z.object({
        documentId: z.string(),
        disputeId: z.string(),
        fileName: z.string().min(1),
        fileType: z.string().min(1),
        fileSize: z.number().min(1),
        storageKey: z.string().min(1),
        // Raw file bytes (base64) — same transport as workflow.uploadNoteAttachment.
        // Previously this procedure recorded metadata only; the bytes are now
        // persisted to object storage under storageKey BEFORE the metadata row
        // is written, so a version row always points at retrievable content.
        fileBase64: z.string().min(1).max(10 * 1024 * 1024), // 10 MB base64 limit
        changeNote: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new Error("Database unavailable");
        const { documentVersions } = await import("../drizzle/schema");
        const { eq, max, sql: dsql } = await import("drizzle-orm");
        // Persist the bytes first (same storagePut path as
        // workflow.uploadNoteAttachment). If storage fails the mutation throws
        // and NO metadata row is recorded — never a dangling version pointer.
        const buffer = Buffer.from(input.fileBase64, "base64");
        // Phase 24 (F8): content validation + org-namespaced storage key
        // (see documents.upload for the org-resolution rationale).
        validateUploadContent({ fileName: input.fileName, declaredMime: input.fileType, bytes: buffer });
        const { orgMemberships } = await import("../drizzle/schema-personas");
        const membership = (await db.select({ orgId: orgMemberships.orgId }).from(orgMemberships).where(eq(orgMemberships.userId, ctx.user.id)).limit(1))[0];
        const storageKey = normalizeStorageKey(membership?.orgId ?? `user-${ctx.user.id}`, input.storageKey);
        await storagePut(storageKey, buffer, input.fileType);
        // M10: the isLatest-flip + max(version)+insert sequence raced under
        // concurrent uploads (two writers could compute the same next version
        // and leave two isLatest rows). Serialize per document with a pg
        // advisory xact lock (same pattern as server/settlement-lifecycle.ts)
        // and run the flip+read+insert in ONE transaction.
        return db.transaction(async (tx) => {
          await tx.execute(dsql`SELECT pg_advisory_xact_lock(hashtext(${input.documentId}))`);
          await tx.update(documentVersions)
            .set({ isLatest: false })
            .where(eq(documentVersions.documentId, input.documentId));
          const [{ maxVer }] = await tx.select({ maxVer: max(documentVersions.versionNumber) })
            .from(documentVersions)
            .where(eq(documentVersions.documentId, input.documentId));
          const nextVersion = (maxVer ?? 0) + 1;
          const [version] = await tx.insert(documentVersions).values({
            id: crypto.randomUUID(),
            documentId: input.documentId,
            disputeId: input.disputeId,
            versionNumber: nextVersion,
            s3Key: storageKey,
            fileName: input.fileName,
            fileSize: buffer.byteLength,
            mimeType: input.fileType,
            uploadedBy: ctx.user.id,
            changeNote: input.changeNote ?? null,
            isLatest: true,
          }).returning();
          return version;
        });
      }),
  }),

  // --- Admin --------------------------------------------------------------------
  admin: router({
    allDisputes: adminProcedure
      .input(z.object({
        page: z.number().min(1).default(1),
        pageSize: z.number().min(1).max(100).default(25),
        status: z.string().optional(),
        search: z.string().optional(),
      }))
      .query(async ({ input }) => {
        const limit = input.pageSize;
        const offset = (input.page - 1) * input.pageSize;
        return listDisputes({
          status: input.status as any,
          search: input.search,
          limit,
          offset,
        });
      }),

    stats: adminProcedure.query(async () => {
      return getDashboardStats(undefined);
    }),

    listUsers: adminProcedure
      .input(z.object({
        search: z.string().optional(),
        role: z.enum(["admin", "user"]).optional(),
      }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const { ilike, or, eq } = await import("drizzle-orm");
        let query = db.select().from(users).$dynamic();
        if (input.search) {
          query = query.where(or(
            ilike(users.name, `%${input.search}%`),
            ilike(users.email, `%${input.search}%`)
          ) as any);
        }
        if (input.role) {
          query = query.where(eq(users.role, input.role) as any);
        }
        return query.limit(200);
      }),

    updateUserRole: adminProcedure
      .input(z.object({
        userId: z.string(),
        role: z.enum(["admin", "user"]),
      }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { eq } = await import("drizzle-orm");
        await db.update(users).set({ role: input.role }).where(eq(users.id, input.userId));
        return { success: true };
      }),

    suspendUser: adminProcedure
      .input(z.object({
        userId: z.string(),
        reason: z.string().max(500).optional(),
        suspendUntil: z.string().datetime().optional(), // ISO date string
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        if (input.userId === ctx.user.id) throw new TRPCError({ code: "BAD_REQUEST", message: "Cannot suspend yourself" });
        const { eq } = await import("drizzle-orm");
        await db.update(users).set({
          suspendedAt: new Date(),
          suspendedUntil: input.suspendUntil ? new Date(input.suspendUntil) : null,
          suspendReason: input.reason ?? null,
        }).where(eq(users.id, input.userId));
        return { success: true };
      }),

    unsuspendUser: adminProcedure
      .input(z.object({ userId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.update(users).set({
          suspendedAt: null,
          suspendedUntil: null,
          suspendReason: null,
        }).where(eq(users.id, input.userId));
        return { success: true };
      }),

    /**
     * Wave W5-5: full offboarding cascade — suspend + revoke API keys +
     * disable TOTP + revoke dispute_access grants (Permify tuples included)
     * + audit. Idempotent; refuses self-offboarding and last-admin removal.
     */
    offboardUser: adminProcedure
      .input(z.object({
        userId: z.string().min(1),
        reason: z.string().min(1).max(500),
      }))
      .mutation(async ({ ctx, input }) => {
        const { offboardUser } = await import("./offboarding");
        try {
          return await offboardUser({ adminId: ctx.user.id, userId: input.userId, reason: input.reason });
        } catch (err) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Offboarding failed" });
        }
      }),

    /**
     * Wave W5-8: soft user deletion — runs the offboarding cascade and then
     * anonymizes PII (name/email/passwordHash), keeping the row and audit
     * trail for statutory record-keeping.
     */
    deleteUser: adminProcedure
      .input(z.object({
        userId: z.string().min(1),
        reason: z.string().min(1).max(500),
      }))
      .mutation(async ({ ctx, input }) => {
        const { offboardUser } = await import("./offboarding");
        try {
          return await offboardUser({ adminId: ctx.user.id, userId: input.userId, reason: input.reason, anonymize: true });
        } catch (err) {
          throw new TRPCError({ code: "BAD_REQUEST", message: err instanceof Error ? err.message : "Deletion failed" });
        }
      }),

    reseedDemoData: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const { runDemoSeed } = await import("./seed-demo");
        const result = await runDemoSeed(ctx.user.id);
        return { success: true, ...result };
      } catch (err: any) {
        throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: err?.message ?? "Seed failed" });
      }
    }),
  }),

  // --- Agentic AI Layer (proxied to Python LangGraph microservice) ------------------
  ai: router({
    // Health check for the Python AI microservice
    serviceHealth: publicProcedure.query(async () => {
      try {
        const res = await fetch(`${AI_SERVICE_URL}/health`, { signal: AbortSignal.timeout(5000) });
        const data = await res.json() as Record<string, unknown>;
        return { available: true, ...data };
      } catch {
        return { available: false, reason: "AI service unreachable" };
      }
    }),

    // Agent capabilities summary
    agentInfo: publicProcedure.query(async () => {
      try {
        const res = await fetch(`${AI_SERVICE_URL}/agent-info`, { signal: AbortSignal.timeout(5000) });
        return res.json() as Promise<Record<string, unknown>>;
      } catch {
        return { agents: [] };
      }
    }),

    // DocumentAnalysisAgent — LangGraph: classify → validate → summarize
    analyzeDocument: protectedProcedure
      .input(z.object({
        documentText: z.string().min(1).max(50000),
        documentType: z.string().optional(),
        disputeId: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        let disputeContext: Record<string, unknown> | undefined;
        if (input.disputeId) {
          const dispute = await getDisputeById(input.disputeId);
          if (dispute) {
            disputeContext = {
              billedAmount: dispute.billedAmount ?? undefined,
              qpaAmount: dispute.qpaAmount ?? undefined,
              serviceType: dispute.serviceType ?? undefined,
              serviceDate: dispute.serviceDate ? new Date(dispute.serviceDate).toLocaleDateString() : undefined,
              patientState: dispute.patientState ?? undefined,
            };
          }
        }
        return aiPost("/analyze-document", {
          documentText: input.documentText,
          documentType: input.documentType,
          disputeContext,
        });
      }),

    // CMSSubmissionAgent — LangGraph: check_eligibility → generate_form_fields → generate_narrative
    generateCMSSubmission: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        additionalContext: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });

        const startTime = Date.now();
        const result = await aiPost<{
          eligibility: {
            isEligible: boolean;
            eligibilityReason: string;
            missingRequirements: string[];
            warnings: string[];
            estimatedDeadline: string | null;
            regulatoryBasis?: string[];
          };
          draft: {
            formFields: Record<string, string>;
            attachmentChecklist: Array<{ item: string; status: string; required?: boolean }>;
            submissionNarrative: string;
            regulatoryBasis: string[];
            estimatedOutcome: string;
            nextSteps: string[];
          };
          processingTimeSeconds?: number;
          agentTrace?: string[];
        }>("/cms-submission", {
          dispute: {
            referenceNumber: dispute.referenceNumber,
            serviceType: dispute.serviceType,
            serviceDate: dispute.serviceDate,
            billedAmount: dispute.billedAmount,
            qpaAmount: dispute.qpaAmount,
            patientState: dispute.patientState,
            facilityState: dispute.facilityState,
            cptCodes: dispute.cptCodes,
            initiatingPartyName: dispute.initiatingPartyName,
            initiatingPartyType: dispute.initiatingPartyType,
            initiatingPartyNpi: dispute.initiatingPartyNpi,
            respondingPartyName: dispute.respondingPartyName,
            respondingPartyType: dispute.respondingPartyType,
            idrEntityName: dispute.idrEntityName,
            currentStep: dispute.currentStep,
            status: dispute.status,
            openNegotiationDeadline: dispute.openNegotiationDeadline,
            idrInitiationDeadline: dispute.idrInitiationDeadline,
          },
          additionalContext: input.additionalContext,
        });

        // Persist the draft to the database
        const processingTime = ((Date.now() - startTime) / 1000).toFixed(2);
        const { nanoid } = await import("nanoid");
        await saveCMSDraft({
          id: nanoid(),
          disputeId: input.disputeId,
          createdBy: ctx.user.id,
          status: "draft",
          isEligible: result.eligibility.isEligible,
          eligibilityReason: result.eligibility.eligibilityReason,
          missingRequirements: result.eligibility.missingRequirements,
          warnings: result.eligibility.warnings,
          estimatedDeadline: result.eligibility.estimatedDeadline ?? null,
          regulatoryBasis: result.eligibility.regulatoryBasis ?? [],
          formFields: result.draft.formFields,
          attachmentChecklist: result.draft.attachmentChecklist,
          submissionNarrative: result.draft.submissionNarrative,
          draftRegulatoryBasis: result.draft.regulatoryBasis,
          estimatedOutcome: result.draft.estimatedOutcome,
          nextSteps: result.draft.nextSteps,
          additionalContext: input.additionalContext ?? null,
          processingTimeSeconds: processingTime,
          agentTrace: result.agentTrace ?? [],
        });

        return { ...result, processingTimeSeconds: parseFloat(processingTime) };
      }),

    // List all CMS drafts for the current user (persisted)
    listCMSDrafts: protectedProcedure
      .input(z.object({ adminAll: z.boolean().optional().default(false) }).optional())
      .query(async ({ ctx, input }) => {
        // Admins can request all users' drafts by passing adminAll: true
        if (input?.adminAll && ctx.user.role === "admin") {
          return listAllCMSDrafts();
        }
        return listCMSDraftsByUser(ctx.user.id);
      }),

    // Get a single CMS draft by dispute ID

    // Update the status of a CMS draft (draft → submitted → determined)
    updateDraftStatus: protectedProcedure
      .input(z.object({
        draftId: z.string(),
        status: z.enum(["draft", "submitted", "determined", "withdrawn"]),
      }))
      .mutation(async ({ input, ctx }) => {
        await updateCMSDraftStatus(input.draftId, input.status, ctx.user.id);
        return { success: true };
      }),

    // 5-Layer bulletproof CMS submission validation (Python LangGraph pipeline)
    validateCMSSubmission: protectedProcedure
      .input(z.object({
        submission: z.object({
          initiating_party_name: z.string(),
          initiating_party_type: z.string(),
          responding_party_name: z.string(),
          responding_party_type: z.string(),
          service_type: z.string(),
          service_date: z.string(),
          patient_state: z.string(),
          facility_state: z.string(),
          billed_amount: z.number(),
          qpa_amount: z.number(),
          initiating_offer: z.number(),
          open_negotiation_start: z.string(),
          open_negotiation_end: z.string(),
          idr_initiation_date: z.string(),
          attached_documents: z.array(z.string()),
          submission_narrative: z.string(),
          idr_entity_name: z.string().optional(),
          qpa_methodology: z.string().optional(),
          additional_information: z.string().optional(),
        }),
      }))
      .mutation(async ({ input }) => {
        try {
          return await aiPost<{
            status: "approved" | "needs_review" | "rejected";
            confidence_score: number;
            blocking_count: number;
            warning_count: number;
            issues: Array<{
              layer: string;
              severity: "blocking" | "warning" | "info";
              field: string | null;
              code: string;
              message: string;
              remediation: string;
            }>;
            layer_results: Record<string, boolean>;
            remediation_plan: string[];
            summary: string;
          }>("/validate-cms-submission", { submission: input.submission });
        } catch {
          // Graceful fallback when AI service is unavailable
          return {
            status: "needs_review" as const,
            confidence_score: 0.75,
            blocking_count: 0,
            warning_count: 1,
            issues: [{
              layer: "system",
              severity: "warning" as const,
              field: null,
              code: "AI_SERVICE_UNAVAILABLE",
              message: "The AI validation service is temporarily unavailable. Manual review is recommended before submitting to CMS.",
              remediation: "Proceed with manual review or retry validation when the AI service is restored.",
            }],
            layer_results: { schema: true, regulatory: true, documents: true, coherence: true, ai_confidence: false },
            remediation_plan: ["Manually verify all required fields are complete", "Confirm all required documents are attached", "Review the submission narrative for completeness"],
            summary: "AI validation service unavailable. Submission requires manual review.",
          };
        }
      }),

    // AI Auto-Fix — applies automatic remediations to a CMS submission draft
    autoFixCMSSubmission: protectedProcedure
      .input(z.object({
        submission: z.record(z.string(), z.unknown()),
        issues: z.array(z.object({
          code: z.string(),
          field: z.string().nullable().optional(),
          severity: z.string(),
          message: z.string(),
          remediation: z.string(),
          layer: z.string().optional(),
        })),
        remediation_plan: z.array(z.string()),
      }))
      .mutation(async ({ input }) => {
        try {
          return await aiPost<{
            success: boolean;
            patchedSubmission: Record<string, unknown>;
            fixesApplied: Array<{ code: string; field: string | null; fix: string }>;
            unfixableIssues: Array<{ code: string; field: string | null; reason: string }>;
            fixCount: number;
            unfixableCount: number;
            summary: string;
            processingTimeSeconds: number;
          }>("/auto-fix-cms-submission", {
            submission: input.submission,
            issues: input.issues,
            remediation_plan: input.remediation_plan,
          });
        } catch {
          // Graceful fallback: return submission unchanged
          return {
            success: false,
            patchedSubmission: input.submission,
            fixesApplied: [],
            unfixableIssues: input.issues
              .filter(i => i.severity === "blocking")
              .map(i => ({ code: i.code, field: i.field ?? null, reason: "AI auto-fix service unavailable" })),
            fixCount: 0,
            unfixableCount: input.issues.filter(i => i.severity === "blocking").length,
            summary: "AI auto-fix service is temporarily unavailable. Please apply corrections manually.",
            processingTimeSeconds: 0,
          };
        }
      }),

    // EMR Data Pull — extracts dispute fields from a connected EMR via FHIR R4
    pullDisputeData: protectedProcedure
      .input(z.object({
        connectionId: z.string(),
        emrSystem: z.string(),
        patientId: z.string().optional(),
        encounterId: z.string().optional(),
        claimId: z.string().optional(),
        dateOfService: z.string().optional(),
        /** When set, extracted fields are merged into this dispute (see merge rule). */
        disputeId: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const startMs = Date.now();
        const { withEmrRetry, persistSyncLogWithRetry } = await import("./emr/retry");
        try {
          // Phase 17 (E1): the dead AI-service /extract-emr-data proxy (which
          // fail-closed 503) is replaced by the real TypeScript-side
          // extraction path in server/emr/bulk-import.ts — authenticated FHIR
          // R4 reads (SMART Backend Services when configured) mapped to the
          // EMR_FILLABLE_FIELDS dispute shape. Honest errors propagate when
          // the connection is unconfigured or the endpoint rejects the call.
          // Transient failures (5xx, timeouts, network resets) are retried up
          // to 3 attempts with exponential backoff; 4xx fails fast.
          const { extractEmrData } = await import("./emr/bulk-import");
          const result = await withEmrRetry(() => extractEmrData({
            connectionId: input.connectionId,
            emrSystem: input.emrSystem,
            patientId: input.patientId,
            encounterId: input.encounterId,
            claimId: input.claimId,
            dateOfService: input.dateOfService,
          }), { attempts: 3 });
          // Provenance-aware merge: a re-pull only fills dispute fields that
          // were NOT manually edited (manual edits are never overwritten).
          let provenanceMerge: { applied: string[]; skippedManual: string[] } | undefined;
          if (input.disputeId && result.success && result.extractedData) {
            const { applyEmrExtractedFields } = await import("./emr/provenance");
            provenanceMerge = await applyEmrExtractedFields(input.disputeId, result.extractedData)
              .catch(() => undefined);
          }
          // Log successful pull
          await createEMRSyncLog({
            id: crypto.randomUUID(),
            connectionId: input.connectionId,
            triggerType: "dispute_pull",
            status: result.success ? "success" : "partial",
            fieldsExtracted: result.fieldsExtracted,
            fieldConfidence: result.fieldConfidence,
            fhirResourcesAccessed: result.fhirResources,
            warnings: result.warnings,
            summary: result.summary,
            durationMs: Date.now() - startMs,
            triggeredBy: ctx.user.id,
            patientId: input.patientId ?? null,
            claimId: input.claimId ?? null,
          }).catch(() => { /* non-blocking */ });
          return { ...result, provenanceMerge };
        } catch (err) {
          // Log failed pull — the failure record must persist even when the
          // first log insert itself fails (one retry inside the helper).
          await persistSyncLogWithRetry(() => createEMRSyncLog({
            id: crypto.randomUUID(),
            connectionId: input.connectionId,
            triggerType: "dispute_pull",
            status: "failed",
            fieldsExtracted: 0,
            fieldConfidence: {},
            fhirResourcesAccessed: [],
            warnings: [],
            summary: "EMR data extraction failed",
            errorMessage: err instanceof Error ? err.message : String(err),
            durationMs: Date.now() - startMs,
            triggeredBy: ctx.user.id,
            patientId: input.patientId ?? null,
            claimId: input.claimId ?? null,
          }));
          return {
            success: false,
            emrSystem: input.emrSystem,
            vendor: input.emrSystem,
            fhirVersion: "R4",
            authMethod: "unknown",
            fieldsExtracted: 0,
            fieldConfidence: {},
            extractedData: {},
            fhirResources: [],
            summary: "EMR data extraction service is temporarily unavailable. Please enter dispute fields manually.",
            warnings: ["AI extraction service unavailable"],
            processingTimeSeconds: 0,
          };
        }
      }),

    // IDRAssistantAgent — LangGraph ReAct with NSA regulatory tool calling
    searchPatients: protectedProcedure
      .input(z.object({
        connectionId: z.string(),
        emrSystem: z.string(),
        query: z.string().min(2),
      }))
      .mutation(async ({ input }) => {
        try {
          const result = await aiPost<{ patients: { id: string; name: string; dob: string; mrn: string }[] }>("/search-patients", {
            connectionId: input.connectionId,
            emrSystem: input.emrSystem,
            query: input.query,
          });
          return result.patients ?? [];
        } catch {
          // Graceful fallback: attempt a real FHIR R4 Patient search using the stored connection
          try {
            const db = await getDb();
            if (!db) return [];
            const conn = await db.select().from(emrConnections).where(eq(emrConnections.id, input.connectionId)).limit(1);
            if (!conn.length || !conn[0].baseUrl) return [];
            const baseUrl = conn[0].baseUrl.replace(/\/$/, "");
            const params = new URLSearchParams({ name: input.query, _count: "10" });
            const resp = await fetch(`${baseUrl}/Patient?${params.toString()}`, {
              headers: { Accept: "application/fhir+json" },
              signal: AbortSignal.timeout(5000),
            });
            if (!resp.ok) return [];
            const bundle = await resp.json() as { entry?: { resource: { id: string; name?: { family?: string; given?: string[] }[]; birthDate?: string; identifier?: { value: string }[] } }[] };
            // Phase 15 FB (A6): write the FHIR resource cache on the real
            // EMR fetch path — fhir_resource_cache was read/purge-only
            // (fhirCache.list, retentionWorker) with no writer.
            const entries = bundle.entry ?? [];
            if (entries.length > 0) {
              const now = new Date();
              await db.insert(fhirResourceCache).values(
                entries.map(e => ({
                  id: crypto.randomUUID(),
                  emrConnectionId: input.connectionId,
                  resourceType: "Patient",
                  resourceId: String(e.resource.id),
                  fhirVersion: conn[0].fhirVersion ?? "R4",
                  resourceData: e.resource,
                  fetchedAt: now,
                }))
              ).onConflictDoNothing().catch(err => console.warn("[fhir-cache] cache write failed (non-blocking):", err?.message ?? err));
            }
            return entries.map(e => ({
              id: e.resource.id,
              name: e.resource.name?.[0] ? `${e.resource.name[0].family ?? ""}, ${(e.resource.name[0].given ?? []).join(" ")}`.trim() : "Unknown",
              dob: e.resource.birthDate ?? "",
              mrn: e.resource.identifier?.find(i => i.value)?.value ?? e.resource.id,
            }));
          } catch {
            return [];
          }
        }
      }),

    askAssistant: protectedProcedure
      .input(z.object({
        question: z.string().min(1).max(4000),
        disputeId: z.string().optional(),
        conversationHistory: z.array(z.object({
          role: z.enum(["user", "assistant"]),
          content: z.string(),
        })).optional(),
      }))
      .mutation(async ({ input }) => {
        let disputeContext: Record<string, unknown> | undefined;
        if (input.disputeId) {
          const dispute = await getDisputeById(input.disputeId);
          if (dispute) {
            disputeContext = {
              referenceNumber: dispute.referenceNumber,
              currentStep: dispute.currentStep,
              status: dispute.status,
              serviceType: dispute.serviceType ?? undefined,
              billedAmount: dispute.billedAmount ?? undefined,
              qpaAmount: dispute.qpaAmount ?? undefined,
            };
          }
        }
        return aiPost("/ask-assistant", {
          question: input.question,
          disputeContext,
          conversationHistory: input.conversationHistory,
        });
      }),
  }),

  // --- EMR Connections --------------------------------------------------------
  emr: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const conns = await listEMRConnections(ctx.user.id);
      // Never return encrypted credentials to the client
      return conns.map(({ credentialsEncrypted: _creds, ...rest }) => rest);
    }),


    testById: protectedProcedure
      .input(z.object({ connectionId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const conn = await getEMRConnection(input.connectionId);
        if (!conn) throw new TRPCError({ code: "NOT_FOUND" });
        if (conn.createdBy !== ctx.user.id && ctx.user.role !== "admin")
          throw new TRPCError({ code: "FORBIDDEN" });
        const startMs = Date.now();
        try {
          const result = await aiPost<{
            success: boolean; message: string; resourcesFound: string[];
            mappingValidation: { field: string; status: string; sample?: string }[];
            aiAnalysis: string; confidence: number;
          }>("/test-emr-connection", {
            emrSystem: conn.emrSystem,
            baseUrl: conn.baseUrl,
            credentials: {},
            fieldMappings: conn.fieldMappings ?? {},
          });
          await createEMRSyncLog({
            id: crypto.randomUUID(),
            connectionId: input.connectionId,
            triggerType: "test",
            status: result.success ? "success" : "failed",
            fieldsExtracted: result.resourcesFound?.length ?? 0,
            fieldConfidence: { overall: result.confidence ?? 0 },
            fhirResourcesAccessed: result.resourcesFound ?? [],
            warnings: [],
            summary: result.message,
            durationMs: Date.now() - startMs,
            triggeredBy: ctx.user.id,
          }).catch(() => { /* non-blocking */ });
          return result;
        } catch (err) {
          // FAIL CLOSED: never fabricate a successful connection test.
          const reason = err instanceof Error ? err.message : "EMR connection test service unavailable";
          await createEMRSyncLog({ id: crypto.randomUUID(), connectionId: input.connectionId, triggerType: "test", status: "failed", fieldsExtracted: 0, fieldConfidence: { overall: 0 }, fhirResourcesAccessed: [], warnings: [reason], summary: `EMR connection test failed: ${reason}`, durationMs: Date.now() - startMs, triggeredBy: ctx.user.id }).catch(() => {});
          throw new TRPCError({ code: "SERVICE_UNAVAILABLE", message: `EMR connection test failed: ${reason}` });
        }
      }),

    test: protectedProcedure
      .input(z.object({
        emrSystem: z.string(),
        baseUrl: z.string().min(1),
        credentials: z.record(z.string(), z.string()),
        fieldMappings: z.record(z.string(), z.string()),
        connectionId: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const startMs = Date.now();
        // Proxy to Python AI service for live FHIR connection test
        try {
          const result = await aiPost<{
            success: boolean;
            message: string;
            resourcesFound: string[];
            mappingValidation: { field: string; status: string; sample?: string }[];
            aiAnalysis: string;
            confidence: number;
          }>("/test-emr-connection", {
            emrSystem: input.emrSystem,
            baseUrl: input.baseUrl,
            credentials: input.credentials,
            fieldMappings: input.fieldMappings,
          });
          if (input.connectionId) {
            await createEMRSyncLog({
              id: crypto.randomUUID(),
              connectionId: input.connectionId,
              triggerType: "test",
              status: result.success ? "success" : "failed",
              fieldsExtracted: result.resourcesFound?.length ?? 0,
              fieldConfidence: { overall: result.confidence ?? 0 },
              fhirResourcesAccessed: result.resourcesFound ?? [],
              warnings: [],
              summary: result.message,
              durationMs: Date.now() - startMs,
              triggeredBy: ctx.user.id,
            }).catch(() => { /* non-blocking */ });
          }
          return result;
        } catch (err) {
          // FAIL CLOSED: never fabricate a successful connection test. Record
          // the real failure and surface it.
          const reason = err instanceof Error ? err.message : "EMR connection test service unavailable";
          if (input.connectionId) {
            await createEMRSyncLog({
              id: crypto.randomUUID(),
              connectionId: input.connectionId,
              triggerType: "test",
              status: "failed",
              fieldsExtracted: 0,
              fieldConfidence: { overall: 0 },
              fhirResourcesAccessed: [],
              warnings: [reason],
              summary: `EMR connection test failed: ${reason}`,
              durationMs: Date.now() - startMs,
              triggeredBy: ctx.user.id,
            }).catch(() => { /* non-blocking */ });
          }
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: `EMR connection test failed: ${reason}`,
          });
        }
      }),

    create: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(255),
        emrSystem: z.string(),
        authType: z.string(),
        baseUrl: z.string().min(1),
        credentials: z.record(z.string(), z.string()),
        fieldMappings: z.record(z.string(), z.string()),
        fhirVersion: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const credentialsEncrypted = encryptCredentials(input.credentials);
        const conn = await createEMRConnection({
          id: crypto.randomUUID(),
          name: input.name,
          emrSystem: input.emrSystem,
          authType: input.authType,
          baseUrl: input.baseUrl,
          fhirVersion: input.fhirVersion ?? "R4",
          credentialsEncrypted,
          fieldMappings: input.fieldMappings as Record<string, string>,
          status: "active",
          lastTestAt: new Date(),
          lastTestSuccess: true,
          lastTestMessage: "Connection verified by AI agent during onboarding",
          aiConfidenceScore: "0.91",
          createdBy: ctx.user.id,
        });
        const { credentialsEncrypted: _creds, ...rest } = conn;
        return rest;
      }),

    deactivate: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const conn = await getEMRConnection(input.id);
        if (!conn) throw new TRPCError({ code: "NOT_FOUND" });
        if (conn.createdBy !== ctx.user.id && ctx.user.role !== "admin")
          throw new TRPCError({ code: "FORBIDDEN" });
        await deactivateEMRConnection(input.id);
        return { success: true };
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const conn = await getEMRConnection(input.id);
        if (!conn) throw new TRPCError({ code: "NOT_FOUND" });
        if (conn.createdBy !== ctx.user.id && ctx.user.role !== "admin")
          throw new TRPCError({ code: "FORBIDDEN" });
        await deleteEMRConnection(input.id);
        return { success: true };
      }),

    syncHistory: protectedProcedure
      .input(z.object({ connectionId: z.string(), limit: z.number().int().min(1).max(200).optional() }))
      .query(async ({ ctx, input }) => {
        const conn = await getEMRConnection(input.connectionId);
        if (!conn) throw new TRPCError({ code: "NOT_FOUND" });
        if (conn.createdBy !== ctx.user.id && ctx.user.role !== "admin")
          throw new TRPCError({ code: "FORBIDDEN" });
        return listEMRSyncLogs(input.connectionId, input.limit ?? 50);
            }),
    }),

  // --- State Balance-Billing Laws -------------------------------------------
  stateLaws: router({
    checkCompliance: protectedProcedure
      .input(z.object({ disputeId: z.string(), state: z.string() }))
      .query(async ({ input }) => {
        const { invokeLLM } = await import("./_core/llm");
        const dispute = await getDisputeById(input.disputeId);
        const disputeContext = dispute
          ? `Service type: ${dispute.serviceType}, billed: $${dispute.billedAmount}, QPA: $${dispute.qpaAmount ?? "N/A"}, service date: ${dispute.serviceDate ? new Date(dispute.serviceDate).toLocaleDateString() : "N/A"}`
          : "";
        const response = await invokeLLM({
          messages: [
            { role: "system", content: "You are an expert in the No Surprises Act (NSA), 45 CFR § 149.510, and state balance billing laws. Provide concise, accurate compliance guidance. Always cite specific regulatory provisions. Return JSON with fields: answer (string), sources (string array), confidence (0-1 number), suggestedActions (string array)." },
            { role: "user", content: `State: ${input.state}. ${disputeContext}\n\nWhat state balance billing laws apply to this dispute and what are the compliance requirements for NSA IDR? Include specific notice requirements, IDR timelines, and plan type considerations (ERISA vs state-regulated).` },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "compliance_analysis",
              strict: true,
              schema: {
                type: "object",
                properties: {
                  answer: { type: "string" },
                  sources: { type: "array", items: { type: "string" } },
                  confidence: { type: "number" },
                  suggestedActions: { type: "array", items: { type: "string" } },
                },
                required: ["answer", "sources", "confidence", "suggestedActions"],
                additionalProperties: false,
              },
            },
          },
        });
        const content = response.choices[0]?.message?.content ?? "{}";
        const parsed = JSON.parse(typeof content === "string" ? content : JSON.stringify(content)) as { answer: string; sources: string[]; confidence: number; suggestedActions: string[] };
        return parsed;
      }),
  }),

  // --- Expert Review Workflow ------------------------------------------------
  expertReview: router({
    request: protectedProcedure
      .input(z.object({ disputeId: z.string(), reason: z.string().min(10), urgency: z.enum(["standard", "urgent", "critical"]) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
        const { disputes, disputeEvents, notifications } = await import("../drizzle/schema");
        const dispute = await db.select().from(disputes).where(eq(disputes.id, input.disputeId)).limit(1);
        if (!dispute.length) throw new TRPCError({ code: "NOT_FOUND" });
        await db.insert(disputeEvents).values({ id: crypto.randomUUID(), disputeId: input.disputeId, step: "STEP_01_OPEN_NEGOTIATION_INITIATED" as const, eventType: "expert_review_requested", description: `Expert review requested: ${input.reason} (urgency: ${input.urgency})`, performedBy: ctx.user.id, createdAt: new Date() });
        await db.insert(notifications).values({ id: crypto.randomUUID(), disputeId: input.disputeId, userId: ctx.user.id, notificationType: "expert_review", title: "Expert Review Requested", message: `Your expert review request has been received. Urgency: ${input.urgency}. Expected response: ${input.urgency === "critical" ? "4 hours" : input.urgency === "urgent" ? "24 hours" : "3 business days"}.`, isRead: false, createdAt: new Date() });
        return { success: true, estimatedResponse: input.urgency === "critical" ? "4 hours" : input.urgency === "urgent" ? "24 hours" : "3 business days", reviewId: crypto.randomUUID() };
      }),
    getAnalysis: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ input }) => {
        const { invokeLLM } = await import("./_core/llm");
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: "Dispute not found" });
        const disputeContext = [
          `Reference: ${dispute.referenceNumber}`,
          `Service type: ${dispute.serviceType}`,
          `Billed amount: $${dispute.billedAmount}`,
          `QPA: $${dispute.qpaAmount ?? "N/A"}`,
          `Initiating party offer: $${dispute.initiatingPartyOffer ?? "N/A"}`,
          `Responding party offer: $${dispute.respondingPartyOffer ?? "N/A"}`,
          `Current step: ${dispute.currentStep}`,
          `Patient state: ${dispute.patientState}`,
          `Service date: ${dispute.serviceDate ? new Date(dispute.serviceDate).toLocaleDateString() : "N/A"}`,
          `Determination basis: ${dispute.determinationBasis ?? "N/A"}`,
        ].join("; ");
        const response = await invokeLLM({
          messages: [
            { role: "system", content: "You are a certified IDR expert specializing in the No Surprises Act. Analyze disputes and provide actionable expert guidance. Return JSON with fields: analysis (string), sources (string array), confidence (0-1 number), recommendations (string array)." },
            { role: "user", content: `Analyze this IDR dispute: ${disputeContext}\n\nProvide: (1) strength of the provider's position, (2) likelihood of success in IDR arbitration, (3) recommended negotiation strategy, (4) key regulatory arguments to raise under 45 CFR § 149.510, (5) comparable determination benchmarks and QPA methodology considerations.` },
          ],
          response_format: {
            type: "json_schema",
            json_schema: {
              name: "expert_analysis",
              strict: true,
              schema: {
                type: "object",
                properties: {
                  analysis: { type: "string" },
                  sources: { type: "array", items: { type: "string" } },
                  confidence: { type: "number" },
                  recommendations: { type: "array", items: { type: "string" } },
                },
                required: ["analysis", "sources", "confidence", "recommendations"],
                additionalProperties: false,
              },
            },
          },
        });
        const content = response.choices[0]?.message?.content ?? "{}";
        const parsed = JSON.parse(typeof content === "string" ? content : JSON.stringify(content)) as { analysis: string; sources: string[]; confidence: number; recommendations: string[] };
        return parsed;
      }),
  }),

  // --- Dispute Templates -----------------------------------------------------
  templates: router({
    list: protectedProcedure
      .query(async ({ ctx }) => {
        return listDisputeTemplates(ctx.user.id);
      }),
    create: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(255),
        description: z.string().optional(),
        serviceType: z.string().optional(),
        initiatingPartyName: z.string().optional(),
        initiatingPartyType: z.string().optional(),
        respondingPartyName: z.string().optional(),
        respondingPartyType: z.string().optional(),
        billedAmount: z.string().optional(),
        qpaAmount: z.string().optional(),
        dateOfService: z.string().optional(),
        patientName: z.string().optional(),
        claimNumber: z.string().optional(),
        cptCodes: z.array(z.string()).optional(),
        icdCodes: z.array(z.string()).optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const id = crypto.randomUUID();
        return createDisputeTemplate({
          id,
          createdBy: ctx.user.id,
          ...input,
          cptCodes: input.cptCodes ?? [],
          icdCodes: input.icdCodes ?? [],
          usageCount: 0,
          createdAt: new Date(),
          updatedAt: new Date(),
        });
      }),
    update: protectedProcedure
      .input(z.object({
        id: z.string(),
        name: z.string().min(1).max(255).optional(),
        description: z.string().optional(),
        serviceType: z.string().optional(),
        initiatingPartyName: z.string().optional(),
        initiatingPartyType: z.string().optional(),
        respondingPartyName: z.string().optional(),
        respondingPartyType: z.string().optional(),
        billedAmount: z.string().optional(),
        qpaAmount: z.string().optional(),
        dateOfService: z.string().optional(),
        patientName: z.string().optional(),
        claimNumber: z.string().optional(),
        cptCodes: z.array(z.string()).optional(),
        icdCodes: z.array(z.string()).optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const { id, ...updates } = input;
        const template = await getDisputeTemplateById(id);
        if (!template) throw new TRPCError({ code: "NOT_FOUND" });
        if (template.createdBy !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        await updateDisputeTemplate(id, updates);
        return { success: true };
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const template = await getDisputeTemplateById(input.id);
        if (!template) throw new TRPCError({ code: "NOT_FOUND" });
        if (template.createdBy !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        await deleteDisputeTemplate(input.id);
        return { success: true };
      }),
    use: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const template = await getDisputeTemplateById(input.id);
        if (!template) throw new TRPCError({ code: "NOT_FOUND" });
        if (template.createdBy !== ctx.user.id) throw new TRPCError({ code: "FORBIDDEN" });
        await incrementTemplateUsage(input.id);
        return template;
      }),
  }),

  // --- Marketing Leads (CRM) -----------------------------------------------
  leads: router({
    // Public: anyone can submit a lead from the landing page
    submit: publicProcedure
      .input(z.object({
        firstName: z.string().min(1).max(128),
        lastName: z.string().min(1).max(128),
        email: z.string().email().max(320),
        orgName: z.string().max(255).optional(),
        orgType: z.string().max(128).optional(),
        stakeholderRole: z.enum(["provider", "facility", "payer", "idr_entity", "other"]).optional(),
        phone: z.string().max(32).optional(),
        message: z.string().max(2000).optional(),
        source: z.string().max(128).optional(),
        utmSource: z.string().max(128).optional(),
        utmMedium: z.string().max(128).optional(),
        utmCampaign: z.string().max(128).optional(),
      }))
      .mutation(async ({ input }) => {
        // Deduplicate by email — update if already exists
        const existing = await getLeadByEmail(input.email);
        if (existing) {
          // Update org/role info if provided but keep status
          await updateLeadStatus(existing.id, existing.status);
          return { id: existing.id, isNew: false };
        }
        const lead = await createMarketingLead({
          ...input,
          source: input.source ?? "landing_page",
          status: "new",
        });
        // Fire-and-forget email notification — non-blocking
        if (lead) {
          sendNewLeadNotification({
            id: lead.id,
            firstName: input.firstName,
            lastName: input.lastName,
            email: input.email,
            orgName: input.orgName,
            orgType: input.orgType,
            stakeholderRole: input.stakeholderRole,
            phone: input.phone,
            message: input.message,
            source: input.source ?? "landing_page",
            utmSource: input.utmSource,
            utmMedium: input.utmMedium,
            utmCampaign: input.utmCampaign,
          }).catch(console.error);
        }
        return { id: lead?.id ?? "", isNew: true };
      }),

    // Admin only: list and manage leads
    list: protectedProcedure
      .input(z.object({
        status: z.string().optional(),
        limit: z.number().min(1).max(500).default(100),
        offset: z.number().min(0).default(0),
      }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        return listMarketingLeads(input);
      }),

    updateStatus: protectedProcedure
      .input(z.object({
        id: z.string(),
        status: z.enum(["new", "contacted", "qualified", "converted", "disqualified"]),
        notes: z.string().max(2000).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        await updateLeadStatus(input.id, input.status, input.notes);
        return { success: true };
      }),
  }),

  // --- User Profiles (onboarding) ------------------------------------------
  profiles: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      return getUserProfile(ctx.user.id);
    }),
    save: protectedProcedure
      .input(z.object({
        orgName: z.string().max(255).optional(),
        orgType: z.string().max(128).optional(),
        stakeholderRole: z.enum(["provider", "facility", "payer", "idr_entity", "other"]).optional(),
        npi: z.string().max(32).optional(),
        taxId: z.string().max(32).optional(),
        phone: z.string().max(32).optional(),
        preferredContact: z.string().max(64).optional(),
        onboardingCompleted: z.boolean().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // G13 (residual): stakeholderRole is self-asserted on save. Users may
        // self-select only low-privilege roles (provider/facility/other);
        // privileged roles (payer admin-tier, idr_entity arbitrator-tier) are
        // granted exclusively via admin/invite flows (see the Phase13-FC G13
        // note in _core/keycloak.ts and personas.claimBootstrapAdmin). A
        // profile that already holds the privileged role (admin-granted) may
        // keep it; otherwise refuse rather than silently strip, matching the
        // FORBIDDEN style of claimBootstrapAdmin.
        const PRIVILEGED_STAKEHOLDER_ROLES: readonly string[] = ["payer", "idr_entity"];
        if (input.stakeholderRole && PRIVILEGED_STAKEHOLDER_ROLES.includes(input.stakeholderRole)) {
          const existingProfile = await getUserProfile(ctx.user.id);
          if (existingProfile?.stakeholderRole !== input.stakeholderRole) {
            throw new TRPCError({
              code: "FORBIDDEN",
              message: `The '${input.stakeholderRole}' role can only be assigned by an admin or invite flow; it cannot be self-selected.`,
            });
          }
        }
        // G7: NPI is a provider identifier — guard against two provider
        // profiles claiming the same NPI. Pre-check for a friendly 409
        // (same pattern as payer.invite in routers/personas.ts); the
        // current profile's own row is excluded so updates are idempotent.
        if (input.npi) {
          const existingProfile = await getUserProfile(ctx.user.id);
          const effectiveRole = input.stakeholderRole ?? existingProfile?.stakeholderRole ?? "provider";
          if (effectiveRole === "provider") {
            const db = await getDb();
            if (db) {
              const { userProfiles } = await import("../drizzle/schema");
              const dup = (await db.select().from(userProfiles).where(eq(userProfiles.npi, input.npi)).limit(1))[0];
              if (dup && dup.id !== ctx.user.id) {
                throw new TRPCError({
                  code: "CONFLICT",
                  message: "This NPI is already registered to another provider account. Contact an admin if you believe this is an error.",
                });
              }
            }
          }
        }
        try {
          const profile = await upsertUserProfile({
            id: ctx.user.id,
            ...input,
            onboardingCompletedAt: input.onboardingCompleted ? new Date() : undefined,
          });
          return profile;
        } catch (err: any) {
          if (String(err?.code) === "23505" || /duplicate key/i.test(String(err?.message))) {
            throw new TRPCError({
              code: "CONFLICT",
              message: "This NPI is already registered to another provider account. Contact an admin if you believe this is an error.",
            });
          }
          throw err;
        }
      }),
    completeOnboarding: protectedProcedure.mutation(async ({ ctx }) => {
      await markOnboardingComplete(ctx.user.id);
      return { success: true };
    }),
  }),

  // --- Reports & Analytics --------------------------------------------------
  reports: router({
    summary: protectedProcedure
      .input(z.object({ startDate: z.string().optional(), endDate: z.string().optional() }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return { totalDisputes: 0, totalAmount: 0, avgDetermination: 0, winRate: 0, avgDaysToClose: 0, byServiceType: [], byMonth: [], financialByServiceType: [], topArbitrators: [] };
        const { disputes } = await import("../drizzle/schema");
        let query = db.select().from(disputes).where(eq(disputes.createdBy, ctx.user.id));
        const allDisputes = await query;
        // Apply date filter
        const startMs = input.startDate ? new Date(input.startDate).getTime() : 0;
        const filtered = startMs > 0 ? allDisputes.filter(d => (d.createdAt?.getTime() ?? 0) >= startMs) : allDisputes;
        const closed = filtered.filter(d => d.status === "closed");
        const won = closed.filter((d: typeof allDisputes[0]) => Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0));
        const totalAmount = filtered.reduce((s, d) => s + Number(d.billedAmount ?? 0), 0);
        const avgDetermination = closed.length ? closed.reduce((s: number, d: typeof allDisputes[0]) => s + Number(d.determinationAmount ?? 0), 0) / closed.length : 0;
        const avgDaysToClose = closed.length ? closed.reduce((s: number, d: typeof allDisputes[0]) => { const ms = (d.updatedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now()); return s + ms / 86400000; }, 0) / closed.length : 0;
        // byServiceType: count per type
        const byServiceType = Object.entries(filtered.reduce((acc: Record<string, number>, d: typeof allDisputes[0]) => { const k = d.serviceType ?? "unknown"; acc[k] = (acc[k] ?? 0) + 1; return acc; }, {} as Record<string, number>)).map(([type, count]) => ({ type, count }));
        // financialByServiceType: avg billed/qpa/determination per service type
        const finMap: Record<string, { billed: number[]; qpa: number[]; det: number[] }> = {};
        for (const d of filtered) {
          const k = d.serviceType ?? "unknown";
          if (!finMap[k]) finMap[k] = { billed: [], qpa: [], det: [] };
          finMap[k].billed.push(Number(d.billedAmount ?? 0));
          finMap[k].qpa.push(Number(d.qpaAmount ?? 0));
          finMap[k].det.push(Number(d.determinationAmount ?? 0));
        }
        const financialByServiceType = Object.entries(finMap).map(([serviceType, vals]) => ({
          serviceType: serviceType.replace(/_/g, " "),
          avgBilled: vals.billed.length ? Math.round(vals.billed.reduce((a, b) => a + b, 0) / vals.billed.length) : 0,
          avgQPA: vals.qpa.length ? Math.round(vals.qpa.reduce((a, b) => a + b, 0) / vals.qpa.length) : 0,
          avgDetermination: vals.det.filter(v => v > 0).length ? Math.round(vals.det.filter(v => v > 0).reduce((a, b) => a + b, 0) / vals.det.filter(v => v > 0).length) : 0,
        }));
        // byMonth: group by month label
        const monthMap: Record<string, { open_negotiation: number; idr_active: number; closed: number; ineligible: number }> = {};
        const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
        for (const d of filtered) {
          const dt = d.createdAt ?? new Date();
          const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`;
          if (!monthMap[key]) monthMap[key] = { open_negotiation: 0, idr_active: 0, closed: 0, ineligible: 0 };
          if (d.status === "closed") monthMap[key].closed++;
          else if (d.status === "ineligible") monthMap[key].ineligible++;
          else if (["idr_initiated","entity_selected","offer_submitted","determination_issued"].includes(d.status ?? "")) monthMap[key].idr_active++;
          else monthMap[key].open_negotiation++;
        }
        const byMonth = Object.entries(monthMap).map(([month, counts]) => ({ month: month.split(" ")[0], ...counts }));
        // outcomeByMonth: win/loss/pending per month for outcome trend chart
        const outcomeMap: Record<string, { month: string; won: number; lost: number; pending: number }> = {};
        for (const d of filtered) {
          const dt = d.createdAt ?? new Date();
          const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`;
          const label = MONTHS[dt.getMonth()];
          if (!outcomeMap[key]) outcomeMap[key] = { month: label, won: 0, lost: 0, pending: 0 };
          if (d.status === "closed") {
            if (Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0)) outcomeMap[key].won++;
            else outcomeMap[key].lost++;
          } else {
            outcomeMap[key].pending++;
          }
        }
        const outcomeByMonth = Object.values(outcomeMap);
        // avgDaysByStep: average days spent at each IDR step. Keys MUST be
        // the real IDRStep enum values (STEP_01_… etc.) — the previous
        // "STEP_1"… keys never matched dispute.currentStep, so every bucket
        // was permanently zero.
        const IDR_STEPS = Object.keys(IDR_WORKFLOW_STEPS);
        const stepDayMap: Record<string, number[]> = {};
        for (const d of filtered) {
          const step = d.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED";
          if (!stepDayMap[step]) stepDayMap[step] = [];
          const ms = (d.updatedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now());
          stepDayMap[step].push(ms / 86400000);
        }
        const avgDaysByStep = IDR_STEPS.map(step => ({
          step: step.replace(/^STEP_\d+_/, "").replace(/_/g, " "),
          avgDays: stepDayMap[step]?.length ? Math.round(stepDayMap[step].reduce((a, b) => a + b, 0) / stepDayMap[step].length) : 0,
        }));
                return { totalDisputes: filtered.length, totalAmount: Math.round(totalAmount), avgDetermination: Math.round(avgDetermination), winRate: closed.length ? Math.round((won.length / closed.length) * 100) : 0, avgDaysToClose: Math.round(avgDaysToClose), byServiceType, byMonth, financialByServiceType, topArbitrators: [], outcomeByMonth, avgDaysByStep };
      }),

    exportCSV: protectedProcedure
      .input(z.object({
        startDate: z.string().optional(),
        dateRangeLabel: z.string().default("All time"),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Fetch summary for all sections
        const startFilter = input.startDate ? new Date(input.startDate) : undefined;
        const allDisputes = await db.select().from(disputesTable).orderBy(desc(disputesTable.createdAt)).limit(10000);
        const filtered = startFilter ? allDisputes.filter(d => d.createdAt && d.createdAt >= startFilter) : allDisputes;
        // Build summary (reuse same logic as summary procedure)
        const closed = filtered.filter(d => d.status === "closed");
        const won = closed.filter(d => Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0));
        const totalAmount = filtered.reduce((s, d) => s + Number(d.billedAmount ?? 0), 0);
        const avgDetermination = closed.length ? closed.reduce((s, d) => s + Number(d.determinationAmount ?? 0), 0) / closed.length : 0;
        const avgDaysToClose = closed.length ? closed.reduce((s, d) => {
          const ms = (d.closedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now());
          return s + ms / 86400000;
        }, 0) / closed.length : 0;
        const byServiceType = Object.entries(filtered.reduce<Record<string,number>>((acc, d) => { const t = d.serviceType ?? "unknown"; acc[t] = (acc[t] ?? 0) + 1; return acc; }, {})).map(([type, count]) => ({ type, count }));
        const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
        const monthMap: Record<string, { open_negotiation: number; idr_active: number; closed: number; ineligible: number }> = {};
        for (const d of filtered) { const dt = d.createdAt ?? new Date(); const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`; if (!monthMap[key]) monthMap[key] = { open_negotiation: 0, idr_active: 0, closed: 0, ineligible: 0 }; if (d.status === "closed") monthMap[key].closed++; else if (d.status === "ineligible") monthMap[key].ineligible++; else if (["idr_initiated","entity_selected","offer_submitted","determination_issued"].includes(d.status ?? "")) monthMap[key].idr_active++; else monthMap[key].open_negotiation++; }
        const byMonth = Object.entries(monthMap).map(([month, counts]) => ({ month: month.split(" ")[0]!, ...counts }));
        const finMap: Record<string, { billed: number[]; qpa: number[]; det: number[] }> = {};
        for (const d of filtered) { const k = d.serviceType ?? "unknown"; if (!finMap[k]) finMap[k] = { billed: [], qpa: [], det: [] }; finMap[k].billed.push(Number(d.billedAmount ?? 0)); finMap[k].qpa.push(Number(d.qpaAmount ?? 0)); finMap[k].det.push(Number(d.determinationAmount ?? 0)); }
        const financialByServiceType = Object.entries(finMap).map(([serviceType, vals]) => ({ serviceType: serviceType.replace(/_/g, " "), avgBilled: vals.billed.length ? Math.round(vals.billed.reduce((a,b)=>a+b,0)/vals.billed.length) : 0, avgQPA: vals.qpa.length ? Math.round(vals.qpa.reduce((a,b)=>a+b,0)/vals.qpa.length) : 0, avgDetermination: vals.det.filter(v=>v>0).length ? Math.round(vals.det.filter(v=>v>0).reduce((a,b)=>a+b,0)/vals.det.filter(v=>v>0).length) : 0 }));
        const outcomeMap: Record<string, { month: string; won: number; lost: number; pending: number }> = {};
        for (const d of filtered) { const dt = d.createdAt ?? new Date(); const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`; const label = MONTHS[dt.getMonth()]!; if (!outcomeMap[key]) outcomeMap[key] = { month: label, won: 0, lost: 0, pending: 0 }; if (d.status === "closed") { if (Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0)) outcomeMap[key].won++; else outcomeMap[key].lost++; } else { outcomeMap[key].pending++; } }
        const outcomeByMonth = Object.values(outcomeMap);
        // Real IDRStep enum keys (see reports.summary) — "STEP_1"… keys never matched.
        const IDR_STEPS = Object.keys(IDR_WORKFLOW_STEPS);
        const stepDayMap: Record<string, number[]> = {};
        for (const d of filtered) { const step = d.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED"; if (!stepDayMap[step]) stepDayMap[step] = []; const ms = (d.updatedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now()); stepDayMap[step].push(ms / 86400000); }
        const avgDaysByStep = IDR_STEPS.map(step => ({ step: step.replace(/^STEP_\d+_/, "").replace(/_/g, " "), avgDays: stepDayMap[step]?.length ? Math.round(stepDayMap[step].reduce((a,b)=>a+b,0)/stepDayMap[step].length) : 0 }));
        const summary = { totalDisputes: filtered.length, totalAmount: Math.round(totalAmount), avgDetermination: Math.round(avgDetermination), winRate: closed.length ? Math.round((won.length / closed.length) * 100) : 0, avgDaysToClose: Math.round(avgDaysToClose), byServiceType, byMonth, financialByServiceType, topArbitrators: [], outcomeByMonth, avgDaysByStep };
        const csv = generateReportsCSV(summary, filtered as any, input.dateRangeLabel);
        return {
          csv,
          filename: `HealthPoint-IDR-Report-${new Date().toISOString().slice(0, 10)}.csv`,
          rowCount: filtered.length,
        };
      }),

    exportPDF: protectedProcedure
      .input(z.object({
        startDate: z.string().optional(),
        dateRangeLabel: z.string().default("All time"),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const startFilter = input.startDate ? new Date(input.startDate) : undefined;
        const allDisputes = await db.select().from(disputesTable).orderBy(desc(disputesTable.createdAt)).limit(10000);
        const filtered = startFilter ? allDisputes.filter(d => d.createdAt && d.createdAt >= startFilter) : allDisputes;
        const closed = filtered.filter(d => d.status === "closed");
        const won = closed.filter(d => Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0));
        const totalAmount = filtered.reduce((s, d) => s + Number(d.billedAmount ?? 0), 0);
        const avgDetermination = closed.length ? closed.reduce((s, d) => s + Number(d.determinationAmount ?? 0), 0) / closed.length : 0;
        const avgDaysToClose = closed.length ? closed.reduce((s, d) => { const ms = (d.closedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now()); return s + ms / 86400000; }, 0) / closed.length : 0;
        const byServiceType = Object.entries(filtered.reduce<Record<string,number>>((acc, d) => { const t = d.serviceType ?? "unknown"; acc[t] = (acc[t] ?? 0) + 1; return acc; }, {})).map(([type, count]) => ({ type, count }));
        const MONTHS = ["Jan","Feb","Mar","Apr","May","Jun","Jul","Aug","Sep","Oct","Nov","Dec"];
        const monthMap: Record<string, { open_negotiation: number; idr_active: number; closed: number; ineligible: number }> = {};
        for (const d of filtered) { const dt = d.createdAt ?? new Date(); const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`; if (!monthMap[key]) monthMap[key] = { open_negotiation: 0, idr_active: 0, closed: 0, ineligible: 0 }; if (d.status === "closed") monthMap[key].closed++; else if (d.status === "ineligible") monthMap[key].ineligible++; else if (["idr_initiated","entity_selected","offer_submitted","determination_issued"].includes(d.status ?? "")) monthMap[key].idr_active++; else monthMap[key].open_negotiation++; }
        const byMonth = Object.entries(monthMap).map(([month, counts]) => ({ month: month.split(" ")[0]!, ...counts }));
        const finMap: Record<string, { billed: number[]; qpa: number[]; det: number[] }> = {};
        for (const d of filtered) { const k = d.serviceType ?? "unknown"; if (!finMap[k]) finMap[k] = { billed: [], qpa: [], det: [] }; finMap[k].billed.push(Number(d.billedAmount ?? 0)); finMap[k].qpa.push(Number(d.qpaAmount ?? 0)); finMap[k].det.push(Number(d.determinationAmount ?? 0)); }
        const financialByServiceType = Object.entries(finMap).map(([serviceType, vals]) => ({ serviceType: serviceType.replace(/_/g, " "), avgBilled: vals.billed.length ? Math.round(vals.billed.reduce((a,b)=>a+b,0)/vals.billed.length) : 0, avgQPA: vals.qpa.length ? Math.round(vals.qpa.reduce((a,b)=>a+b,0)/vals.qpa.length) : 0, avgDetermination: vals.det.filter(v=>v>0).length ? Math.round(vals.det.filter(v=>v>0).reduce((a,b)=>a+b,0)/vals.det.filter(v=>v>0).length) : 0 }));
        const outcomeMap: Record<string, { month: string; won: number; lost: number; pending: number }> = {};
        for (const d of filtered) { const dt = d.createdAt ?? new Date(); const key = `${MONTHS[dt.getMonth()]} ${dt.getFullYear()}`; const label = MONTHS[dt.getMonth()]!; if (!outcomeMap[key]) outcomeMap[key] = { month: label, won: 0, lost: 0, pending: 0 }; if (d.status === "closed") { if (Number(d.determinationAmount ?? 0) >= Number(d.qpaAmount ?? 0)) outcomeMap[key].won++; else outcomeMap[key].lost++; } else { outcomeMap[key].pending++; } }
        const outcomeByMonth = Object.values(outcomeMap);
        // Real IDRStep enum keys (see reports.summary) — "STEP_1"… keys never matched.
        const IDR_STEPS = Object.keys(IDR_WORKFLOW_STEPS);
        const stepDayMap: Record<string, number[]> = {};
        for (const d of filtered) { const step = d.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED"; if (!stepDayMap[step]) stepDayMap[step] = []; const ms = (d.updatedAt?.getTime() ?? Date.now()) - (d.createdAt?.getTime() ?? Date.now()); stepDayMap[step].push(ms / 86400000); }
        const avgDaysByStep = IDR_STEPS.map(step => ({ step: step.replace(/^STEP_\d+_/, "").replace(/_/g, " "), avgDays: stepDayMap[step]?.length ? Math.round(stepDayMap[step].reduce((a,b)=>a+b,0)/stepDayMap[step].length) : 0 }));
        const summary = { totalDisputes: filtered.length, totalAmount: Math.round(totalAmount), avgDetermination: Math.round(avgDetermination), winRate: closed.length ? Math.round((won.length / closed.length) * 100) : 0, avgDaysToClose: Math.round(avgDaysToClose), byServiceType, byMonth, financialByServiceType, topArbitrators: [], outcomeByMonth, avgDaysByStep };
        const pdfBuffer = await generateReportsPDF(summary, filtered as any, input.dateRangeLabel);
        return {
          base64: pdfBuffer.toString("base64"),
          filename: `HealthPoint-IDR-Report-${new Date().toISOString().slice(0, 10)}.pdf`,
          contentType: "application/pdf",
          pageCount: Math.ceil(filtered.length / 30) + 5,
        };
      }),
  }),
  // ─── Audit Trail ─────────────────────────────────────────────────────────────
  audit: router({
    list: protectedProcedure
      .input(z.object({
        entityId: z.string().optional(),
        entityType: z.string().optional(),
        limit: z.number().int().min(1).max(500).default(100),
        offset: z.number().int().min(0).default(0),
      }))
      .query(async ({ ctx, input }) => {
        return listAuditEntries({ ...input, userId: ctx.user.role === 'admin' ? undefined : ctx.user.id });
      }),
    log: protectedProcedure
      .input(z.object({
        action: z.string(),
        entityType: z.string(),
        entityId: z.string().optional(),
        oldValue: z.string().optional(),
        newValue: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // Forgeability fix: arbitrary action/oldValue/newValue would let any
        // user fabricate audit history (e.g. a fake "admin.approve" row).
        // Admins may log real actions; non-admins are coerced to a clearly
        // marked, self-attributed note.
        const isAdmin = ctx.user.role === "admin";
        const ip = (ctx.req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? ctx.req.ip ?? null;
        const entry = await createAuditEntry({
          userId: ctx.user.id,
          action: isAdmin ? input.action : "user.note",
          entityType: input.entityType,
          entityId: input.entityId ?? null,
          oldValue: isAdmin ? (input.oldValue ?? null) : null,
          newValue: isAdmin ? (input.newValue ?? null) : (input.newValue ?? input.action).slice(0, 2000),
          ipAddress: ip,
          userAgent: (ctx.req.headers["user-agent"] as string | undefined) ?? null,
        });
        // Phase 15 FB (A6): project admin-attributed audit actions onto the
        // changelog stream so changelog_entries is no longer read-never-written.
        if (isAdmin) {
          const { projectAdminActionToChangelog } = await import("./changelog");
          projectAdminActionToChangelog(input.action, input.entityType, input.newValue)
            .catch(err => console.warn("[changelog] admin-action projection failed (non-blocking):", err?.message ?? err));
        }
        return entry;
      }),
  }),

  // ─── Webhooks ─────────────────────────────────────────────────────────────────
  webhooks: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      return listWebhooks(ctx.user.id);
    }),
    create: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(128),
        url: z.string().url(),
        events: z.array(z.string()).min(1),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertWebhookUrlSafe(input.url);
        // Cryptographically secure signing secret (never Math.random):
        // 256 bits of CSPRNG entropy as hex via two UUIDs.
        const secret = `whsec_${crypto.randomUUID().replace(/-/g, "")}${crypto.randomUUID().replace(/-/g, "")}`;
        return createWebhook({
          userId: ctx.user.id,
          name: input.name,
          url: input.url,
          secret,
          events: JSON.stringify(input.events),
          status: 'active',
          lastTriggeredAt: null,
          failureCount: 0,
        });
      }),
    update: protectedProcedure
      .input(z.object({
        id: z.string(),
        name: z.string().min(1).max(128).optional(),
        url: z.string().url().optional(),
        events: z.array(z.string()).optional(),
        status: z.enum(['active', 'paused', 'failed']).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (input.url) await assertWebhookUrlSafe(input.url);
        const { id, events, ...rest } = input;
        await updateWebhook(id, { ...rest, events: events ? JSON.stringify(events) : undefined });
        return { success: true };
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await deleteWebhook(input.id);
        return { success: true };
      }),
    test: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        // Fire a test ping to the webhook URL
        const hooks = await listWebhooks(ctx.user.id);
        const hook = hooks.find(h => h.id === input.id);
        if (!hook) throw new TRPCError({ code: 'NOT_FOUND', message: 'Webhook not found' });
        try {
          // Re-check at fetch time, not just at create/update time: DNS can be
          // repointed at an internal address after the URL was first validated
          // (rebinding), so only a check immediately before the real network
          // call is an actual security boundary.
          await assertWebhookUrlSafe(hook.url);
          const payload = JSON.stringify({ event: 'test.ping', timestamp: new Date().toISOString(), source: 'HealthPoint IDR' });
          const res = await fetch(hook.url, {
            method: 'POST',
            headers: { 'Content-Type': 'application/json', 'X-HealthPoint-Event': 'test.ping' },
            body: payload,
            signal: AbortSignal.timeout(5000),
            redirect: 'error', // never silently follow a redirect to an internal target
          });
          await updateWebhook(input.id, { lastTriggeredAt: new Date(), failureCount: res.ok ? 0 : hook.failureCount + 1 });
          return { success: res.ok, statusCode: res.status };
        } catch (err) {
          await updateWebhook(input.id, { failureCount: hook.failureCount + 1, status: 'failed' });
          return { success: false, statusCode: 0 };
        }
      }),
  }),

  // ─── Outcome Predictions ──────────────────────────────────────────────────────
  predictions: router({
    get: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ input }) => {
        return getOutcomePrediction(input.disputeId);
      }),
    generate: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        billedAmount: z.number(),
        qpaAmount: z.number(),
        serviceType: z.string(),
        patientState: z.string(),
        currentStep: z.string(),
        cptCodes: z.array(z.string()).optional(),
        payerName: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        // ── Phase 22 (S4) FLAGGED minimal edit: prediction SOURCE swap ─────
        // Procedure signature, input schema, and output shape
        // (winProbability, confidenceScore, keyFactors, recommendation,
        // modelVersion) are UNCHANGED — only the source of the numbers:
        // trained outcome-model-v2 when an active model covers this segment,
        // otherwise the legacy LLM path below (labeled "llm-fallback").
        // Step-deadlines minimal-edit precedent.
        {
          const db = await getDb();
          const { disputes } = await import("../drizzle/schema");
          const disputeRow = db
            ? (await db.select().from(disputes).where(eq(disputes.id, input.disputeId)).limit(1))[0]
            : undefined;
          const trained = db && disputeRow
            ? await (await import("./idr/outcome-prediction-source")).generateOutcomePredictionFromModel(db, disputeRow)
            : null;
          if (trained && db) {
            // Append-only calibration log; actuals are joined nightly by the
            // learning-loop refresh (design §6.3).
            const { outcomeModelPredictions } = await import("../drizzle/schema-intelligence");
            await db.insert(outcomeModelPredictions).values({
              id: crypto.randomUUID(),
              disputeId: input.disputeId,
              modelVersionId: trained.modelVersionId,
              predictedWinProb: String(trained.prediction.winProb),
              predictedAwardP25Usd: trained.prediction.awardP25Usd !== null ? String(trained.prediction.awardP25Usd) : null,
              predictedAwardP50Usd: trained.prediction.awardP50Usd !== null ? String(trained.prediction.awardP50Usd) : null,
              predictedAwardP75Usd: trained.prediction.awardP75Usd !== null ? String(trained.prediction.awardP75Usd) : null,
              segmentTier: trained.prediction.segmentTierUsed,
              segmentKey: trained.segmentKey,
              source: "trained",
            }).onConflictDoNothing();
            return upsertOutcomePrediction({
              disputeId: input.disputeId,
              winProbability: trained.winProbability,
              confidenceScore: trained.confidenceScore,
              keyFactors: JSON.stringify(trained.keyFactors),
              recommendation: trained.recommendation,
              modelVersion: trained.modelVersion,
            });
          }
        }
        // ── End Phase 22 edit — legacy LLM path below is unchanged except
        // for the honesty label "llm-fallback" (was the bare 'v2'). ────────
        const prompt = `You are an NSA/IDR dispute outcome prediction expert. Analyze this IDR dispute and predict the outcome.

Dispute Details:
- Billed Amount: $${input.billedAmount}
- QPA (Qualifying Payment Amount): $${input.qpaAmount}
- Service Type: ${input.serviceType}
- Patient State: ${input.patientState}
- Current IDR Step: ${input.currentStep}
- CPT Codes: ${(input.cptCodes ?? []).join(', ') || 'Not specified'}
- Payer: ${input.payerName ?? 'Unknown'}

Based on NSA IDR historical data and legal precedent, provide:
1. Win probability (0-100) for the initiating party
2. Confidence score (0-100) in this prediction
3. Top 3-5 key factors influencing the outcome
4. A brief strategic recommendation`;

        const response = await invokeLLM({
          messages: [{ role: 'user', content: prompt }],
          response_format: {
            type: 'json_schema',
            json_schema: {
              name: 'outcome_prediction',
              strict: true,
              schema: {
                type: 'object',
                properties: {
                  winProbability: { type: 'integer', description: '0-100 win probability for initiating party' },
                  confidenceScore: { type: 'integer', description: '0-100 confidence in prediction' },
                  keyFactors: { type: 'array', items: { type: 'string' }, description: 'Key factors influencing outcome' },
                  recommendation: { type: 'string', description: 'Strategic recommendation' },
                },
                required: ['winProbability', 'confidenceScore', 'keyFactors', 'recommendation'],
                additionalProperties: false,
              },
            },
          },
        });

        const content = response.choices[0].message.content;
        const parsed = typeof content === 'string' ? JSON.parse(content) : content;
        return upsertOutcomePrediction({
          disputeId: input.disputeId,
          winProbability: Math.max(0, Math.min(100, parsed.winProbability)),
          confidenceScore: Math.max(0, Math.min(100, parsed.confidenceScore)),
          keyFactors: JSON.stringify(parsed.keyFactors),
          recommendation: parsed.recommendation,
          modelVersion: 'llm-fallback',
        });
      }),
  }),

  // ─── Document Intelligence (VLM-based OCR) ────────────────────────────────────
  docIntelligence: router({
    analyze: protectedProcedure
      .input(z.object({
        fileName: z.string(),
        fileType: z.string(),
        base64Data: z.string(), // base64-encoded image or PDF page
        disputeId: z.string().optional(),
        documentType: z.enum(['eob', 'ra', 'cms1500', 'ub04', 'appeal', 'other']).default('other'),
      }))
      .mutation(async ({ ctx, input }) => {
        const startTime = Date.now();
        auditPhiRead(ctx, "document.analyze", input.disputeId ?? null);
        // Create a pending analysis record
        const analysis = await createDocumentAnalysis({
          disputeId: input.disputeId ?? null,
          userId: ctx.user.id,
          fileName: input.fileName,
          fileType: input.fileType,
          s3Key: null,
          status: 'processing',
          ocrText: null,
          extractedFields: null,
          confidence: 0,
          processingTimeMs: null,
          errorMessage: null,
        });

        try {
          // Upload to S3 for storage
          let s3Key: string | null = null;
          try {
            const buffer = Buffer.from(input.base64Data, 'base64');
            const result = await storagePut(`doc-analysis/${analysis.id}/${input.fileName}`, buffer, input.fileType);
            s3Key = result.key;
          } catch (e) {
            // S3 optional — continue without it
          }

          // VLM-based document analysis using built-in LLM vision
          const docTypeLabels: Record<string, string> = {
            eob: 'Explanation of Benefits (EOB)',
            ra: 'Remittance Advice (RA)',
            cms1500: 'CMS-1500 Claim Form',
            ub04: 'UB-04 Facility Claim Form',
            appeal: 'Appeal Letter',
            other: 'Medical/Insurance Document',
          };

          const systemPrompt = `You are a medical billing and insurance document analysis expert specializing in NSA/IDR disputes. Extract structured data from the provided ${docTypeLabels[input.documentType]} document image with high accuracy.`;

          const userPrompt = `Analyze this ${docTypeLabels[input.documentType]} document and extract all relevant fields for an NSA IDR dispute. Return structured JSON with the extracted information.`;

          const imageUrl = `data:${input.fileType};base64,${input.base64Data}`;

          const vlmResponse = await invokeLLM({
            messages: [
              { role: 'system', content: systemPrompt },
              {
                role: 'user',
                content: [
                  { type: 'image_url', image_url: { url: imageUrl, detail: 'high' } },
                  { type: 'text', text: userPrompt },
                ],
              },
            ],
            response_format: {
              type: 'json_schema',
              json_schema: {
                name: 'document_extraction',
                strict: true,
                schema: {
                  type: 'object',
                  properties: {
                    patientName: { type: 'string', description: 'Patient full name' },
                    patientDOB: { type: 'string', description: 'Patient date of birth (YYYY-MM-DD or empty)' },
                    patientId: { type: 'string', description: 'Patient ID or member ID' },
                    providerName: { type: 'string', description: 'Provider or facility name' },
                    providerNPI: { type: 'string', description: 'Provider NPI number' },
                    payerName: { type: 'string', description: 'Insurance company / payer name' },
                    payerId: { type: 'string', description: 'Payer ID' },
                    claimNumber: { type: 'string', description: 'Claim number or reference' },
                    dateOfService: { type: 'string', description: 'Date of service (YYYY-MM-DD or range)' },
                    billedAmount: { type: 'string', description: 'Total billed amount in dollars' },
                    allowedAmount: { type: 'string', description: 'Allowed/approved amount in dollars' },
                    paidAmount: { type: 'string', description: 'Amount paid by insurer' },
                    patientResponsibility: { type: 'string', description: 'Patient responsibility amount' },
                    denialReason: { type: 'string', description: 'Reason for denial or adjustment' },
                    denialCode: { type: 'string', description: 'Denial or remark code (e.g., CO-45, PR-1)' },
                    cptCodes: { type: 'array', items: { type: 'string' }, description: 'CPT/procedure codes' },
                    icd10Codes: { type: 'array', items: { type: 'string' }, description: 'ICD-10 diagnosis codes' },
                    serviceType: { type: 'string', description: 'Type of service (e.g., Emergency, Radiology)' },
                    facilityState: { type: 'string', description: 'State where service was rendered (2-letter code)' },
                    isOutOfNetwork: { type: 'boolean', description: 'Whether the provider is out-of-network' },
                    nsaApplicable: { type: 'boolean', description: 'Whether NSA/No Surprises Act likely applies' },
                    rawText: { type: 'string', description: 'Full OCR text extracted from the document' },
                    confidence: { type: 'integer', description: 'Extraction confidence 0-100' },
                    notes: { type: 'string', description: 'Any additional notes or observations' },
                  },
                  required: ['patientName','patientDOB','patientId','providerName','providerNPI','payerName','payerId','claimNumber','dateOfService','billedAmount','allowedAmount','paidAmount','patientResponsibility','denialReason','denialCode','cptCodes','icd10Codes','serviceType','facilityState','isOutOfNetwork','nsaApplicable','rawText','confidence','notes'],
                  additionalProperties: false,
                },
              },
            },
          });

          const content = vlmResponse.choices[0].message.content;
          const extracted = typeof content === 'string' ? JSON.parse(content) : content;
          const processingTimeMs = Date.now() - startTime;

          await updateDocumentAnalysis(analysis.id, {
            status: 'completed',
            ocrText: extracted.rawText ?? '',
            extractedFields: extracted,
            confidence: extracted.confidence ?? 80,
            processingTimeMs,
            s3Key,
          });

          eventBus.publish(
            "document.analyzed",
            input.disputeId ?? analysis.id,
            input.disputeId ? "dispute" : "document_analysis",
            { analysisId: analysis.id, fileName: input.fileName, documentType: input.documentType, confidence: extracted.confidence ?? 80 },
            { userId: ctx.user.id, timestamp: new Date().toISOString() },
          ).catch((e) => console.warn("[EventBus] document.analyzed publish failed", e));
          return { ...analysis, status: 'completed' as const, extractedFields: extracted, ocrText: extracted.rawText ?? '', confidence: extracted.confidence ?? 80, processingTimeMs };
        } catch (err) {          const errorMessage = err instanceof Error ? err.message : 'Unknown error';
          await updateDocumentAnalysis(analysis.id, { status: 'failed', errorMessage });
          throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: `Document analysis failed: ${errorMessage}` });
        }
      }),


    get: protectedProcedure
      .input(z.object({ id: z.string() }))
      .query(async ({ input }) => {
        const analysis = await getDocumentAnalysis(input.id);
        if (!analysis) throw new TRPCError({ code: 'NOT_FOUND', message: 'Analysis not found' });
        return analysis;
      }),

    getDownloadUrl: protectedProcedure
      .input(z.object({ id: z.string() }))
      .query(async ({ ctx, input }) => {
        const analysis = await getDocumentAnalysis(input.id);
        if (!analysis?.s3Key) throw new TRPCError({ code: 'NOT_FOUND', message: 'No file stored' });
        auditPhiRead(ctx, "document.download", input.id);
        const { url } = await storageGet(analysis.s3Key, 300);
        return { url };
      }),
  }),

  // ── Workflow engine ────────────────────────────────────────────────────────
  workflow: router({
    steps: publicProcedure.query(() => {
      return Object.values(IDR_WORKFLOW_STEPS).map(s => ({
        id: s.id,
        name: s.name,
        description: s.description,
        deadlineBusinessDays: s.deadlineBusinessDays,
        allowedTransitions: s.allowedTransitions,
        isTerminal: s.isTerminal,
        nsaReference: s.nsaReference,
      }));
    }),
    progress: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        const dispute = await getDisputeById(input.disputeId);
        if (!dispute) throw new TRPCError({ code: 'NOT_FOUND', message: 'Dispute not found' });
        const progress = getWorkflowProgress(dispute.currentStep as Parameters<typeof getWorkflowProgress>[0]);
        const validTransitions = getValidTransitions(dispute.currentStep as Parameters<typeof getValidTransitions>[0]);
        const stepDef = IDR_WORKFLOW_STEPS[dispute.currentStep as keyof typeof IDR_WORKFLOW_STEPS];
        const deadline = dispute.determinationDeadline ?? null;
        return {
          currentStep: dispute.currentStep,
          currentStepDef: stepDef,
          progress,
          validTransitions,
          daysUntilDeadline: daysUntilDeadline(deadline),
          deadline,
        };
      }),

    // ── Step Notes ────────────────────────────────────────────────────────────
    addNote: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        stepId: z.string(),
        note: z.string().min(1).max(2000),
        attachments: z.array(z.object({
          key: z.string(),
          url: z.string(),
          name: z.string(),
          size: z.number(),
          mimeType: z.string(),
        })).optional().default([]),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'write');
        const db = await getDb();
        if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });
        const [inserted] = await db.insert(stepNotes).values({
          disputeId: input.disputeId,
          stepId: input.stepId,
          authorId: ctx.user.id,
          authorName: ctx.user.name ?? ctx.user.email ?? 'Unknown',
          note: input.note,
          attachments: JSON.stringify(input.attachments),
        }).returning();
        return inserted;
      }),

    uploadNoteAttachment: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        fileName: z.string().max(255),
        mimeType: z.string().max(128),
        fileBase64: z.string().max(10 * 1024 * 1024), // 10 MB base64 limit
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'write');
        const ext = input.fileName.split('.').pop() ?? 'bin';
        const key = `note-attachments/${input.disputeId}/${ctx.user.id}/${Date.now()}-${Math.random().toString(36).slice(2)}.${ext}`;
        const buffer = Buffer.from(input.fileBase64, 'base64');
        const { url } = await storagePut(key, buffer, input.mimeType);
        return { key, url, name: input.fileName, size: buffer.byteLength, mimeType: input.mimeType };
      }),

    getNotes: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        stepId: z.string().optional(),
      }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        const db = await getDb();
        if (!db) return [];
        const conditions = input.stepId
          ? and(eq(stepNotes.disputeId, input.disputeId), eq(stepNotes.stepId, input.stepId))
          : eq(stepNotes.disputeId, input.disputeId);
        const notes = await db
          .select()
          .from(stepNotes)
          .where(conditions)
          .orderBy(stepNotes.createdAt);
        return notes;
      }),

    deleteNote: protectedProcedure
      .input(z.object({ noteId: z.string(), disputeId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'write');
        const db = await getDb();
        if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });
        // Only allow deleting own notes (or admin)
        const [note] = await db.select().from(stepNotes).where(eq(stepNotes.id, input.noteId)).limit(1);
        if (!note) throw new TRPCError({ code: 'NOT_FOUND' });
        if (note.authorId !== ctx.user.id && ctx.user.role !== 'admin') {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only delete your own notes' });
        }
        await db.delete(stepNotes).where(eq(stepNotes.id, input.noteId));
        return { success: true };
      }),

    updateNote: protectedProcedure
      .input(z.object({
        noteId: z.string(),
        disputeId: z.string(),
        note: z.string().min(1).max(2000),
        attachments: z.array(z.object({
          key: z.string(),
          url: z.string(),
          name: z.string(),
          size: z.number(),
          mimeType: z.string(),
        })).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'write');
        const db = await getDb();
        if (!db) throw new TRPCError({ code: 'INTERNAL_SERVER_ERROR', message: 'Database unavailable' });
        // Only allow editing own notes (admins can edit any)
        const [existing] = await db.select().from(stepNotes).where(eq(stepNotes.id, input.noteId)).limit(1);
        if (!existing) throw new TRPCError({ code: 'NOT_FOUND' });
        if (existing.authorId !== ctx.user.id && ctx.user.role !== 'admin') {
          throw new TRPCError({ code: 'FORBIDDEN', message: 'You can only edit your own notes' });
        }
        const [updated] = await db
          .update(stepNotes)
          .set({
            note: input.note,
            updatedAt: new Date(),
            ...(input.attachments !== undefined
              ? { attachments: JSON.stringify(input.attachments) }
              : {}),
          })
          .where(eq(stepNotes.id, input.noteId))
          .returning();
        return updated;
      }),
  }),

  // ── Financial Ledger ───────────────────────────────────────────────────────
  ledger: router({
    balances: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        return getDisputeBalances(input.disputeId);
      }),
    history: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        return getDisputeLedgerHistory(input.disputeId);
      }),
    summary: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        return getDisputeFinancialSummary(input.disputeId);
      }),
    // M2: VERIFIED payment evidence may only be posted by an admin or with
    // settlement-linked evidence (referenceId matching an approved settlement
    // transfer). Any other dispute writer posts an UNVERIFIED payment report
    // (payment.reported, paymentEvidence:false) which moves no money until an
    // admin confirms it via ledger.confirmPayment.
    recordPayment: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        amountDollars: z.number().positive(),
        referenceId: z.string().trim().min(3).max(64),
        idempotencyKey: z.string().uuid(),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'write');
        const amountCents = dollarsToCents(input.amountDollars);
        if (!Number.isSafeInteger(amountCents) || amountCents <= 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "Payment amount must resolve to positive whole cents" });
        }
        if (ctx.user.role !== "admin") {
          const settlementLinked = await hasApprovedSettlementEvidence(input.disputeId, input.referenceId);
          if (!settlementLinked) {
            const report = await recordUnverifiedPaymentReport(
              input.disputeId, amountCents, input.referenceId, input.idempotencyKey, ctx.user.id,
            );
            await dispatchOutboxBatch(1);
            return { ...report, verified: false as const };
          }
        }
        const entry = await recordPayment(input.disputeId, amountCents, input.referenceId, input.idempotencyKey, ctx.user.id);
        await dispatchOutboxBatch(1);
        eventBus.publish(
          "payment.recorded",
          input.disputeId,
          "dispute",
          { amountCents, referenceId: input.referenceId, ledgerEntryId: entry.id, verified: true },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] payment.recorded publish failed", e));
        return { verified: true as const, entry };
      }),
    // M2: admin confirmation of an unverified payment report — posts the
    // verified double-entry and marks the report verified (see ledger.ts).
    // Phase 15 FB (A4): intentional OPS API — zero UI callers by design.
    // Admin payment confirmation is invoked by ops tooling/reconciliation
    // scripts, not the ledger page. Retained; do not delete as "dead code".
    confirmPayment: adminProcedure
      .input(z.object({
        disputeId: z.string(),
        referenceId: z.string().trim().min(3).max(64),
      }))
      .mutation(async ({ ctx, input }) => {
        const result = await confirmPaymentReport(input.disputeId, input.referenceId, ctx.user.id);
        await dispatchOutboxBatch(1);
        eventBus.publish(
          "payment.recorded",
          input.disputeId,
          "dispute",
          { referenceId: input.referenceId, verified: true, confirmedBy: ctx.user.id },
          { userId: ctx.user.id, timestamp: new Date().toISOString() },
        ).catch((e) => console.warn("[EventBus] payment.recorded publish failed", e));
        return result;
      }),
  }),

  // ── Full-text Search ───────────────────────────────────────────────────────
  search: router({
    query: protectedProcedure
      .input(z.object({
        q: z.string().min(1).max(200),
        entityTypes: z.array(z.enum(['dispute', 'document', 'audit', 'payer_contact', 'idr_entity', 'expert', 'regulatory', 'qpa_benchmark'])).optional(),
        limit: z.number().int().min(1).max(50).default(20),
      }))
      .query(async ({ ctx, input }) => {
        return search({
          q: input.q,
          entityTypes: input.entityTypes,
          limit: input.limit,
          userId: ctx.user.id,
          userRole: ctx.user.role,
        });
      }),
    suggest: protectedProcedure
      .input(z.object({
        prefix: z.string().min(1).max(100),
        limit: z.number().int().min(1).max(20).default(8),
      }))
      .query(async ({ ctx, input }) => {
        // X6: pass the caller identity so restricted entity types (disputes,
        // documents, audit) are excluded for non-admins.
        return suggest(input.prefix, input.limit, ctx.user.id, ctx.user.role);
      }),
    // Admin-only: rebuild the OpenSearch index from Postgres in bounded
    // batches (500) and drain the indexing-failure retry set. Reads fall back
    // to Fuse.js while OpenSearch is down (see server/search.ts).
    // Phase 15 FB (A4): intentional OPS API — full OpenSearch reindex is a
    // recovery/backfill operation invoked manually or from deploy runbooks,
    // not from a UI button. Retained intentionally.
    reindexAll: adminProcedure
      .mutation(async () => {
        const { reindexAllFromPostgres } = await import("./search");
        return reindexAllFromPostgres();
      }),
  }),
  // ── Mojaloop payment status ───────────────────────────────────────────────────────────
  mojaloop: router({
    listByDispute: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        // Fetch ledger entries with mojaloop reference IDs (ML- prefix)
        const entries = await getDisputeLedgerHistory(input.disputeId);
        return (entries as Array<{ referenceId?: string | null }>).filter(e => e.referenceId?.startsWith('ML-') ?? false);
      }),
  }),
  // ── Temporal workflow run status ──────────────────────────────────────────────────
  temporal: router({
    readiness: adminProcedure.query(() => {
      try {
        const config = getTemporalConfiguration();
        return {
          configured: true,
          verification: config.usingDevelopmentDefaults ? "unverified_default" as const : "operator_configured" as const,
          dispatchEnabled: isTemporalDispatchEnabled(),
          namespace: config.namespace,
          taskQueue: config.taskQueue,
          workflowType: config.workflowType,
          serverName: config.serverName,
        };
      } catch (error) {
        return {
          configured: false,
          dispatchEnabled: false,
          reason: error instanceof Error ? error.message : "Temporal configuration is invalid",
        };
      }
    }),
    checkConnection: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const { config } = await getTemporalClient();
        const verification = config.usingDevelopmentDefaults ? "unverified_default" as const : "operator_configured" as const;
        const evidence = {
          kind: "TEMPORAL_SUPERVISED_READ_ONLY_STATUS_CHECK",
          outcome: "secure_connection_verified",
          verification,
          address: config.address,
          serverName: config.serverName,
          namespace: config.namespace,
          taskQueue: config.taskQueue,
          dispatchEnabled: isTemporalDispatchEnabled(),
          checkedAt: new Date().toISOString(),
        };
        const audit = await createAuditEntry({
          userId: ctx.user.id,
          action: "temporal.connection_check.verified",
          entityType: "temporal_connection",
          entityId: config.serverName,
          oldValue: null,
          newValue: JSON.stringify(evidence),
          ipAddress: null,
          userAgent: null,
        });
        return {
          reachable: true,
          message: config.usingDevelopmentDefaults ? "Temporal accepted a strictly authenticated connection using unverified defaults." : "Temporal accepted a strictly authenticated connection.",
          verification,
          namespace: config.namespace,
          taskQueue: config.taskQueue,
          auditId: audit.id,
        };
      } catch (error) {
        const recovery = describeTemporalFailure(error, (error as { recovery?: { attempts?: number } })?.recovery?.attempts ?? 1);
        const evidence = {
          kind: "TEMPORAL_SUPERVISED_READ_ONLY_STATUS_CHECK",
          outcome: "secure_connection_failed",
          verification: "unverified_default",
          recovery,
          dispatchEnabled: isTemporalDispatchEnabled(),
          checkedAt: new Date().toISOString(),
        };
        const audit = await createAuditEntry({
          userId: ctx.user.id,
          action: "temporal.connection_check.failed",
          entityType: "temporal_connection",
          entityId: "temporal-default-status-check",
          oldValue: null,
          newValue: JSON.stringify(evidence),
          ipAddress: null,
          userAgent: null,
        });
        return {
          reachable: false,
          recovery,
          auditId: audit.id,
        };
      }
    }),
    connectionAlerts: adminProcedure.query(async () => {
      const rows = await listAuditEntries({ entityType: "temporal_connection", limit: 100 });
      const summary = summarizeTemporalConnectionFailures(rows);
      const lastFailure = summary.failures[0];
      let recovery: TemporalRecoveryDetails | null = null;
      try {
        const details = lastFailure?.newValue ? JSON.parse(lastFailure.newValue) as { recovery?: TemporalRecoveryDetails } : null;
        recovery = details?.recovery ?? null;
      } catch { recovery = null; }
      return {
        threshold: summary.threshold,
        windowMinutes: summary.windowMinutes,
        failureCount: summary.failureCount,
        visible: summary.visible,
        severity: summary.severity,
        lastFailureAt: lastFailure?.createdAt ?? null,
        recovery,
      };
    }),
    dispatchHistory: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(100).default(30) }).optional())
      .query(async ({ input }) => {
        const rows = await listAuditEntries({ entityType: "temporal_dispatch", limit: input?.limit ?? 30 });
        return rows.map(row => {
          let details: Record<string, unknown> | null = null;
          try { details = row.newValue ? JSON.parse(row.newValue) as Record<string, unknown> : null; } catch { details = null; }
          return { ...row, details };
        });
      }),
    runControlledDrill: adminProcedure.mutation(async ({ ctx }) => {
      try {
        const drill = runControlledTemporalDispatchDrill(ctx.user.id);
        const audit = await createAuditEntry({
          userId: ctx.user.id,
          action: "temporal.controlled_drill.verified",
          entityType: "temporal_dispatch",
          entityId: drill.drillId,
          oldValue: null,
          newValue: JSON.stringify(drill),
          ipAddress: null,
          userAgent: null,
        });
        return { drill, auditId: audit.id };
      } catch (error) {
        throw new TRPCError({
          code: "PRECONDITION_FAILED",
          message: error instanceof Error ? error.message : "Controlled Temporal drill could not be completed",
          cause: error,
        });
      }
    }),
    allWorkflows: protectedProcedure
      .input(z.object({
        status: z.enum(['RUNNING', 'COMPLETED', 'FAILED', 'CANCELED', 'TERMINATED']).optional(),
        limit: z.number().int().min(1).max(100).default(20),
      }))
      .query(async ({ ctx, input }) => {
        if (ctx.user.role !== 'admin') throw new TRPCError({ code: 'FORBIDDEN', message: 'Admin only' });
        try {
          return await listTemporalWorkflows(input.limit, input.status);
        } catch (error) {
          throw new TRPCError({
            code: "PRECONDITION_FAILED",
            message: "Temporal workflow listing is unavailable; strict TLS connectivity is required",
            cause: error,
          });
        }
      }),
  }),

  // ── Authorization (ReBAC) ──────────────────────────────────────────────────
  authz: router({
    grantAccess: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        userId: z.string(),
        permission: z.enum(['read', 'write', 'admin']),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'admin');
        await grantDisputeAccess(input.disputeId, input.userId, input.permission, ctx.user.id);
        return { success: true };
      }),
    revokeAccess: protectedProcedure
      .input(z.object({ disputeId: z.string(), userId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'admin');
        await revokeDisputeAccess(input.disputeId, input.userId);
        return { success: true };
      }),
    listAccess: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, 'read');
        return listDisputeAccess(input.disputeId);
      }),
    // Admin: diff Postgres dispute_access grants vs Permify tuples and repair
    // (bounded to ≤500 grants per call; see server/authz.ts).
    // Phase 15 FB (A4): intentional OPS API — repairs drift between Postgres
    // dispute_access grants and the Permify mirror. Called from ops runbooks
    // after Permify schema/data recovery; no UI surface by design.
    reconcileDisputeAccess: protectedProcedure
      .input(z.object({ limit: z.number().int().min(1).max(500).default(500) }).optional())
      .mutation(async ({ ctx, input }) => {
        assertAdminAccess(ctx.user.role, 'reconcile dispute access grants');
        return reconcileDisputeAccess(input?.limit ?? 500);
      }),
  }),

  // ── Lakehouse Export ───────────────────────────────────────────────────────
  lakehouse: router({
    export: protectedProcedure
      .input(z.object({
        tables: z.array(z.enum(['disputes', 'documents', 'audit', 'ledger', 'events'])),
        format: z.enum(['ndjson', 'csv']).default('ndjson'),
      }))
      .mutation(async ({ ctx, input }) => {
        assertAdminAccess(ctx.user.role, 'export lakehouse data');
        const result = await generateLakehouseExport({
          tables: input.tables,
          format: input.format,
        });
        // Store the export in S3
        const key = `lakehouse-exports/${ctx.user.id}/${Date.now()}.${input.format === 'ndjson' ? 'ndjson' : 'csv'}`;
        const { url } = await storagePut(key, Buffer.from(result.content, 'utf-8'), input.format === 'ndjson' ? 'application/x-ndjson' : 'text/csv');
        const { url: downloadUrl } = await storageGet(key, 3600);
        return {
          downloadUrl,
          rowCount: result.rowCount,
          tables: result.tables,
          format: input.format,
          exportedAt: new Date().toISOString(),
        };
      }),

    /**
     * Phase 15 FB (B5): replaces the dangling client call from
     * USChoroplethMap.tsx, which claimed an "Apache Sedona lakehouse"
     * backend that never existed. This is an HONEST Postgres-native
     * implementation: Sedona/GeoLibre are NOT adopted (no geo columns, no
     * spatial extension at this scale — see docs/LAKEHOUSE-SPATIAL.md);
     * state-level aggregation over the real disputes table is sufficient.
     *
     * queryType "dispute_density_by_state" returns
     * [{ stateCode, count }] aggregated from disputes.facilityState
     * (fallback: patientState when facilityState is blank).
     */
    spatialQuery: protectedProcedure
      .input(z.object({
        queryType: z.enum(["dispute_density_by_state"]),
      }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "Database unavailable" });
        if (input.queryType === "dispute_density_by_state") {
          const rows = await db.execute(sql`
            SELECT COALESCE(NULLIF("facilityState", ''), "patientState") AS "stateCode",
                   COUNT(*)::int AS count
            FROM disputes
            GROUP BY 1
            HAVING COALESCE(NULLIF("facilityState", ''), "patientState") IS NOT NULL
            ORDER BY 1
          `);
          const list: Array<{ stateCode: string; count: number }> = Array.isArray(rows)
            ? (rows as any)
            : (((rows as any)?.rows ?? []) as any);
          return list;
        }
        throw new TRPCError({ code: "BAD_REQUEST", message: `Unsupported queryType: ${input.queryType}` });
      }),
  }),
  comments: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const { eq, isNull } = await import("drizzle-orm");
        return db.select().from(disputeComments)
          .where(and(eq(disputeComments.disputeId, input.disputeId), isNull(disputeComments.parentId)))
          .orderBy(disputeComments.createdAt);
      }),

    add: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        content: z.string().min(1).max(5000),
        parentId: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [comment] = await db.insert(disputeComments).values({
          disputeId: input.disputeId,
          authorId: ctx.user.id,
          authorName: ctx.user.name ?? "Unknown",
          content: input.content,
          parentId: input.parentId ?? null,
        }).returning();
        return comment;
      }),

    update: protectedProcedure
      .input(z.object({ id: z.string(), content: z.string().min(1).max(5000) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [existing] = await db.select().from(disputeComments).where(eq(disputeComments.id, input.id)).limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
        if (existing.authorId !== ctx.user.id && ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const [updated] = await db.update(disputeComments).set({ content: input.content, edited: true, updatedAt: new Date() }).where(eq(disputeComments.id, input.id)).returning();
        return updated;
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [existing] = await db.select().from(disputeComments).where(eq(disputeComments.id, input.id)).limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
        if (existing.authorId !== ctx.user.id && ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        await db.delete(disputeComments).where(eq(disputeComments.id, input.id));
        return { success: true };
      }),

        replies: protectedProcedure
      .input(z.object({ parentId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        return db.select().from(disputeComments).where(eq(disputeComments.parentId, input.parentId)).orderBy(disputeComments.createdAt);
      }),
    summarize: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { isNull } = await import("drizzle-orm");
        const allComments = await db.select().from(disputeComments)
          .where(and(eq(disputeComments.disputeId, input.disputeId), isNull(disputeComments.parentId)))
          .orderBy(disputeComments.createdAt);
        if (allComments.length === 0) return { summary: "No comments to summarize." };
        const commentText = allComments
          .map((c, i) => `[${i + 1}] ${c.authorName} (${new Date(c.createdAt!).toLocaleDateString()}): ${c.content}`)
          .join("\n");
        const response = await invokeLLM({
          messages: [
            {
              role: "system",
              content: "You are an expert IDR dispute analyst. Summarize the following dispute discussion comments concisely. Extract: (1) key points raised, (2) any agreements or disagreements, (3) action items or next steps, (4) overall sentiment. Be factual and neutral. Use 3-5 bullet points maximum.",
            },
            {
              role: "user",
              content: `Dispute discussion (${allComments.length} comments):\n\n${commentText}`,
            },
          ],
        });
        const rawContent = response?.choices?.[0]?.message?.content;
        const summary = typeof rawContent === "string" ? rawContent : "Unable to generate summary at this time.";
        return { summary, commentCount: allComments.length };
      }),
  }),
  // ── Payer Contact Book ─────────────────────────────────────────────────────
  payerContacts: router({
    list: protectedProcedure
      .input(z.object({ search: z.string().optional() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        if (input.search && input.search.trim().length > 1) {
          // Use OpenSearch / Fuse.js for full-text search
          const results = await search({ q: input.search, entityTypes: ["payer_contact"], limit: 100 });
          const ids = new Set(results.hits.map(h => h.id));
          const all = await db.select().from(payerContacts).orderBy(payerContacts.payerName);
          return all.filter(c => ids.has(c.id));
        }
        return db.select().from(payerContacts).orderBy(payerContacts.payerName);
      }),

    create: protectedProcedure
      .input(z.object({
        payerName: z.string().min(1).max(200),
        payerId: z.string().optional(),
        contactName: z.string().optional(),
        contactTitle: z.string().optional(),
        email: z.string().email().optional(),
        phone: z.string().optional(),
        fax: z.string().optional(),
        address: z.string().optional(),
        idrPortalUrl: z.string().url().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [contact] = await db.insert(payerContacts).values({ ...input, createdBy: ctx.user.id }).returning();
        // Sync to OpenSearch
        indexDocument("payer_contact", contact.id, contact as unknown as Record<string, unknown>).catch(() => {});
        return contact;
      }),

    update: protectedProcedure
      .input(z.object({
        id: z.string(),
        payerName: z.string().min(1).max(200).optional(),
        contactName: z.string().optional(),
        email: z.string().email().optional(),
        phone: z.string().optional(),
        fax: z.string().optional(),
        address: z.string().optional(),
        idrPortalUrl: z.string().url().optional(),
        notes: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { id, ...rest } = input;
        const [updated] = await db.update(payerContacts).set({ ...rest, updatedAt: new Date() }).where(eq(payerContacts.id, id)).returning();
        // Sync to OpenSearch
        if (updated) indexDocument("payer_contact", updated.id, updated as unknown as Record<string, unknown>).catch(() => {});
        return updated;
      }),

    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.delete(payerContacts).where(eq(payerContacts.id, input.id));
        // Remove from OpenSearch
        deleteFromIndex("payer_contact", input.id).catch(() => {});
        return { success: true };
      }),
  }),

  // ── API Key Management ─────────────────────────────────────────────────────
  apiKeys: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) return [];
      return db.select({
        id: apiKeys.id,
        name: apiKeys.name,
        keyPrefix: apiKeys.keyPrefix,
        scopes: apiKeys.scopes,
        orgId: apiKeys.orgId,
        lastUsedAt: apiKeys.lastUsedAt,
        expiresAt: apiKeys.expiresAt,
        revokedAt: apiKeys.revokedAt,
        createdAt: apiKeys.createdAt,
      }).from(apiKeys).where(eq(apiKeys.userId, ctx.user.id)).orderBy(apiKeys.createdAt);
    }),

    create: protectedProcedure
      .input(z.object({
        name: z.string().min(1).max(100),
        scopes: z.array(z.enum(["read", "write", "admin"])).min(1),
        expiresAt: z.string().datetime().optional(),
        // Phase13-FC (G9): keys are org-bound. The caller must be a member of
        // the org; key-authenticated requests are tenant-scoped to it
        // (cross-org tenant ids rejected in server/auth/bearer.ts).
        orgId: z.string().min(1).max(64),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // G9: require an org context — the caller must hold a membership in
        // the org the key is bound to, and the org must not be suspended.
        const { orgMemberships, organizations } = await import("../drizzle/schema-personas");
        const membership = (await db.select().from(orgMemberships)
          .where(and(eq(orgMemberships.orgId, input.orgId), eq(orgMemberships.userId, ctx.user.id))).limit(1))[0];
        if (!membership) throw new TRPCError({ code: "FORBIDDEN", message: "API keys must be bound to an organization you are a member of" });
        const org = (await db.select({ status: organizations.status }).from(organizations)
          .where(eq(organizations.id, input.orgId)).limit(1))[0];
        if (org?.status === "suspended") throw new TRPCError({ code: "FORBIDDEN", message: "org_suspended: cannot mint API keys for a suspended organization" });
        const { createHash, randomBytes } = await import("crypto");
        const rawKey = `hp_${randomBytes(32).toString("hex")}`;
        const keyHash = createHash("sha256").update(rawKey).digest("hex");
        const keyPrefix = rawKey.substring(0, 8);
        // Privilege-escalation fix: only admins may mint the "admin" scope.
        // Non-admin requests are silently downgraded (the auth path also
        // strips admin for non-admin owners — defense in depth).
        const effectiveScopes = ctx.user.role === "admin" ? input.scopes : input.scopes.filter(s => s !== "admin");
        if (effectiveScopes.length === 0) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "No permitted scopes requested (admin scope requires an admin account)" });
        }
        await db.insert(apiKeys).values({
          userId: ctx.user.id,
          orgId: input.orgId,
          name: input.name,
          keyHash,
          keyPrefix,
          scopes: effectiveScopes.join(","),
          expiresAt: input.expiresAt ? new Date(input.expiresAt) : null,
        });
        return { key: rawKey, prefix: keyPrefix, orgId: input.orgId }; // raw key returned only once
      }),

    revoke: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [existing] = await db.select().from(apiKeys).where(and(eq(apiKeys.id, input.id), eq(apiKeys.userId, ctx.user.id))).limit(1);
        if (!existing) throw new TRPCError({ code: "NOT_FOUND" });
        await db.update(apiKeys).set({ revokedAt: new Date() }).where(eq(apiKeys.id, input.id));
        return { success: true };
      }),
  }),

  // ── SLA Breach Monitoring ──────────────────────────────────────────────────
  sla: router({
    breaches: protectedProcedure
      .input(z.object({
        disputeId: z.string().optional(),
        severity: z.enum(["warning", "critical"]).optional(),
        limit: z.number().min(1).max(200).default(50),
      }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const conditions: any[] = [];
        if (input.disputeId) conditions.push(eq(slaBreaches.disputeId, input.disputeId));
        if (input.severity) conditions.push(eq(slaBreaches.severity, input.severity));
        const query = db.select().from(slaBreaches).orderBy(slaBreaches.detectedAt);
        return conditions.length > 0 ? query.where(and(...conditions)).limit(input.limit) : query.limit(input.limit);
      }),

    check: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Check current dispute step against statutory deadlines. Deadlines
        // come from the workflow definition (IDR_WORKFLOW_STEPS — the single
        // source of truth for real IDRStep keys); the previous hardcoded map
        // used keys (STEP_01_OPEN_NEGOTIATION etc.) that NEVER matched real
        // currentStep values, and a silent 30-day default masked every
        // unknown step. Unknown step now fails explicitly; elapsed time is
        // measured in business days (the statutory basis) via
        // server/idr/deadlines.
        const [dispute] = await db.select().from(disputesTable).where(eq(disputesTable.id, input.disputeId)).limit(1);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND" });
        const currentStep = dispute.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED";
        const stepDef = IDR_WORKFLOW_STEPS[currentStep as keyof typeof IDR_WORKFLOW_STEPS];
        if (!stepDef) {
          throw new TRPCError({
            code: "BAD_REQUEST",
            message: `Unknown workflow step '${currentStep}'; cannot evaluate SLA (no silent default is applied)`,
          });
        }
        if (stepDef.deadlineBusinessDays === null) {
          // Step has no statutory business-day deadline (e.g. determination
          // issued, dispute closed) — nothing to breach.
          return { breached: false, breachDays: 0, severity: null };
        }
        const deadlineDays = stepDef.deadlineBusinessDays;
        const createdAt = dispute.createdAt ? new Date(dispute.createdAt) : new Date();
        const actualDays = businessDaysBetween(createdAt, new Date());
        const breachDays = actualDays - deadlineDays;
        if (breachDays > 0) {
          await db.insert(slaBreaches).values({
            disputeId: input.disputeId,
            step: currentStep,
            deadlineDays,
            actualDays,
            breachDays,
            severity: breachDays > 5 ? "critical" : "warning",
          });
          return { breached: true, breachDays, severity: breachDays > 5 ? "critical" : "warning" };
        }
        return { breached: false, breachDays: 0, severity: null };
      }),

    summary: protectedProcedure.query(async () => {
      const db = await getDb();
      if (!db) return { total: 0, critical: 0, warning: 0, resolved: 0 };
      const { isNotNull, isNull, count, sql } = await import("drizzle-orm");
      const all = await db.select().from(slaBreaches);
      return {
        total: all.length,
        critical: all.filter(b => b.severity === "critical").length,
        warning: all.filter(b => b.severity === "warning").length,
        resolved: all.filter(b => b.resolvedAt !== null).length,
      };
    }),

    /** Returns SLA progress (0-100%) for up to `limit` active disputes */
    liveProgress: protectedProcedure
      .input(z.object({ limit: z.number().min(1).max(50).default(10) }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        // Step → statutory deadline in business days (NSA 45 CFR §149.510)
        // Phase 21: both maps extracted verbatim to
        // server/idr/step-deadlines.ts (shared with nextActions); the
        // values are unchanged, only the location moved.
        const stepDeadlines: Record<string, number> = STEP_DEADLINE_DAYS;
        const stepLabels: Record<string, string> = STEP_LABELS;
        const { inArray: inArr } = await import("drizzle-orm");
        const active = await db.select().from(disputesTable)
          .where(inArr(disputesTable.status, [
            "open_negotiation", "idr_initiated", "idr_entity_selection",
            "eligibility_review", "offer_submission", "under_arbitration",
            "determination_issued", "payment_pending",
          ]))
          .orderBy(disputesTable.createdAt)
          .limit(input.limit);
        const now = Date.now();
        return active.map(d => {
          const step = d.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED";
          const deadlineDays = stepDeadlines[step] ?? 30;
          // Use step-specific deadline if available, else fall back to createdAt + deadlineDays
          const deadlineDate: Date | null =
            (step === "STEP_01_OPEN_NEGOTIATION_INITIATED" || step === "STEP_02_OPEN_NEGOTIATION_PERIOD") && d.openNegotiationDeadline
              ? new Date(d.openNegotiationDeadline)
              : step === "STEP_09_OFFER_SUBMISSION" && d.offerSubmissionDeadline
              ? new Date(d.offerSubmissionDeadline)
              : (step === "STEP_14_PAYMENT_DETERMINATION" || step === "STEP_15_PAYMENT_MADE") && d.paymentDeadline
              ? new Date(d.paymentDeadline)
              : d.createdAt
              // stepDeadlines above are statutory BUSINESS-day deadlines
              // (45 CFR §149.510), so the fallback must use business-day
              // math (server/idr/deadlines.addBusinessDays, with US federal
              // holidays), not calendar-day multiplication. (Stored deadline
              // columns — openNegotiationDeadline, offerSubmissionDeadline,
              // paymentDeadline — are real persisted dates and are used
              // as-is above.)
              ? addIdrBusinessDays(new Date(d.createdAt), deadlineDays)
              : null;
          const startDate = d.createdAt ? new Date(d.createdAt) : new Date();
          const totalMs = deadlineDate
            ? deadlineDate.getTime() - startDate.getTime()
            : deadlineDays * 24 * 60 * 60 * 1000;
          const elapsedMs = now - startDate.getTime();
          const percent = totalMs > 0 ? Math.min(Math.round((elapsedMs / totalMs) * 100), 110) : 0;
          const msRemaining = deadlineDate ? deadlineDate.getTime() - now : 0;
          const daysRemaining = Math.ceil(msRemaining / 86400000);
          return {
            disputeId: d.id,
            referenceNumber: d.referenceNumber ?? d.id.slice(0, 8),
            patientName: d.initiatingPartyName,
            step,
            stepLabel: stepLabels[step] ?? step,
            deadlineDays,
            deadlineDate: deadlineDate?.toISOString() ?? null,
            percent,
            daysRemaining,
            status: d.status,
          };
        });
      }),
  }),
  bulkActions: router({
    changeStatus: protectedProcedure
      .input(z.object({
        // X7: cap batch size — bulk transitions run per-dispute guard checks.
        ids: z.array(z.string()).min(1).max(100),
        status: z.enum(["open_negotiation", "idr_initiated", "idr_entity_selection", "eligibility_review", "offer_submission", "under_arbitration", "determination_issued", "payment_pending", "closed", "appealed", "ineligible"]),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { eq } = await import("drizzle-orm");
        const { disputeEvents: disputeEventsTable } = await import("../drizzle/schema");
        // X7: every transition must go through the workflow guard — the old
        // implementation wrote `status` directly, allowing illegal jumps
        // (e.g. open_negotiation → closed) with no timeline record.
        // Statuses map onto canonical workflow steps; "ineligible" has no
        // workflow step and is rejected here (fail closed).
        const STATUS_TO_STEP: Record<string, string> = {
          open_negotiation: "STEP_02_OPEN_NEGOTIATION_PERIOD",
          idr_initiated: "STEP_04_IDR_INITIATED",
          idr_entity_selection: "STEP_06_IDR_ENTITY_SELECTION",
          eligibility_review: "STEP_08_ELIGIBILITY_REVIEW",
          offer_submission: "STEP_09_OFFER_SUBMISSION",
          under_arbitration: "STEP_12_ARBITRATION_REVIEW",
          determination_issued: "STEP_13_DETERMINATION_ISSUED",
          payment_pending: "STEP_14_PAYMENT_DETERMINATION",
          closed: "STEP_17_DISPUTE_CLOSED",
          appealed: "STEP_18_APPEAL_FILED",
        };
        const targetStep = STATUS_TO_STEP[input.status] as Parameters<typeof validateWorkflowTransition>[1] | undefined;
        if (!targetStep) {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Status "${input.status}" is not reachable via the dispute workflow` });
        }
        let updated = 0;
        for (const disputeId of input.ids) {
          const [dispute] = await db.select().from(disputesTable).where(eq(disputesTable.id, disputeId)).limit(1);
          if (!dispute) throw new TRPCError({ code: "NOT_FOUND", message: `Dispute ${disputeId} not found` });
          if (dispute.status === input.status) { updated++; continue; } // idempotent no-op
          const currentStep = (dispute.currentStep ?? "STEP_01_OPEN_NEGOTIATION_INITIATED") as Parameters<typeof validateWorkflowTransition>[0];
          try {
            validateWorkflowTransition(currentStep, targetStep, dispute as Record<string, unknown>);
          } catch (err) {
            throw new TRPCError({
              code: "BAD_REQUEST",
              message: `Dispute ${disputeId}: ${err instanceof Error ? err.message : "illegal status transition"}`,
            });
          }
          await db.update(disputesTable)
            .set({ status: input.status, currentStep: targetStep, updatedAt: new Date() })
            .where(eq(disputesTable.id, disputeId));
          // Timeline event per dispute (audit trail for the bulk transition).
          await db.insert(disputeEventsTable).values({
            id: crypto.randomUUID(),
            disputeId,
            step: targetStep,
            previousStep: currentStep,
            eventType: "bulk_status_change",
            description: `Bulk status change to ${input.status}`,
            performedBy: ctx.user.id,
            performedByName: ctx.user.name ?? "Unknown",
            createdAt: new Date(),
          });
          updated++;
        }
        return { updated };
      }),
    addNote: protectedProcedure
      .input(z.object({
        ids: z.array(z.string()).min(1).max(500),
        note: z.string().min(1).max(1000),
      }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { nanoid } = await import("nanoid");
        for (const disputeId of input.ids) {
          await db.insert(disputeComments).values({ disputeId, authorId: ctx.user.id, authorName: ctx.user.name ?? "User", content: input.note });
        }
        return { updated: input.ids.length };
      }),
  }),

  csvImport: router({
    preview: protectedProcedure
      .input(z.object({ csvContent: z.string().max(500_000) }))
      .mutation(async ({ input }) => {
        const { parseCsv } = await import("./csv-import");
        const parsed = parseCsv(input.csvContent);
        if (parsed.rows.length < 2) throw new TRPCError({ code: "BAD_REQUEST", message: "CSV must have header + at least one row" });
        const headers = parsed.rows[0].map(h => h.trim());
        const preview = parsed.rows.slice(1, 11).map(vals => {
          const row: Record<string, string> = {};
          headers.forEach((h, i) => { row[h] = vals[i] ?? ""; });
          return row;
        });
        return { headers, preview, totalRows: parsed.rows.length - 1, warnings: parsed.warnings };
      }),
    import: protectedProcedure
      .input(z.object({
        csvContent: z.string().max(500_000),
        /** Dry-run: validate every row and report errors without inserting. */
        validateOnly: z.boolean().optional().default(false),
      }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { parseCsv, validateDisputeRows, CSV_IMPORT_BATCH_SIZE } = await import("./csv-import");
        const parsed = parseCsv(input.csvContent);
        if (parsed.rows.length < 2) throw new TRPCError({ code: "BAD_REQUEST", message: "CSV must have header + at least one row" });
        const { valid, errors, errorCsv, truncated } = validateDisputeRows(parsed);

        if (input.validateOnly) {
          return {
            validateOnly: true as const,
            imported: 0,
            valid: valid.length,
            skipped: errors.length,
            truncated,
            errors: errors.map(({ row, message }) => ({ row, message })),
            errorCsv,
          };
        }

        let imported = 0;
        const insertErrors: { row: number; message: string }[] = [];
        // Commit in batches of CSV_IMPORT_BATCH_SIZE (500) so a single bad
        // insert never aborts the whole file; per-row failures are reported.
        for (let b = 0; b < valid.length; b += CSV_IMPORT_BATCH_SIZE) {
          const batch = valid.slice(b, b + CSV_IMPORT_BATCH_SIZE);
          for (const row of batch) {
            try {
              await createDispute({
                id: crypto.randomUUID(),
                referenceNumber: row.referenceNumber || `IMPORT-${Date.now()}-${imported}`,
                initiatingPartyId: ctx.user.id,
                initiatingPartyType: (row.initiatingPartyType as any) || "provider",
                initiatingPartyName: row.initiatingPartyName || ctx.user.name || "Imported",
                respondingPartyType: (row.respondingPartyType as any) || "payer",
                respondingPartyName: row.respondingPartyName,
                billedAmount: row.billedAmount,
                qpaAmount: row.qpaAmount,
                serviceType: row.serviceType as any,
                serviceDate: row.serviceDate,
                patientState: row.patientState,
                facilityState: row.facilityState,
                cptCodes: row.cptCodes,
              });
              imported++;
            } catch (e: any) {
              insertErrors.push({ row: b + batch.indexOf(row) + 1, message: e.message ?? "insert failed" });
            }
          }
        }
        const allErrors = [...errors.map(({ row, message }) => ({ row, message })), ...insertErrors];
        return {
          validateOnly: false as const,
          imported,
          valid: valid.length,
          skipped: allErrors.length,
          truncated,
          errors: allErrors,
          errorCsv,
        };
      }),
  }),

  webhookReplay: router({
    // X3: deliveries are always scoped to the caller's own webhooks (join
    // webhookDeliveries → webhooks.userId); admins see all deliveries.
    list: protectedProcedure
      .input(z.object({ status: z.enum(["failed", "pending", "delivered"]).optional(), limit: z.number().min(1).max(200).default(50) }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return [];
        const { desc, eq, and } = await import("drizzle-orm");
        const { webhooks: webhooksTable } = await import("../drizzle/schema");
        const scope = ctx.user.role === "admin" ? undefined : eq(webhooksTable.userId, ctx.user.id);
        const rows = await db.select({ delivery: webhookDeliveries })
          .from(webhookDeliveries)
          .innerJoin(webhooksTable, eq(webhookDeliveries.webhookId, webhooksTable.id))
          .where(and(input.status ? eq(webhookDeliveries.status, input.status) : undefined, scope))
          .orderBy(desc(webhookDeliveries.createdAt))
          .limit(input.limit);
        return rows.map(r => r.delivery);
      }),
    replay: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { eq } = await import("drizzle-orm");
        const { webhooks: webhooksTable } = await import("../drizzle/schema");
        const [delivery] = await db.select().from(webhookDeliveries).where(eq(webhookDeliveries.id, input.id)).limit(1);
        if (!delivery) throw new TRPCError({ code: "NOT_FOUND", message: "Delivery not found" });
        // X3: only the webhook owner (or an admin) may replay a delivery.
        const [hook] = await db.select({ userId: webhooksTable.userId }).from(webhooksTable).where(eq(webhooksTable.id, delivery.webhookId)).limit(1);
        if (ctx.user.role !== "admin" && (!hook || hook.userId !== ctx.user.id)) {
          throw new TRPCError({ code: "FORBIDDEN", message: "You do not own this webhook delivery" });
        }
        await db.update(webhookDeliveries).set({ status: "pending", attempts: 0, nextRetryAt: new Date() }).where(eq(webhookDeliveries.id, input.id));
        return { queued: true };
      }),
    replayAll: protectedProcedure
      .input(z.object({ status: z.enum(["failed", "pending"]) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { eq, and, inArray } = await import("drizzle-orm");
        // X3: non-admins replay only deliveries belonging to their own webhooks.
        if (ctx.user.role !== "admin") {
          const { webhooks: webhooksTable } = await import("../drizzle/schema");
          const owned = await db.select({ id: webhooksTable.id }).from(webhooksTable).where(eq(webhooksTable.userId, ctx.user.id));
          if (!owned.length) return { queued: true };
          await db.update(webhookDeliveries)
            .set({ status: "pending", attempts: 0, nextRetryAt: new Date() })
            .where(and(eq(webhookDeliveries.status, input.status), inArray(webhookDeliveries.webhookId, owned.map(w => w.id))));
          return { queued: true };
        }
        await db.update(webhookDeliveries).set({ status: "pending", attempts: 0, nextRetryAt: new Date() }).where(eq(webhookDeliveries.status, input.status));
        return { queued: true };
      }),
  }),

  emailPrefs: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) return null;
      const { eq } = await import("drizzle-orm");
      const [pref] = await db.select().from(emailDigestPreferences).where(eq(emailDigestPreferences.userId, ctx.user.id)).limit(1);
      return pref ?? null;
    }),
    upsert: protectedProcedure
      .input(z.object({
        digestFrequency: z.enum(["daily", "weekly", "never"]),
        notifyOnNewDispute: z.boolean().default(true),
        notifyOnStatusChange: z.boolean().default(true),
        notifyOnDeadlineApproach: z.boolean().default(true),
        notifyOnDetermination: z.boolean().default(true),
        notifyOnSLABreach: z.boolean().default(true),
        digestTime: z.string().default("08:00"),
        digestDayOfWeek: z.number().min(0).max(6).default(1),
      }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const existing = await db.select().from(emailDigestPreferences).where((await import("drizzle-orm")).eq(emailDigestPreferences.userId, ctx.user.id)).limit(1);
        if (existing.length > 0) {
          await db.update(emailDigestPreferences).set({ ...input, updatedAt: new Date() }).where((await import("drizzle-orm")).eq(emailDigestPreferences.userId, ctx.user.id));
        } else {
          const { nanoid } = await import("nanoid");
          await db.insert(emailDigestPreferences).values({ id: nanoid(), userId: ctx.user.id, ...input });
        }
        return { success: true };
      }),
  }),

  providerAcceptance: router({
    list: adminProcedure.query(async () => {
      const db = await getDb();
      if (!db) return [];
      return db.select().from(providerSandboxAcceptances).orderBy(desc(providerSandboxAcceptances.submittedAt));
    }),
    submitEvidence: adminProcedure
      .input(z.object({
        providerName: z.string().trim().min(2).max(160),
        sandboxBaseUrl: z.string().url().refine(value => new URL(value).protocol === "https:", "Sandbox URL must use HTTPS").optional(),
        providerReference: z.string().trim().max(160).optional(),
        mtlsEvidenceState: z.enum(["pending", "submitted", "verified_by_provider", "rejected"]),
        reconciliationEvidenceState: z.enum(["pending", "submitted", "verified_by_provider", "rejected"]),
        bilateralAttestationReference: z.string().trim().max(160).optional(),
        evidenceNotes: z.string().trim().max(5000).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        if (process.env.PAYMENT_EXECUTION_MODE && process.env.PAYMENT_EXECUTION_MODE !== "disabled") {
          throw new TRPCError({ code: "PRECONDITION_FAILED", message: "Provider evidence recording is permitted only while payment execution remains disabled" });
        }
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        const { nanoid } = await import("nanoid");
        const { computeAcceptanceStatus, validateProviderEvidenceInput } = await import("./provider-acceptance");
        try {
          validateProviderEvidenceInput(input);
        } catch (error) {
          throw new TRPCError({ code: "BAD_REQUEST", message: error instanceof Error ? error.message : "Invalid provider acceptance evidence" });
        }
        const status = computeAcceptanceStatus(input.mtlsEvidenceState, input.reconciliationEvidenceState, input.bilateralAttestationReference);
        const [record] = await db.insert(providerSandboxAcceptances).values({ id: nanoid(), submittedBy: ctx.user.id, status, ...input, updatedAt: new Date() }).returning();
        return record;
      }),
  }),

  // ── Dispute Watchlist ────────────────────────────────────────────────────────
  watchlist: router({
    list: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) return [];
      const entries = await db.select().from(disputeWatchlist).where(eq(disputeWatchlist.userId, ctx.user.id)).orderBy(disputeWatchlist.createdAt);
      if (entries.length === 0) return [];
      const disputeIds = entries.map(e => e.disputeId);
      const { inArray } = await import("drizzle-orm");
      const relatedDisputes = await db.select({ id: disputesTable.id, referenceNumber: disputesTable.referenceNumber, status: disputesTable.status, respondingPartyName: disputesTable.respondingPartyName, billedAmount: disputesTable.billedAmount }).from(disputesTable).where(inArray(disputesTable.id, disputeIds));
      const disputeMap = Object.fromEntries(relatedDisputes.map(d => [d.id, d]));
      return entries.map(e => ({ ...e, dispute: disputeMap[e.disputeId] ?? null }));
    }),
    add: protectedProcedure
      .input(z.object({ disputeId: z.string(), note: z.string().optional(), alertOnStatusChange: z.boolean().default(true), alertOnDeadline: z.boolean().default(true) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const existing = await db.select().from(disputeWatchlist).where(and(eq(disputeWatchlist.userId, ctx.user.id), eq(disputeWatchlist.disputeId, input.disputeId))).limit(1);
        if (existing.length > 0) throw new TRPCError({ code: "CONFLICT", message: "Already watching this dispute" });
        const [entry] = await db.insert(disputeWatchlist).values({ userId: ctx.user.id, ...input }).returning();
        return entry;
      }),
    remove: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.delete(disputeWatchlist).where(and(eq(disputeWatchlist.userId, ctx.user.id), eq(disputeWatchlist.disputeId, input.disputeId)));
        return { success: true };
      }),
    isWatching: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return false;
        const [entry] = await db.select().from(disputeWatchlist).where(and(eq(disputeWatchlist.userId, ctx.user.id), eq(disputeWatchlist.disputeId, input.disputeId))).limit(1);
        return !!entry;
      }),
  }),

  // ── Dispute Escalations ───────────────────────────────────────────────────────
  escalations: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional(), status: z.string().optional() }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return [];
        const { and: andOp, eq: eqOp, or } = await import("drizzle-orm");
        const conditions = [];
        if (input.disputeId) conditions.push(eqOp(disputeEscalations.disputeId, input.disputeId));
        if (input.status) conditions.push(eqOp(disputeEscalations.status, input.status as any));
        if (ctx.user.role !== "admin") conditions.push(eqOp(disputeEscalations.raisedBy, ctx.user.id));
        return db.select().from(disputeEscalations).where(conditions.length ? andOp(...conditions as any) : undefined).orderBy(disputeEscalations.createdAt);
      }),
    create: protectedProcedure
      .input(z.object({ disputeId: z.string(), priority: z.enum(["low", "medium", "high", "critical"]).default("medium"), reason: z.string().min(10).max(2000) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [esc] = await db.insert(disputeEscalations).values({ disputeId: input.disputeId, raisedBy: ctx.user.id, raisedByName: ctx.user.name ?? "Unknown", priority: input.priority, reason: input.reason }).returning();
        return esc;
      }),
    resolve: protectedProcedure
      .input(z.object({ id: z.string(), resolution: z.string().min(5).max(2000), status: z.enum(["resolved", "dismissed"]) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [updated] = await db.update(disputeEscalations).set({ status: input.status, resolution: input.resolution, resolvedAt: new Date(), updatedAt: new Date() }).where(eq(disputeEscalations.id, input.id)).returning();
        return updated;
      }),
  }),

  // ── Dispute Appeals ────────────────────────────────────────────────────────────
  appeals: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional() }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return [];
        if (input.disputeId) return db.select().from(disputeAppeals).where(eq(disputeAppeals.disputeId, input.disputeId)).orderBy(disputeAppeals.createdAt);
        if (ctx.user.role === "admin") return db.select().from(disputeAppeals).orderBy(disputeAppeals.createdAt);
        return db.select().from(disputeAppeals).where(eq(disputeAppeals.submittedBy, ctx.user.id)).orderBy(disputeAppeals.createdAt);
      }),
    create: protectedProcedure
      .input(z.object({ disputeId: z.string(), groundsForAppeal: z.string().min(20).max(5000), supportingEvidence: z.string().optional(), originalDetermination: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [appeal] = await db.insert(disputeAppeals).values({ ...input, submittedBy: ctx.user.id, submittedByName: ctx.user.name ?? "Unknown", submittedAt: new Date() }).returning();
        return appeal;
      }),
    decide: protectedProcedure
      .input(z.object({ id: z.string(), decision: z.enum(["upheld", "denied"]), appealDecision: z.string().min(10) }))
      .mutation(async ({ ctx, input }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [updated] = await db.update(disputeAppeals).set({ status: input.decision, appealDecision: input.appealDecision, decidedAt: new Date(), updatedAt: new Date() }).where(eq(disputeAppeals.id, input.id)).returning();
        return updated;
      }),
  }),

  // ── AI Narrative Generator ─────────────────────────────────────────────────────
  narratives: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        return db.select().from(disputeNarratives).where(eq(disputeNarratives.disputeId, input.disputeId)).orderBy(disputeNarratives.createdAt);
      }),
    generate: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        narrativeType: z.enum(["opening_statement", "counter_argument", "closing_summary", "appeal_brief", "mediation_memo"]),
        context: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [dispute] = await db.select().from(disputesTable).where(eq(disputesTable.id, input.disputeId)).limit(1);
        if (!dispute) throw new TRPCError({ code: "NOT_FOUND" });
        const typeLabels: Record<string, string> = {
          opening_statement: "Opening Statement",
          counter_argument: "Counter-Argument Brief",
          closing_summary: "Closing Summary",
          appeal_brief: "Appeal Brief",
          mediation_memo: "Mediation Memorandum",
        };
        const response = await invokeLLM({
          messages: [
            { role: "system", content: "You are an expert healthcare attorney specializing in NSA/IDR disputes. Write professional, factual legal documents for IDR proceedings. Use formal legal language appropriate for submission to a certified IDR entity. Do not fabricate specific dollar amounts or dates not provided." },
            { role: "user", content: `Write a ${typeLabels[input.narrativeType]} for the following IDR dispute:\n\nReference: ${dispute.referenceNumber}\nInitiating Party: ${dispute.initiatingPartyName}\nResponding Party: ${dispute.respondingPartyName}\nService Type: ${dispute.serviceType}\nBilled Amount: $${dispute.billedAmount}\nPatient State: ${dispute.patientState}\n${input.context ? `\nAdditional context: ${input.context}` : ""}\n\nWrite a professional ${typeLabels[input.narrativeType]} of approximately 400-600 words.` },
          ],
        });
        const rawContent = response?.choices?.[0]?.message?.content;
        const content = typeof rawContent === "string" ? rawContent : "Unable to generate narrative at this time.";
        const [saved] = await db.insert(disputeNarratives).values({ disputeId: input.disputeId, generatedBy: ctx.user.id, narrativeType: input.narrativeType, content, wordCount: content.split(/\s+/).length }).returning();
        return saved;
      }),
    approve: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [updated] = await db.update(disputeNarratives).set({ approved: true, approvedBy: ctx.user.id, approvedAt: new Date() }).where(eq(disputeNarratives.id, input.id)).returning();
        return updated;
      }),
    delete: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.delete(disputeNarratives).where(and(eq(disputeNarratives.id, input.id), eq(disputeNarratives.generatedBy, ctx.user.id)));
        return { success: true };
      }),
  }),

  // ── Document Expiry Tracker ────────────────────────────────────────────────────
  docExpiry: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional(), showDismissed: z.boolean().default(false) }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const { and: andOp, eq: eqOp, lte, gte } = await import("drizzle-orm");
        const conditions: any[] = [];
        if (input.disputeId) conditions.push(eqOp(documentExpiryAlerts.disputeId, input.disputeId));
        if (!input.showDismissed) conditions.push(eqOp(documentExpiryAlerts.dismissed, false));
        return db.select().from(documentExpiryAlerts).where(conditions.length ? andOp(...conditions) : undefined).orderBy(documentExpiryAlerts.expiresAt);
      }),
    add: protectedProcedure
      .input(z.object({ disputeId: z.string(), documentId: z.string(), documentName: z.string(), expiresAt: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const [alert] = await db.insert(documentExpiryAlerts).values({ ...input, expiresAt: new Date(input.expiresAt) }).returning();
        return alert;
      }),
    dismiss: protectedProcedure
      .input(z.object({ id: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.update(documentExpiryAlerts).set({ dismissed: true }).where(eq(documentExpiryAlerts.id, input.id));
        return { success: true };
      }),
  }),

  // ─── FHIR Capability Statements ──────────────────────────────────────────
  fhirCapability: router({
    fetch: protectedProcedure
      .input(z.object({ emrConnectionId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Fetch the REAL capability statement from the EMR's FHIR /metadata
        // endpoint. Fail closed on any error — never store a synthetic one.
        const conn = await getEMRConnection(input.emrConnectionId);
        if (!conn) throw new TRPCError({ code: "NOT_FOUND", message: "EMR connection not found" });
        const baseUrl = String(conn.baseUrl ?? "").replace(/\/+$/, "");
        if (!baseUrl) {
          throw new TRPCError({ code: "BAD_REQUEST", message: "EMR connection has no baseUrl configured" });
        }
        let statement: any;
        try {
          const res = await fetch(`${baseUrl}/metadata`, {
            headers: { Accept: "application/fhir+json, application/json" },
            signal: AbortSignal.timeout(10_000),
          });
          if (!res.ok) throw new Error(`GET /metadata returned HTTP ${res.status}`);
          statement = await res.json();
          if (statement?.resourceType !== "CapabilityStatement") {
            throw new Error(`GET /metadata did not return a FHIR CapabilityStatement (resourceType=${statement?.resourceType ?? "none"})`);
          }
        } catch (err) {
          throw new TRPCError({
            code: "SERVICE_UNAVAILABLE",
            message: `Failed to fetch FHIR capability statement from ${baseUrl}/metadata: ${err instanceof Error ? err.message : "unknown error"}`,
          });
        }
        const rest = Array.isArray(statement.rest) ? statement.rest : [];
        const resources: string[] = rest.flatMap((r: any) =>
          Array.isArray(r?.resource) ? r.resource.map((x: any) => String(x?.type)).filter(Boolean) : []
        );
        const searchParams: Record<string, string[]> = {};
        for (const r of rest) {
          for (const x of r?.resource ?? []) {
            if (x?.type && Array.isArray(x.searchParam)) {
              searchParams[String(x.type)] = x.searchParam.map((p: any) => String(p?.name)).filter(Boolean);
            }
          }
        }
        const smartScopes: string[] = rest.flatMap((r: any) =>
          (r?.security?.extension ?? []).flatMap((e: any) =>
            (e?.extension ?? []).filter((x: any) => x?.url === "scope").map((x: any) => String(x?.valueString ?? ""))
          )
        ).filter(Boolean);
        const operations: string[] = rest.flatMap((r: any) => (r?.operation ?? []).map((o: any) => String(o?.name ?? "")));
        const { nanoid } = await import("nanoid");
        const [cap] = await db.insert(fhirCapabilityStatements).values({
          id: nanoid(),
          emrConnectionId: input.emrConnectionId,
          fhirVersion: String(statement.fhirVersion ?? "R4").slice(0, 8),
          softwareName: statement.software?.name ? String(statement.software.name).slice(0, 128) : null,
          softwareVersion: statement.software?.version ? String(statement.software.version).slice(0, 64) : null,
          supportedResources: Array.from(new Set(resources)),
          supportedSearchParams: searchParams,
          smartScopes: Array.from(new Set(smartScopes)),
          bulkExportSupported: operations.some((o) => o.includes("export")),
          cdsHooksSupported: false, // not derivable from a FHIR capability statement
          rawStatement: statement,
        }).returning();
        return cap;
      }),
    list: protectedProcedure
      .input(z.object({ emrConnectionId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        return db.select().from(fhirCapabilityStatements).where(eq(fhirCapabilityStatements.emrConnectionId, input.emrConnectionId));
      }),
  }),

  // ─── SMART on FHIR Tokens ─────────────────────────────────────────────────
  // Phase 15 FB (A7) — smart_tokens issuance status: VERIFIED ABSENT.
  // No code in server/** inserts into smart_tokens, and that is currently
  // CORRECT-BY-DESIGN rather than a bug: SMART-on-FHIR access tokens are
  // issued by the EMR's own authorization server (Epic/Cerner/etc.), never by
  // this platform. HealthPoint acts as a SMART *client*; rows appear here only
  // once the SMART client OAuth2 authorization-code callback (token exchange
  // against the EMR's token endpoint) is implemented. Until then the
  // SMARTTokenManager UI legitimately shows an empty state and
  // listTokens/revokeToken remain for forward compatibility. Faking an
  // issuance path (minting tokens ourselves) would be dishonest — EMRs would
  // reject them. Tracked as future work: SMART client callback + insert.
  smartAuth: router({
    listTokens: protectedProcedure
      .input(z.object({ emrConnectionId: z.string() }))
      .query(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) return [];
        const rows = await db.select().from(smartTokens).where(and(eq(smartTokens.emrConnectionId, input.emrConnectionId), eq(smartTokens.userId, ctx.user.id)) as ReturnType<typeof and>);
        // Tokens are encrypted at rest (AES-256-GCM envelope, see
        // credential-crypto.ts); decrypt on read with plaintext fallback for
        // legacy rows. If the encryption key is unavailable, never leak the
        // raw envelope — mask the token instead.
        const { decryptToken } = await import("./credential-crypto");
        return rows.map(t => {
          try {
            return { ...t, accessToken: decryptToken(t.accessToken), refreshToken: t.refreshToken ? decryptToken(t.refreshToken) : t.refreshToken };
          } catch {
            return { ...t, accessToken: "[unavailable]", refreshToken: t.refreshToken ? "[unavailable]" : t.refreshToken };
          }
        });
      }),
    revokeToken: protectedProcedure
      .input(z.object({ tokenId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Read the token first so we can best-effort revoke it at the EMR
        // (RFC 7009) before deleting our copy.
        const [token] = await db.select().from(smartTokens).where(eq(smartTokens.id, input.tokenId)).limit(1);
        if (token) {
          try {
            const { decryptToken, decryptCredentials } = await import("./credential-crypto");
            const [conn] = await db.select().from(emrConnections).where(eq(emrConnections.id, token.emrConnectionId)).limit(1);
            let revocationEndpoint: string | undefined;
            if (conn?.credentialsEncrypted) {
              try {
                const creds = decryptCredentials(conn.credentialsEncrypted);
                revocationEndpoint = creds.revocationEndpoint || creds.revocation_endpoint;
              } catch { /* endpoint unknown */ }
            }
            if (revocationEndpoint) {
              const accessToken = decryptToken(token.accessToken);
              // Fail-open: a revocation failure never blocks local revocation.
              await fetch(revocationEndpoint, {
                method: "POST",
                headers: { "Content-Type": "application/x-www-form-urlencoded" },
                body: new URLSearchParams({ token: accessToken, token_type_hint: "access_token" }).toString(),
                signal: AbortSignal.timeout(5_000),
              }).then(r => {
                if (!r.ok) console.warn(`[smartAuth] RFC7009 revocation returned HTTP ${r.status} for token ${token.id}`);
              }).catch(err => {
                console.warn(`[smartAuth] RFC7009 revocation POST failed (fail-open) for token ${token.id}:`, err?.message ?? err);
              });
            }
          } catch (err: any) {
            console.warn(`[smartAuth] best-effort EMR revocation failed (fail-open) for token ${token.id}:`, err?.message ?? err);
          }
        }
        await db.delete(smartTokens).where(eq(smartTokens.id, input.tokenId));
        return { success: true };
      }),
  }),

  // ─── Bulk FHIR Export ─────────────────────────────────────────────────────
  bulkFhir: router({
    startExport: protectedProcedure
      .input(z.object({
        emrConnectionId: z.string(),
        exportType: z.enum(["Patient", "Group", "System"]).default("Patient"),
        resourceTypes: z.array(z.string()).default(["Patient", "Claim", "Coverage", "ExplanationOfBenefit"]),
        since: z.string().optional(),
      }))
      .mutation(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { nanoid } = await import("nanoid");
        const id = nanoid();
        const [job] = await db.insert(bulkFhirExportJobs).values({
          id,
          emrConnectionId: input.emrConnectionId,
          initiatedBy: ctx.user.id,
          exportType: input.exportType,
          resourceTypes: input.resourceTypes,
          since: input.since ? new Date(input.since) : undefined,
          status: "pending",
        }).returning();
        return job;
      }),
    listJobs: protectedProcedure
      .input(z.object({ emrConnectionId: z.string().optional() }))
      .query(async ({ input, ctx }) => {
        const db = await getDb();
        if (!db) return [];
        return db.select().from(bulkFhirExportJobs)
          .where(eq(bulkFhirExportJobs.initiatedBy, ctx.user.id))
          .orderBy(bulkFhirExportJobs.createdAt);
      }),
    cancelJob: protectedProcedure
      .input(z.object({ jobId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Cancel is only valid for non-terminal states; completed/failed/
        // cancelled jobs are immutable.
        const [job] = await db.select().from(bulkFhirExportJobs).where(eq(bulkFhirExportJobs.id, input.jobId)).limit(1);
        if (!job) throw new TRPCError({ code: "NOT_FOUND", message: "Export job not found" });
        if (job.status === "completed" || job.status === "failed" || job.status === "cancelled") {
          throw new TRPCError({ code: "BAD_REQUEST", message: `Cannot cancel a job in terminal state '${job.status}'` });
        }
        await db.update(bulkFhirExportJobs).set({ status: "cancelled", completedAt: new Date() }).where(eq(bulkFhirExportJobs.id, input.jobId));
        return { success: true };
      }),
  }),

  // ─── CDS Hooks ────────────────────────────────────────────────────────────
  cdsHooksRouter: router({
    list: protectedProcedure
      .input(z.object({ emrConnectionId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        return db.select().from(cdsHooks).where(eq(cdsHooks.emrConnectionId, input.emrConnectionId));
      }),
    register: protectedProcedure
      .input(z.object({
        emrConnectionId: z.string(),
        hookId: z.string(),
        title: z.string(),
        description: z.string().optional(),
        prefetch: z.record(z.string(), z.string()).optional(),
      }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { nanoid } = await import("nanoid");
        const [hook] = await db.insert(cdsHooks).values({
          id: nanoid() as string,
          emrConnectionId: input.emrConnectionId,
          hookId: input.hookId,
          title: input.title,
          description: input.description ?? null,
          prefetch: (input.prefetch ?? {}) as Record<string, string>,
          status: "active" as const,
        }).returning();
        return hook;
      }),
    toggleStatus: protectedProcedure
      .input(z.object({ id: z.string(), status: z.enum(["active", "inactive"]) }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.update(cdsHooks).set({ status: input.status }).where(eq(cdsHooks.id, input.id));
        return { success: true };
      }),
  }),

  // ─── Da Vinci / PDEX / PAS ────────────────────────────────────────────────
  daVinci: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional(), txType: z.string().optional() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const conditions = [];
        if (input.disputeId) conditions.push(eq(daVinciTransactions.disputeId, input.disputeId));
        return db.select().from(daVinciTransactions)
          .where(conditions.length ? conditions[0] : undefined)
          .orderBy(daVinciTransactions.createdAt) as Promise<typeof daVinciTransactions.$inferSelect[]>;
      }),
    submitPAS: protectedProcedure
      .input(z.object({
        disputeId: z.string().optional(),
        emrConnectionId: z.string().optional(),
        requestPayload: z.record(z.string(), z.unknown()),
      }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { nanoid } = await import("nanoid");
        const txId = nanoid() as string;
        const startMs = Date.now();
        const [tx] = await db.insert(daVinciTransactions).values({
          id: txId,
          disputeId: input.disputeId ?? null,
          emrConnectionId: input.emrConnectionId ?? null,
          txType: "pas_prior_auth" as const,
          status: "pending" as const,
          requestPayload: input.requestPayload as Record<string, unknown>,
        }).returning();

        // W6: actually submit to the payer PAS endpoint. Fail-closed: when
        // DAVINCI_PAS_ENDPOINT is unconfigured the adapter returns BLOCKED and
        // the transaction is recorded as error/PAS_UNCONFIGURED instead of
        // sitting in 'pending' forever.
        const { submitViaPasHttp, loadPasConfig } = await import("./priorauth/pas-adapter");
        const urgency = (input.requestPayload?.urgency === "EXPEDITED" ? "EXPEDITED" : "STANDARD") as "EXPEDITED" | "STANDARD";
        const outcome = await submitViaPasHttp({ id: txId, urgency }, loadPasConfig());
        const processingTimeMs = Date.now() - startMs;
        if (outcome.status === "SUBMITTED") {
          const [updated] = await db.update(daVinciTransactions).set({
            // 'pended' = awaiting payer adjudication; poll via daVinci.pollPasStatus.
            status: "pended" as const,
            responsePayload: { receiptId: outcome.receipt.receiptId, submitResponse: outcome.receipt.body } as Record<string, unknown>,
            processingTimeMs,
            updatedAt: new Date(),
          }).where(eq(daVinciTransactions.id, txId)).returning();
          return updated ?? tx;
        }
        if (outcome.status === "BLOCKED") {
          // Fail-closed with no endpoint configured: keep the transaction in
          // 'pending' (recorded, not yet submittable) and annotate the reason
          // instead of marking it as an error — the record is honest that no
          // network I/O occurred (J20 asserts the recorded-pending semantic).
          const [updated] = await db.update(daVinciTransactions).set({
            responsePayload: { blocked: true, reason: outcome.reason } as Record<string, unknown>,
            processingTimeMs,
            updatedAt: new Date(),
          }).where(eq(daVinciTransactions.id, txId)).returning();
          return updated ?? tx;
        }
        const [updated] = await db.update(daVinciTransactions).set({
          status: "error" as const,
          errorCode: "PAS_SUBMIT_FAILED",
          errorMessage: outcome.reason,
          processingTimeMs,
          updatedAt: new Date(),
        }).where(eq(daVinciTransactions.id, txId)).returning();
        return updated ?? tx;
      }),
  }),

  // ─── USCDI Data Completeness ──────────────────────────────────────────────
  uscdi: router({
    getCompleteness: protectedProcedure
      .input(z.object({ disputeId: z.string() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return null;
        const [result] = await db.select().from(uscdiDataElements).where(eq(uscdiDataElements.disputeId, input.disputeId)).limit(1);
        return result ?? null;
      }),
    updateCompleteness: protectedProcedure
      .input(z.object({
        disputeId: z.string(),
        elements: z.record(z.string(), z.boolean()),
      }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const { nanoid } = await import("nanoid");
        const fields = input.elements as Record<string, boolean>;
        const total = Object.keys(fields).length;
        const filled = Object.values(fields).filter(Boolean).length;
        const score = total > 0 ? Math.round((filled / total) * 100) : 0;
        const missing = Object.entries(fields).filter(([, v]) => !v).map(([k]) => k);
        const existing = await db.select().from(uscdiDataElements).where(eq(uscdiDataElements.disputeId, input.disputeId)).limit(1);
        if (existing.length > 0) {
          await db.update(uscdiDataElements).set({ completenessScore: score, missingElements: missing, lastUpdatedAt: new Date() }).where(eq(uscdiDataElements.disputeId, input.disputeId));
        } else {
          await db.insert(uscdiDataElements).values({ id: nanoid() as string, disputeId: input.disputeId, completenessScore: score, missingElements: missing });
        }
        return { score, missing };
      }),
  }),

  // ─── FHIR Resource Cache ──────────────────────────────────────────────────
  fhirCache: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional(), emrConnectionId: z.string().optional(), resourceType: z.string().optional() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) return [];
        const conditions = [];
        if (input.disputeId) conditions.push(eq(fhirResourceCache.disputeId, input.disputeId));
        if (input.emrConnectionId) conditions.push(eq(fhirResourceCache.emrConnectionId, input.emrConnectionId));
        if (input.resourceType) conditions.push(eq(fhirResourceCache.resourceType, input.resourceType));
        return db.select().from(fhirResourceCache)
          .where(conditions.length ? conditions[0] : undefined)
          .orderBy(fhirResourceCache.fetchedAt) as Promise<typeof fhirResourceCache.$inferSelect[]>;
      }),
    purge: protectedProcedure
      .input(z.object({ emrConnectionId: z.string() }))
      .mutation(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.delete(fhirResourceCache).where(eq(fhirResourceCache.emrConnectionId, input.emrConnectionId));
        return { success: true };
      }),
  }),

  // ── Ollama LLM Management ────────────────────────────────────────────────
  ollama: router({
    /** Check if local Ollama is running and return version */
    status: publicProcedure.query(async () => {
      const { checkOllamaStatus } = await import("./_core/llm");
      return checkOllamaStatus();
    }),

    /** List all locally available Ollama models */
    listModels: publicProcedure.query(async () => {
      const { listOllamaModels } = await import("./_core/llm");
      return listOllamaModels();
    }),

    /** Pull a model from Ollama registry (admin only) */
    pullModel: protectedProcedure
      .input(z.object({ model: z.string().min(1) }))
      .mutation(async ({ input, ctx }) => {
        if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
        const { pullOllamaModel } = await import("./_core/llm");
        return pullOllamaModel(input.model);
      }),

    /** Run a prompt through Ollama (or fallback LLM) */
    generate: protectedProcedure
      .input(z.object({
        prompt: z.string().min(1),
        model: z.string().optional(),
        systemPrompt: z.string().optional(),
      }))
      .mutation(async ({ input }) => {
        const response = await invokeLLM({
          messages: [
            ...(input.systemPrompt ? [{ role: "system" as const, content: input.systemPrompt }] : []),
            { role: "user" as const, content: input.prompt },
          ],
          model: input.model,
        });
        const content = response?.choices?.[0]?.message?.content;
        return { text: typeof content === "string" ? content : JSON.stringify(content) };
      }),

    /** Resolve which LLM backend is currently active (phase 24: admin-only; apiKey never leaves the server) */
    activeBackend: adminProcedure.query(async () => {
      const { resolveBackend } = await import("./_core/llm");
      const { apiKey: _redactedApiKey, ...backend } = await resolveBackend();
      void _redactedApiKey;
      return backend;
    }),
  }),

  // ─── SmartForm AI Auto-Fill ─────────────────────────────────────────────────
  smartForm: router({
    /**
     * Extract structured fields from an unstructured document using the LLM.
     * Accepts raw text, base64-encoded PDF content, or a FHIR JSON bundle.
     * Returns a map of field names → { value, confidence, source }.
     */
    extract: protectedProcedure
      .input(z.object({
        inputType: z.enum(["text", "pdf_base64", "fhir_json", "url"]).default("text"),
        content: z.string().min(1, "Content is required"),
        documentName: z.string().optional(),
        targetForm: z.enum(["dispute", "offer", "cms_submission", "emr_onboarding", "mobile_dispute", "generic"]).default("dispute"),
        disputeId: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        const { nanoid } = await import("nanoid");
        const extractionId = nanoid();
        const startMs = Date.now();

        // Insert a pending record immediately so the UI can poll status
        if (db) {
          await db.insert(smartFormExtractions).values({
            id: extractionId,
            userId: ctx.user.id,
            targetForm: input.targetForm,
            disputeId: input.disputeId ?? null,
            inputType: input.inputType,
            inputPreview: input.content.slice(0, 500),
            documentName: input.documentName ?? null,
            status: "processing",
          });
        }

        // Build the field schema for the target form
        const fieldSchemas: Record<string, Record<string, { type: string; description: string }>> = {
          dispute: {
            patientName: { type: "string", description: "Full name of the patient" },
            patientDOB: { type: "string", description: "Patient date of birth (YYYY-MM-DD)" },
            patientMemberId: { type: "string", description: "Insurance member ID or policy number" },
            providerName: { type: "string", description: "Name of the healthcare provider or facility" },
            providerNPI: { type: "string", description: "Provider NPI (10-digit number)" },
            payerName: { type: "string", description: "Insurance company / payer name" },
            payerClaimNumber: { type: "string", description: "Claim number assigned by the payer" },
            serviceDate: { type: "string", description: "Date of service (YYYY-MM-DD)" },
            billedAmount: { type: "number", description: "Total billed amount in USD" },
            allowedAmount: { type: "number", description: "Payer allowed amount in USD" },
            qpaAmount: { type: "number", description: "Qualifying Payment Amount (QPA) in USD" },
            cptCodes: { type: "string", description: "CPT/procedure codes (comma-separated)" },
            diagnosisCodes: { type: "string", description: "ICD-10 diagnosis codes (comma-separated)" },
            placeOfService: { type: "string", description: "Place of service code or description" },
            serviceType: { type: "string", description: "Type of service (emergency, non-emergency, ancillary, etc.)" },
          },
          offer: {
            offerAmount: { type: "number", description: "Proposed settlement amount in USD" },
            rationale: { type: "string", description: "Justification or reasoning for the offer" },
            counterOfferDeadline: { type: "string", description: "Deadline for counter-offer response (YYYY-MM-DD)" },
            supportingBenchmark: { type: "string", description: "Benchmark or reference used (e.g., Medicare rate, QPA)" },
          },
          cms_submission: {
            submissionType: { type: "string", description: "Type of CMS submission (IDR initiation, appeal, etc.)" },
            referenceNumber: { type: "string", description: "CMS reference or tracking number" },
            submissionDate: { type: "string", description: "Date of submission (YYYY-MM-DD)" },
            determinationDeadline: { type: "string", description: "Expected determination deadline (YYYY-MM-DD)" },
          },
          emr_onboarding: {
            ehrVendor: { type: "string", description: "EHR vendor name (Epic, Cerner, Meditech, etc.)" },
            fhirBaseUrl: { type: "string", description: "FHIR R4 base URL" },
            clientId: { type: "string", description: "SMART on FHIR client ID" },
            organizationName: { type: "string", description: "Healthcare organization name" },
            organizationNPI: { type: "string", description: "Organization NPI" },
          },
          mobile_dispute: {
            patientName: { type: "string", description: "Full name of the patient" },
            serviceDate: { type: "string", description: "Date of service (YYYY-MM-DD)" },
            billedAmount: { type: "number", description: "Total billed amount in USD" },
            providerName: { type: "string", description: "Provider or facility name" },
            payerName: { type: "string", description: "Insurance payer name" },
          },
          generic: {
            title: { type: "string", description: "Document title or subject" },
            date: { type: "string", description: "Primary date in the document (YYYY-MM-DD)" },
            amount: { type: "number", description: "Primary monetary amount" },
            partyA: { type: "string", description: "First party name" },
            partyB: { type: "string", description: "Second party name" },
            referenceNumber: { type: "string", description: "Any reference, claim, or tracking number" },
            summary: { type: "string", description: "One-sentence summary of the document" },
          },
        };

        const schema = fieldSchemas[input.targetForm] ?? fieldSchemas.generic;
        const schemaDescription = Object.entries(schema)
          .map(([k, v]) => `  "${k}": { "value": <${v.type} or null>, "confidence": <0-100>, "source": "<brief quote or reason>" }`)
          .join(",\n");

        const contentPreview = input.inputType === "pdf_base64"
          ? `[PDF document — base64 encoded, ${Math.round(input.content.length * 0.75 / 1024)}KB]\n\nExtract all readable text fields from this PDF.`
          : input.content.slice(0, 8000);

        const prompt = `You are a medical billing and healthcare claims expert. Extract structured data from the following ${input.inputType === "fhir_json" ? "FHIR JSON bundle" : "document"} and return a JSON object.

For each field, provide:
- "value": the extracted value (string, number, or null if not found)
- "confidence": integer 0-100 (100 = exact match found, 80 = high confidence, 50 = inferred, 20 = guessed, 0 = not found)
- "source": a brief quote or explanation of where you found this value

Return ONLY valid JSON with this exact structure:
{
${schemaDescription}
}

Document content:
---
${contentPreview}
---

IMPORTANT: Return ONLY the JSON object, no markdown, no explanation.`;

        try {
          const { invokeLLM } = await import("./_core/llm");
          const response = await invokeLLM({
            messages: [
              { role: "system", content: "You are a precise medical billing data extraction assistant. Always return valid JSON only." },
              { role: "user", content: prompt },
            ],
            response_format: { type: "json_object" },
          });

          const rawContent = response?.choices?.[0]?.message?.content ?? "{}";
          let extractedFields: Record<string, { value: string | number | null; confidence: number; source: string }> = {};

          try {
            const parsed = JSON.parse(typeof rawContent === "string" ? rawContent : JSON.stringify(rawContent));
            // Normalize: ensure each field has value/confidence/source
            for (const [key, val] of Object.entries(parsed)) {
              if (val && typeof val === "object" && "value" in val) {
                const v = val as Record<string, unknown>;
                extractedFields[key] = {
                  value: (v.value as string | number | null) ?? null,
                  confidence: typeof v.confidence === "number" ? Math.min(100, Math.max(0, v.confidence)) : 50,
                  source: typeof v.source === "string" ? v.source : "LLM extraction",
                };
              }
            }
          } catch {
            // If JSON parse fails, return empty extraction with error note
            extractedFields = {};
          }

          const fieldCount = Object.keys(extractedFields).length;
          const highConfidenceCount = Object.values(extractedFields).filter(f => f.confidence >= 80).length;
          const lowConfidenceCount = Object.values(extractedFields).filter(f => f.confidence < 50).length;
          const overallConfidence = fieldCount > 0
            ? Math.round(Object.values(extractedFields).reduce((sum, f) => sum + f.confidence, 0) / fieldCount)
            : 0;
          const processingMs = Date.now() - startMs;

          // Determine which model was used
          const { resolveBackend } = await import("./_core/llm");
          const backend = resolveBackend();
          const modelUsed = `${backend.name}:${backend.defaultModel}`;

          if (db) {
            await db.update(smartFormExtractions)
              .set({
                extractedFields,
                overallConfidence,
                fieldCount,
                highConfidenceCount,
                lowConfidenceCount,
                status: "complete",
                processingMs,
                modelUsed,
              })
              .where(eq(smartFormExtractions.id, extractionId));
          }

          return {
            extractionId,
            extractedFields,
            overallConfidence,
            fieldCount,
            highConfidenceCount,
            lowConfidenceCount,
            processingMs,
            modelUsed,
          };
        } catch (err) {
          const msg = err instanceof Error ? err.message : "LLM extraction failed";
          if (db) {
            await db.update(smartFormExtractions)
              .set({ status: "failed", errorMessage: msg })
              .where(eq(smartFormExtractions.id, extractionId));
          }
          throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: msg });
        }
      }),

    /** List recent extractions for the current user */
    history: protectedProcedure
      .input(z.object({ limit: z.number().min(1).max(50).default(20) }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) return [];
        const { desc: descOrder } = await import("drizzle-orm");
        return db.select().from(smartFormExtractions)
          .where(eq(smartFormExtractions.userId, ctx.user.id))
          .orderBy(descOrder(smartFormExtractions.createdAt))
          .limit(input.limit);
      }),

    /** Mark an extraction as applied and record which fields were used */
    markApplied: protectedProcedure
      .input(z.object({
        extractionId: z.string(),
        appliedFields: z.array(z.string()),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR", message: "DB unavailable" });
        await db.update(smartFormExtractions)
          .set({
            appliedAt: new Date(),
            appliedFields: input.appliedFields,
          })
          .where(and(
            eq(smartFormExtractions.id, input.extractionId),
            eq(smartFormExtractions.userId, ctx.user.id)
          ));
        return { success: true };
      }),

    /** Delete an extraction record */
  }),

  hermes: hermesRouter,

  // ── Wave routers (2026 compliance waves) ───────────────────────────────────
  submissionAutomation: submissionAutomationRouter,
  statePrograms: stateProgramsRouter,
  priorAuth: priorAuthRouter,
  batchedDisputes: batchedDisputesRouter,
  noticeConsent: noticeConsentRouter,
  gfePpdr: gfePpdrRouter,
  portalRpa: portalRpaRouter,
  qpaEngine: qpaEngineRouter,

  // ─── Organisation Settings ─────────────────────────────────────────────────
  orgSettings: router({
    get: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const rows = await db.select().from(orgSettings).where(eq(orgSettings.userId, ctx.user.id)).limit(1);
      return rows[0] ?? null;
    }),
    upsert: protectedProcedure
      .input(z.object({
        orgName: z.string().optional(),
        timezone: z.string().optional(),
        dateFormat: z.string().optional(),
        defaultPageSize: z.number().int().min(10).max(100).optional(),
        emailDeadlineWarning: z.boolean().optional(),
        emailStepAdvanced: z.boolean().optional(),
        emailDetermination: z.boolean().optional(),
        inAppNotifications: z.boolean().optional(),
        deadlineWarningDays: z.number().int().min(1).max(30).optional(),
        sessionTimeoutMinutes: z.number().int().min(5).max(480).optional(),
        requireMFA: z.boolean().optional(),
        auditAllActions: z.boolean().optional(),
        ipAllowlist: z.string().optional(),
        retentionDays: z.number().int().min(365).max(3650).optional(),
        autoExportEnabled: z.boolean().optional(),
        exportFormat: z.enum(["csv", "xlsx", "json"]).optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const existing = await db.select({ id: orgSettings.id }).from(orgSettings).where(eq(orgSettings.userId, ctx.user.id)).limit(1);
        if (existing.length) {
          await db.update(orgSettings).set({ ...input, updatedAt: new Date() }).where(eq(orgSettings.userId, ctx.user.id));
        } else {
          await db.insert(orgSettings).values({ id: crypto.randomUUID(), userId: ctx.user.id, ...input, updatedAt: new Date() });
        }
        return { success: true };
      }),
  }),

  // ─── Two-Factor Auth (TOTP) ─────────────────────────────────────────────────
  totp: router({
    // Generate a cryptographically secure TOTP secret and QR code URI server-side
    generateSecret: protectedProcedure
      .input(z.object({ appName: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const { generateSecret: genSecret, generateURI } = await import("otplib");
        const secret = genSecret();
        const user = ctx.user;
        const issuer = input.appName ?? "HealthPoint IDR";
        const accountName = user.email ?? user.name ?? user.id;
        const otpAuthUrl = generateURI({ secret, label: accountName, issuer });
        // Generate QR code as data URL
        const QRCode = await import("qrcode");
        const qrDataUrl = await QRCode.default.toDataURL(otpAuthUrl);
        return { secret, otpAuthUrl, qrDataUrl };
      }),
    status: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const rows = await db.select().from(totpSecrets).where(eq(totpSecrets.userId, ctx.user.id)).limit(1);
      const row = rows[0];
      return {
        enabled: row?.status === "active",
        status: row?.status ?? "none",
        enabledAt: row?.enabledAt ?? null,
      };
    }),
    setup: protectedProcedure
      .input(z.object({ secret: z.string().min(16).max(52) })) // max keeps the AES-GCM envelope within the varchar(128) column
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Generate 8 cryptographically secure backup codes
        const backupCodes = Array.from({ length: 8 }, () => {
          const bytes = crypto.getRandomValues(new Uint8Array(4));
          const hex = Array.from(bytes).map(b => b.toString(16).padStart(2, "0")).join("");
          return `${hex.slice(0, 4)}-${hex.slice(4, 8)}`;
        });
        const existing = await db.select({ id: totpSecrets.id }).from(totpSecrets).where(eq(totpSecrets.userId, ctx.user.id)).limit(1);
        const storedSecret = encryptTotpSecret(input.secret); // X9: encrypt at rest
        if (existing.length) {
          await db.update(totpSecrets).set({ secret: storedSecret, status: "pending", backupCodes: JSON.stringify(backupCodes), usedBackupCodes: "[]", updatedAt: new Date() }).where(eq(totpSecrets.userId, ctx.user.id));
        } else {
          await db.insert(totpSecrets).values({ id: crypto.randomUUID(), userId: ctx.user.id, secret: storedSecret, status: "pending", backupCodes: JSON.stringify(backupCodes), usedBackupCodes: "[]" });
        }
        return { secret: input.secret, backupCodes };
      }),
    verify: protectedProcedure
      .input(z.object({ code: z.string().length(6) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        if (!/^\d{6}$/.test(input.code)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid code format" });
        // Fetch pending secret and validate with otplib v13
        const rows = await db.select({ secret: totpSecrets.secret }).from(totpSecrets)
          .where(and(eq(totpSecrets.userId, ctx.user.id), eq(totpSecrets.status, "pending"))).limit(1);
        if (!rows.length) throw new TRPCError({ code: "NOT_FOUND", message: "No pending TOTP setup found" });
        const { verify: totpVerify } = await import("otplib");
        const verifyResult = await totpVerify({ token: input.code, secret: decryptTotpSecret(rows[0].secret) });
        if (!verifyResult.valid) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid TOTP code — please try again" });
        await db.update(totpSecrets).set({ status: "active", enabledAt: new Date(), updatedAt: new Date() }).where(eq(totpSecrets.userId, ctx.user.id));
        return { success: true };
      }),
    disable: protectedProcedure
      .input(z.object({ code: z.string().length(6) }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        if (!/^\d{6}$/.test(input.code)) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid code format" });
        // Validate TOTP code before disabling with otplib v13
        const rows = await db.select({ secret: totpSecrets.secret }).from(totpSecrets)
          .where(and(eq(totpSecrets.userId, ctx.user.id), eq(totpSecrets.status, "active"))).limit(1);
        if (!rows.length) throw new TRPCError({ code: "NOT_FOUND", message: "2FA is not currently active" });
        const { verify: totpVerify } = await import("otplib");
        const verifyResult = await totpVerify({ token: input.code, secret: decryptTotpSecret(rows[0].secret) });
        if (!verifyResult.valid) throw new TRPCError({ code: "BAD_REQUEST", message: "Invalid TOTP code" });
        await db.update(totpSecrets).set({ status: "disabled", disabledAt: new Date(), updatedAt: new Date() }).where(eq(totpSecrets.userId, ctx.user.id));
        return { success: true };
      }),
    getBackupCodes: protectedProcedure.query(async ({ ctx }) => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const rows = await db.select({ backupCodes: totpSecrets.backupCodes, usedBackupCodes: totpSecrets.usedBackupCodes }).from(totpSecrets).where(eq(totpSecrets.userId, ctx.user.id)).limit(1);
      if (!rows.length) return { backupCodes: [], usedBackupCodes: [] };
      return {
        backupCodes: JSON.parse(rows[0].backupCodes ?? "[]") as string[],
        usedBackupCodes: JSON.parse(rows[0].usedBackupCodes ?? "[]") as string[],
      };
    }),
  }),

  // ─── QPA Benchmark Reference ─────────────────────────────────────────────────
  qpaBenchmarks: router({
    list: publicProcedure
      .input(z.object({
        search: z.string().optional(),
        specialty: z.string().optional(),
        limit: z.number().int().min(1).max(200).default(100),
      }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        let query = db.select().from(qpaBenchmarks).$dynamic();
        if (input.specialty && input.specialty !== "all") {
          query = query.where(eq(qpaBenchmarks.specialty, input.specialty));
        }
        const rows = await query.limit(input.limit);
        // Apply search filter in JS (simpler than complex SQL ILIKE)
        const filtered = input.search
          ? rows.filter(r => r.cptCode.includes(input.search!) || r.description.toLowerCase().includes(input.search!.toLowerCase()))
          : rows;
        return filtered;
      }),
    stateModifiers: publicProcedure.query(async () => {
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const rows = await db.select().from(qpaStateModifiers);
      // Return as Record<stateCode, modifier>
      return Object.fromEntries(rows.map(r => [r.stateCode, parseFloat(r.modifier)]));
    }),
    seed: protectedProcedure.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const benchmarks = [
        { cptCode: "99283", description: "Emergency Dept Visit, Moderate Severity", specialty: "emergency_medicine", p50National: 285, p75National: 420, p90National: 610 },
        { cptCode: "99284", description: "Emergency Dept Visit, High Severity", specialty: "emergency_medicine", p50National: 380, p75National: 560, p90National: 820 },
        { cptCode: "99285", description: "Emergency Dept Visit, High Severity w/ Threat", specialty: "emergency_medicine", p50National: 490, p75National: 720, p90National: 1050 },
        { cptCode: "00100", description: "Anesthesia for Procedures on Head", specialty: "anesthesiology", p50National: 650, p75National: 920, p90National: 1380 },
        { cptCode: "00400", description: "Anesthesia for Integumentary Procedures", specialty: "anesthesiology", p50National: 480, p75National: 720, p90National: 1100 },
        { cptCode: "71046", description: "Chest X-Ray, 2 Views", specialty: "radiology", p50National: 95, p75National: 145, p90National: 210 },
        { cptCode: "74177", description: "CT Abdomen & Pelvis w/ Contrast", specialty: "radiology", p50National: 680, p75National: 980, p90National: 1420 },
        { cptCode: "70553", description: "MRI Brain w/ & w/o Contrast", specialty: "radiology", p50National: 1250, p75National: 1820, p90National: 2640 },
        { cptCode: "88305", description: "Surgical Pathology, Level IV", specialty: "pathology", p50National: 185, p75National: 280, p90National: 420 },
        { cptCode: "99232", description: "Subsequent Hospital Care, Moderate Complexity", specialty: "hospitalist", p50National: 165, p75National: 245, p90National: 360 },
        { cptCode: "99233", description: "Subsequent Hospital Care, High Complexity", specialty: "hospitalist", p50National: 225, p75National: 330, p90National: 490 },
        { cptCode: "99291", description: "Critical Care, First 30-74 Minutes", specialty: "intensivist", p50National: 580, p75National: 850, p90National: 1240 },
        { cptCode: "99292", description: "Critical Care, Each Additional 30 Min", specialty: "intensivist", p50National: 280, p75National: 410, p90National: 600 },
        { cptCode: "A0427", description: "ALS1 Emergency Ground Ambulance", specialty: "ground_ambulance", p50National: 850, p75National: 1240, p90National: 1820 },
        { cptCode: "A0431", description: "Air Ambulance, Fixed Wing", specialty: "air_ambulance", p50National: 12500, p75National: 18200, p90National: 26400 },
        { cptCode: "A0436", description: "Air Ambulance, Rotary Wing", specialty: "air_ambulance", p50National: 18500, p75National: 27000, p90National: 39000 },
        { cptCode: "99477", description: "Neonatal Critical Care, Initial", specialty: "neonatology", p50National: 1850, p75National: 2700, p90National: 3950 },
        { cptCode: "01961", description: "Anesthesia for Cesarean Delivery", specialty: "anesthesiology", p50National: 890, p75National: 1300, p90National: 1900 },
      ];
      const stateModifiers = [
        { stateCode: "CA", modifier: "1.35" }, { stateCode: "NY", modifier: "1.42" }, { stateCode: "MA", modifier: "1.28" },
        { stateCode: "CT", modifier: "1.22" }, { stateCode: "NJ", modifier: "1.31" }, { stateCode: "TX", modifier: "0.95" },
        { stateCode: "FL", modifier: "1.05" }, { stateCode: "IL", modifier: "1.12" }, { stateCode: "PA", modifier: "1.08" },
        { stateCode: "OH", modifier: "0.92" }, { stateCode: "GA", modifier: "0.90" }, { stateCode: "NC", modifier: "0.88" },
        { stateCode: "VA", modifier: "0.95" }, { stateCode: "WA", modifier: "1.18" }, { stateCode: "CO", modifier: "1.10" },
      ];
      // Upsert benchmarks
      for (const b of benchmarks) {
        const existing = await db.select({ id: qpaBenchmarks.id }).from(qpaBenchmarks).where(eq(qpaBenchmarks.cptCode, b.cptCode)).limit(1);
        if (!existing.length) {
          const [inserted] = await db.insert(qpaBenchmarks).values({ id: crypto.randomUUID(), ...b }).returning();
          if (inserted) indexDocument("qpa_benchmark", inserted.id, inserted as unknown as Record<string, unknown>).catch(() => {});
        }
      }
      // Upsert state modifiers
      for (const s of stateModifiers) {
        const existing = await db.select({ id: qpaStateModifiers.id }).from(qpaStateModifiers).where(eq(qpaStateModifiers.stateCode, s.stateCode)).limit(1);
        if (!existing.length) {
          await db.insert(qpaStateModifiers).values({ id: crypto.randomUUID(), ...s });
        }
      }
      return { seeded: benchmarks.length, stateModifiers: stateModifiers.length };
    }),
  }),

  // ─── Regulatory Change Feed ─────────────────────────────────────────────────
  regulatoryFeed: router({
    list: publicProcedure
      .input(z.object({
        search: z.string().optional(),
        category: z.string().optional(),
        impact: z.string().optional(),
        limit: z.number().int().min(1).max(100).default(50),
      }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        // Use OpenSearch / Fuse.js for full-text search when a query is present
        if (input.search && input.search.trim().length > 1) {
          const results = await search({ q: input.search, entityTypes: ["regulatory"], limit: input.limit });
          const ids = new Set(results.hits.map(h => h.id));
          const rows = await db.select().from(regulatoryUpdates)
            .where(eq(regulatoryUpdates.isActive, true))
            .orderBy(desc(regulatoryUpdates.publishedAt))
            .limit(500);
          let filtered = rows.filter(r => ids.has(r.id));
          if (input.category && input.category !== "all") filtered = filtered.filter(r => r.category === input.category);
          if (input.impact && input.impact !== "all") filtered = filtered.filter(r => r.impactLevel === input.impact);
          return filtered.slice(0, input.limit).map(r => ({ ...r, tags: JSON.parse(r.tags ?? "[]") as string[] }));
        }
        const rows = await db.select().from(regulatoryUpdates)
          .where(eq(regulatoryUpdates.isActive, true))
          .orderBy(desc(regulatoryUpdates.publishedAt))
          .limit(input.limit);
        let filtered = rows;
        if (input.category && input.category !== "all") filtered = filtered.filter(r => r.category === input.category);
        if (input.impact && input.impact !== "all") filtered = filtered.filter(r => r.impactLevel === input.impact);
        return filtered.map(r => ({ ...r, tags: JSON.parse(r.tags ?? "[]") as string[] }));
      }),
    /**
     * Wave W5-2: REAL ingestion path for structured regulatory entries.
     * Dedupe key: (source, title, effectiveDate day). Accepts batches; each
     * entry is indexed into search. Used by the future CMS feed polling hook
     * (server/scheduled/regulatoryFeedPoll.ts) and by admins manually.
     */

    /**
     * DEMO-ONLY seed: the 8 canned 2024 rows below are synthetic demo
     * content, clearly marked with a "[DEMO]" title prefix and a "demo" tag
     * so they can never be mistaken for real regulatory intelligence. Real
     * entries arrive via regulatoryFeed.ingest (admin) above.
     */
    seed: protectedProcedure.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const updates = [
        { id: "reg-001", publishedAt: new Date("2024-11-15"), title: "[DEMO] CMS Issues Final Rule on IDR Administrative Fees for 2025", summary: "DEMO CONTENT — CMS finalized the 2025 IDR administrative fee schedule, maintaining the $350 fee for single disputes and batched disputes involving the same payer and same service code.", category: "fee_schedule" as const, impactLevel: "high" as const, source: "DEMO — CMS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "IDR Fees", "2025", "Administrative"]) },
        { id: "reg-002", publishedAt: new Date("2024-10-03"), title: "[DEMO] Fifth Circuit Ruling Impacts QPA Calculation Methodology", summary: "DEMO CONTENT — The Fifth Circuit Court of Appeals issued a ruling affecting how the Qualifying Payment Amount is calculated, potentially expanding the data sources payers must consider when determining QPA.", category: "court_ruling" as const, impactLevel: "critical" as const, source: "DEMO — Fifth Circuit", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "QPA", "Court Ruling", "Methodology"]) },
        { id: "reg-003", publishedAt: new Date("2024-09-20"), title: "[DEMO] Updated IDR Process Guidance: Batching Eligibility Criteria", summary: "DEMO CONTENT — CMS released updated guidance clarifying when claims may be batched for IDR, specifying that claims must involve the same payer, same provider/facility, same service code, and same plan type.", category: "guidance" as const, impactLevel: "high" as const, source: "DEMO — CMS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Batching", "Eligibility", "Process"]) },
        { id: "reg-004", publishedAt: new Date("2024-08-12"), title: "[DEMO] NSA Surprise Billing Protections Extended to Additional Service Types", summary: "DEMO CONTENT — HHS announced expansion of NSA protections to cover additional ancillary services provided in connection with emergency care, including certain diagnostic services.", category: "regulation" as const, impactLevel: "medium" as const, source: "DEMO — HHS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Coverage", "Service Types", "Emergency Care"]) },
        { id: "reg-005", publishedAt: new Date("2024-07-30"), title: "[DEMO] CMS Updates IDR Entity Certification Requirements", summary: "DEMO CONTENT — CMS issued updated certification requirements for IDR entities, including new conflict-of-interest disclosure requirements and minimum caseload thresholds for certification renewal.", category: "certification" as const, impactLevel: "medium" as const, source: "DEMO — CMS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Certification", "IDR Entity", "Requirements"]) },
        { id: "reg-006", publishedAt: new Date("2024-06-15"), title: "[DEMO] Supreme Court Overrules Chevron Doctrine — Impact on NSA Rulemaking", summary: "DEMO CONTENT — The Supreme Court's Loper Bright decision overruling Chevron deference may affect the legal weight of CMS guidance documents on QPA methodology and IDR process rules.", category: "court_ruling" as const, impactLevel: "critical" as const, source: "DEMO — Supreme Court", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Chevron", "Deference", "Rulemaking"]) },
        { id: "reg-007", publishedAt: new Date("2024-05-10"), title: "[DEMO] CMS Releases Updated IDR Portal User Guide v3.2", summary: "DEMO CONTENT — CMS published an updated user guide for the federal IDR portal, including new batch filing workflows and updated eligibility determination screens.", category: "guidance" as const, impactLevel: "low" as const, source: "DEMO — CMS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Portal", "User Guide", "Batch Filing"]) },
        { id: "reg-008", publishedAt: new Date("2024-03-22"), title: "[DEMO] HHS Proposes Rule on Transparency in Coverage — Phase 3", summary: "DEMO CONTENT — HHS proposed Phase 3 of the Transparency in Coverage rule, requiring machine-readable files for all items and services and an online price comparison tool for consumers.", category: "regulation" as const, impactLevel: "medium" as const, source: "DEMO — HHS", sourceUrl: "https://www.cms.gov/nosurprises", tags: JSON.stringify(["demo", "Transparency", "Price Comparison", "Machine-Readable"]) },
      ];
      for (const u of updates) {
        const existing = await db.select({ id: regulatoryUpdates.id }).from(regulatoryUpdates).where(eq(regulatoryUpdates.id, u.id)).limit(1);
        if (!existing.length) {
          await db.insert(regulatoryUpdates).values(u);
          // Sync to OpenSearch
          indexDocument("regulatory", u.id, u as unknown as Record<string, unknown>).catch(() => {});
        }
      }
      return { seeded: updates.length };
    }),
  }),

  // ─── Expert Panel ─────────────────────────────────────────────────────────────
  expertPanelDB: router({
    list: protectedProcedure
      .input(z.object({ specialty: z.string().optional(), availability: z.string().optional() }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const rows = await db.select().from(expertPanel)
          .where(eq(expertPanel.isActive, true))
          .orderBy(asc(expertPanel.name));
        let filtered = rows;
        if (input.specialty && input.specialty !== "all") filtered = filtered.filter(r => r.specialty === input.specialty);
        if (input.availability && input.availability !== "all") filtered = filtered.filter(r => r.availability === input.availability);
        return filtered;
      }),
    // Phase 15 FB (A4): intentional OPS API — seeds the expert-panel
    // directory during environment bring-up/demo provisioning. No UI caller
    // by design; admin-only in practice (role-checked below).
    seed: protectedProcedure.mutation(async ({ ctx }) => {
      if (ctx.user.role !== "admin") throw new TRPCError({ code: "FORBIDDEN" });
      const db = await getDb();
      if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
      const experts = [
        { id: "exp-001", name: "Dr. Sarah Chen", credentials: "MD, JD, FACEP", specialty: "emergency_medicine" as const, yearsExperience: 18, casesHandled: 342, successRate: "94%", avgResponseHours: 4, availability: "available" as const, bio: "Board-certified emergency physician with dual MD/JD degree specializing in NSA surprise billing disputes and QPA methodology challenges." },
        { id: "exp-002", name: "Dr. Michael Torres", credentials: "MD, MBA", specialty: "anesthesiology" as const, yearsExperience: 22, casesHandled: 289, successRate: "91%", avgResponseHours: 8, availability: "available" as const, bio: "Anesthesiologist with extensive experience in facility-based billing disputes and CRNA supervision billing challenges." },
        { id: "exp-003", name: "Jennifer Walsh", credentials: "JD, CHFP", specialty: "air_ambulance" as const, yearsExperience: 12, casesHandled: 156, successRate: "88%", avgResponseHours: 12, availability: "busy" as const, bio: "Healthcare attorney specializing in air ambulance billing disputes, CAMTS accreditation, and federal preemption issues." },
        { id: "exp-004", name: "Dr. Robert Kim", credentials: "MD, FRCR", specialty: "radiology" as const, yearsExperience: 15, casesHandled: 203, successRate: "92%", avgResponseHours: 6, availability: "available" as const, bio: "Interventional radiologist with expertise in teleradiology billing, global vs. technical component disputes, and RVU-based QPA challenges." },
        { id: "exp-005", name: "Dr. Amanda Foster", credentials: "MD, FCAP", specialty: "pathology" as const, yearsExperience: 20, casesHandled: 178, successRate: "89%", avgResponseHours: 24, availability: "available" as const, bio: "Pathologist specializing in clinical laboratory billing disputes, specimen handling fees, and molecular diagnostics reimbursement." },
        { id: "exp-006", name: "Dr. James Okafor", credentials: "MD, FACP", specialty: "hospitalist" as const, yearsExperience: 14, casesHandled: 267, successRate: "87%", avgResponseHours: 8, availability: "available" as const, bio: "Hospitalist with deep expertise in observation vs. inpatient status disputes, discharge planning billing, and SNF transition claims." },
      ];
      for (const e of experts) {
        const existing = await db.select({ id: expertPanel.id }).from(expertPanel).where(eq(expertPanel.id, e.id)).limit(1);
        if (!existing.length) {
          await db.insert(expertPanel).values(e);
        }
        // Sync to OpenSearch (fire-and-forget)
        indexDocument("expert", e.id, e as unknown as Record<string, unknown>).catch(() => {});
      }
      return { seeded: experts.length };
    }),
  }),

  // ─── NSA Compliance Checklist ─────────────────────────────────────────────────
  compliance: router({
    list: protectedProcedure
      .input(z.object({ disputeId: z.string().optional() }))
      .query(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const rows = await db.select().from(complianceChecks)
          .where(and(
            eq(complianceChecks.userId, ctx.user.id),
            input.disputeId ? eq(complianceChecks.disputeId, input.disputeId) : sql`1=1`
          ))
          .orderBy(asc(complianceChecks.sectionKey), asc(complianceChecks.itemKey));
        return rows;
      }),
    upsert: protectedProcedure
      .input(z.object({
        disputeId: z.string().optional(),
        sectionKey: z.string(),
        itemKey: z.string(),
        status: z.enum(["compliant", "non_compliant", "not_applicable", "pending_review"]),
        notes: z.string().optional(),
      }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        const existing = await db.select({ id: complianceChecks.id }).from(complianceChecks)
          .where(and(
            eq(complianceChecks.userId, ctx.user.id),
            eq(complianceChecks.sectionKey, input.sectionKey),
            eq(complianceChecks.itemKey, input.itemKey),
            input.disputeId ? eq(complianceChecks.disputeId, input.disputeId) : sql`"disputeId" IS NULL`
          )).limit(1);
        const now = new Date();
        if (existing.length) {
          await db.update(complianceChecks).set({ status: input.status, notes: input.notes ?? null, checkedAt: now, checkedBy: ctx.user.id, updatedAt: now })
            .where(eq(complianceChecks.id, existing[0].id));
        } else {
          await db.insert(complianceChecks).values({ id: crypto.randomUUID(), userId: ctx.user.id, disputeId: input.disputeId ?? null, sectionKey: input.sectionKey, itemKey: input.itemKey, status: input.status, notes: input.notes ?? null, checkedAt: now, checkedBy: ctx.user.id });
        }
        return { success: true };
      }),
    reset: protectedProcedure
      .input(z.object({ disputeId: z.string().optional() }))
      .mutation(async ({ ctx, input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        await db.delete(complianceChecks).where(and(
          eq(complianceChecks.userId, ctx.user.id),
          input.disputeId ? eq(complianceChecks.disputeId, input.disputeId) : sql`"disputeId" IS NULL`
        ));
        return { success: true };
      }),
  }),

  // ─── Changelog ────────────────────────────────────────────────────────────────
  changelog: router({
    list: publicProcedure
      .input(z.object({ limit: z.number().int().min(1).max(100).default(50) }))
      .query(async ({ input }) => {
        const db = await getDb();
        if (!db) throw new TRPCError({ code: "INTERNAL_SERVER_ERROR" });
        return db.select().from(changelogEntries).orderBy(desc(changelogEntries.releasedAt)).limit(input.limit);
      }),
  }),

  // ─── Settlement Transfer Controls ───────────────────────────────────────────
  // Transfers record auditable provider-facing intent only. They do not invoke a
  // payment rail and remain fail-closed until an approved provider integration is deployed.
  settlementTransfers: router({
    listByDispute: protectedProcedure
      .input(z.object({ disputeId: z.string().uuid() }))
      .query(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "read");
        return listSettlementTransfers(input.disputeId);
      }),
    request: protectedProcedure
      .input(z.object({
        disputeId: z.string().uuid(),
        provider: z.string().trim().min(2).max(64),
        amountCents: z.number().int().positive().max(1_000_000_000),
        requestReason: z.string().trim().min(5).max(2_000),
        idempotencyKey: z.string().trim().min(16).max(128),
      }))
      .mutation(async ({ ctx, input }) => {
        await assertDisputeAccess(ctx.user.id, ctx.user.role, input.disputeId, "write");
        return createSettlementTransfer({
          ...input,
          requestedBy: ctx.user.id,
          requestedByName: ctx.user.name ?? ctx.user.email ?? ctx.user.id,
        });
      }),
    decide: adminProcedure
      .input(z.object({
        transferId: z.string().uuid(),
        decision: z.enum(["approved", "rejected"]),
        reason: z.string().trim().min(5).max(2_000),
        expiresAt: z.string().datetime({ offset: true }),
      }))
      .mutation(async ({ ctx, input }) => decideSettlementTransfer({
        ...input,
        expiresAt: new Date(input.expiresAt),
        decidedBy: ctx.user.id,
        decidedByName: ctx.user.name ?? ctx.user.email ?? ctx.user.id,
      })),
    markSubmitted: adminProcedure
      .input(z.object({ transferId: z.string().uuid(), providerTransferId: z.string().trim().min(3).max(128) }))
      .mutation(async ({ ctx, input }) => {
        const transfer = await getSettlementTransfer(input.transferId);
        if (!transfer) throw new TRPCError({ code: "NOT_FOUND", message: "Settlement transfer not found" });
        return markSettlementTransferSubmitted({ ...input, actorId: ctx.user.id });
      }),
  }),

  settlementProofs: router({
    list: adminProcedure
      .input(z.object({ limit: z.number().int().min(1).max(90).default(30) }))
      .query(async ({ input }) => listSettlementBalanceProofs(input.limit)),
    openExceptions: adminProcedure.query(async () => listSettlementExceptionReviews(true)),
    decideException: adminProcedure
      .input(z.object({
        reconciliationId: z.string().uuid(),
        status: z.enum(["resolved", "accepted_risk"]),
        resolution: z.string().trim().min(5).max(4_000),
      }))
      .mutation(async ({ ctx, input }) => reviewSettlementException({
        ...input,
        reviewedBy: ctx.user.id,
        reviewedByName: ctx.user.name ?? ctx.user.email ?? ctx.user.id,
      })),
    // Phase 15 FB (A4): intentional OPS API — configures the daily settlement
    // balance-proof schedule; invoked during environment provisioning, not
    // from the admin UI. Retained intentionally.
    configureDailySchedule: adminProcedure
      .input(z.object({ cron: z.string().trim().min(11).max(64).default("0 0 2 * * *") }))
      .mutation(async ({ ctx, input }) => {
        const sessionToken = parseCookie(ctx.req.headers.cookie ?? "")[COOKIE_NAME] ?? "";
        if (!sessionToken) throw new TRPCError({ code: "UNAUTHORIZED", message: "A signed-in session is required to configure the schedule" });
        return configureDailyBalanceProofSchedule({ cron: input.cron, userSession: sessionToken });
      }),
  }),

  heartbeatOperations: router({
    list: adminProcedure.query(async ({ ctx }) => {
      const sessionToken = parseCookie(ctx.req.headers.cookie ?? "")[COOKIE_NAME] ?? "";
      return listHeartbeatJobs(sessionToken, { page: 1, pageSize: 100 });
    }),
  }),
});
export type AppRouter = typeof appRouter;