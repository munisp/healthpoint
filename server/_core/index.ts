import "dotenv/config";
import express, { Request, Response, NextFunction } from "express";
import { createServer } from "http";
import net from "net";
import cors from "cors";
import rateLimit from "express-rate-limit";
import slowDown from "express-slow-down";
import compression from "compression";
import hpp from "hpp";
import morgan from "morgan";
import { v4 as uuidv4 } from "uuid";
import { createExpressMiddleware } from "@trpc/server/adapters/express";
import { trpcBatchSizeGuard, ollamaActiveBackendGuard, TRPC_MAX_BATCH_SIZE } from "./trpc-guards";
import { registerKeycloakRoutes } from "./keycloak";
import { bootstrapOpenSearchIndices } from "../search";
import { startKafkaConsumer } from "../events/kafka-consumer";
import { assertDisputeAccess, bootstrapPermifySchema } from "../authz";
// rootRouter (server/app-router.ts) = appRouter + idrCompliance barrel merge;
// routers.ts itself is workstream-owned and intentionally not edited here.
import { rootRouter } from "../app-router";
import { createContext } from "./context";
import { serveStatic, setupVite } from "./vite";
import { deadlineCheckHandler } from "../scheduled/deadlineCheck";
import { idrDeadlineCheckHandler } from "../scheduled/idrDeadlineCheck";
import { deadlineAutopilotHandler } from "../scheduled/deadlineAutopilot";
import { weeklyDigestHandler } from "../scheduled/weeklyDigest";
import { settlementBalanceProofHandler } from "../scheduled/settlementBalanceProof";
import { ledgerReconciliationHandler } from "../scheduled/ledgerReconciliation";
import { webhookRetryWorkerHandler } from "../scheduled/webhookRetryWorker";
import { notificationRetryWorkerHandler } from "../scheduled/notificationRetryWorker";
import { dailyDigestHandler } from "../scheduled/dailyDigest";
import { regulatoryFeedPollHandler } from "../scheduled/regulatoryFeedPoll";
import { bulkFhirWorkerHandler } from "../scheduled/bulkFhirWorker";
import { retentionWorkerHandler, startRetentionWorker } from "../scheduled/retentionWorker";
import { offerModelRefreshHandler } from "../scheduled/offerModelRefresh";
import { learningLoopRefreshHandler } from "../scheduled/learningLoopRefresh";
import { rpaCheckpointSweepHandler, startRpaCheckpointSweepWorker } from "../scheduled/rpaCheckpointSweep";
import { ENV } from "./env";
import {
  SETTLEMENT_EVENT_ID_HEADER,
  SETTLEMENT_KEY_ID_HEADER,
  SETTLEMENT_SIGNATURE_HEADER,
  SETTLEMENT_TIMESTAMP_HEADER,
  parseSettlementCallbackKeyring,
  verifySettlementCallbackSignature,
  deriveSettlementCallbackNonce,
  claimSettlementCallbackNonce,
} from "../settlement-auth";
import {
  parseSettlementMtlsFingerprints,
  SETTLEMENT_MTLS_FINGERPRINT_HEADER,
  SETTLEMENT_MTLS_INGRESS_TOKEN_HEADER,
  SETTLEMENT_MTLS_VERIFIED_HEADER,
  verifySettlementMtls,
} from "../settlement-mtls";
import { reconcileAuthenticatedSettlementCallback, settlementCallbackSchema } from "../settlement";
import { providerSettlementReportSchema, reconcileProviderSettlementReport } from "../settlement-lifecycle";
import { LedgerIntegrityError } from "../ledger";
import { startOutboxWorker } from "../outbox-worker";
import { startLedgerReconciliationScheduler } from "../reconciliation-scheduler";
import { isTigerBeetleEnabled, startTigerBeetleTunnel, stopTigerBeetleTunnel } from "../tigerbeetle";
import { createScheduledAuth } from "../scheduled-auth";
import { securityHeaders } from "./security-headers";
import { isOriginAllowed } from "./cors-policy";
import { apiRateLimiter, authRateLimiter, sensitiveRateLimiter } from "../auth/ratelimit";
import { requireApiAdmin, requireApiAuth } from "../auth/bearer";

// ─── Startup ENV validation ──────────────────────────────────────────────────
function validateEnv() {
  const required: (keyof typeof ENV)[] = ["cookieSecret"];
  const missing = required.filter(k => !ENV[k]);
  if (missing.length && ENV.isProduction) {
    throw new Error(`Missing required environment variables: ${missing.join(", ")}`);
  }
  if (!ENV.cookieSecret || ENV.cookieSecret.length < 16) {
    console.warn("[startup] JWT_SECRET is weak or missing — using insecure default in dev");
  }
  if (ENV.isProduction) {
    const databaseUrl = process.env.EXTERNAL_POSTGRES_URL?.trim() || (process.env.DATABASE_URL ?? "");
    if (!/^postgres(?:ql)?:\/\//.test(databaseUrl)) {
      throw new Error("Production requires EXTERNAL_POSTGRES_URL or DATABASE_URL to be an open-source PostgreSQL connection string");
    }
    if (process.env.EXTERNAL_POSTGRES_URL?.trim()) {
      const external = new URL(process.env.EXTERNAL_POSTGRES_URL);
      if (external.searchParams.get("sslmode") !== "verify-ca" || !external.searchParams.get("sslrootcert")) {
        throw new Error("Production EXTERNAL_POSTGRES_URL requires sslmode=verify-ca and sslrootcert");
      }
      if (!process.env.EXTERNAL_POSTGRES_TLS_SERVER_NAME?.trim()) {
        throw new Error("Production EXTERNAL_POSTGRES_TLS_SERVER_NAME is required for strict certificate hostname validation");
      }
    }
    const keyring = parseSettlementCallbackKeyring(process.env.SETTLEMENT_CALLBACK_KEYRING);
    if (!keyring) {
      throw new Error("Production requires a versioned SETTLEMENT_CALLBACK_KEYRING before settlement callbacks are enabled");
    }
    if (!process.env.SETTLEMENT_MTLS_CLIENT_CA_PEM || !parseSettlementMtlsFingerprints(process.env.SETTLEMENT_MTLS_CLIENT_FINGERPRINTS).length) {
      throw new Error("Production requires provider mTLS CA material and an allowed certificate fingerprint");
    }
    if (!process.env.SETTLEMENT_MTLS_INGRESS_TOKEN || process.env.SETTLEMENT_MTLS_INGRESS_TOKEN.length < 32) {
      throw new Error("Production requires a high-entropy settlement mTLS ingress token");
    }
  }
}

// ─── Port helpers ─────────────────────────────────────────────────────────────
function isPortAvailable(port: number): Promise<boolean> {
  return new Promise(resolve => {
    const server = net.createServer();
    server.listen(port, () => { server.close(() => resolve(true)); });
    server.on("error", () => resolve(false));
  });
}

async function findAvailablePort(startPort = 3000): Promise<number> {
  for (let port = startPort; port < startPort + 20; port++) {
    if (await isPortAvailable(port)) return port;
  }
  throw new Error(`No available port found starting from ${startPort}`);
}

// ─── Scheduled endpoint auth ─────────────────────────────────────────────────
// Production fails closed: createScheduledAuth throws when the secret is empty.
const SCHEDULED_SECRET = process.env.SCHEDULED_SECRET ?? (ENV.isProduction ? "" : "dev-scheduled-secret");
if (!process.env.SCHEDULED_SECRET && !ENV.isProduction) {
  console.warn("[startup] SCHEDULED_SECRET is not set — using the insecure development default; never deploy without it");
}
const scheduledAuth = createScheduledAuth(ENV.isProduction, SCHEDULED_SECRET);

// ─── Server startup ───────────────────────────────────────────────────────────
async function startServer() {
  validateEnv();
  if (isTigerBeetleEnabled()) {
    // TigerBeetle is an optional ledger acceleration capability while payment
    // execution is disabled. Its mTLS proxy must never make the HTTP service
    // unavailable; any TigerBeetle-dependent operation observes readiness and
    // fails closed instead of substituting another settlement path.
    void startTigerBeetleTunnel().then(
      () => console.info("[startup] TigerBeetle mTLS tunnel is ready"),
      error => console.error("[startup] TigerBeetle mTLS tunnel unavailable; dependent operations remain fail-closed", error)
    );
  }

  const app = express();
  // Behind the ingress (and Cloudflare) every request arrives from a private
  // cluster IP with X-Forwarded-For set. Without trust proxy, req.ip is the
  // ingress for every user, so express-rate-limit keyed all clients into one
  // bucket (and warned ERR_ERL_UNEXPECTED_X_FORWARDED_FOR). Trust only
  // private-range hops by default; override with TRUST_PROXY (an Express
  // trust-proxy value, e.g. "1" or "loopback, 10.0.0.0/8").
  const trustProxy = process.env.TRUST_PROXY?.trim();
  app.set("trust proxy", trustProxy ? (/^\d+$/.test(trustProxy) ? Number(trustProxy) : trustProxy) : "loopback, linklocal, uniquelocal");
  const server = createServer(app);

  // ── Security headers ────────────────────────────────────────────────────────
  // Centralized in server/_core/security-headers.ts (helmet): hardened CSP for
  // the Vite PWA client, HSTS, nosniff, Referrer-Policy, frame-ancestors 'none'.
  app.use(securityHeaders(ENV.isProduction));

  // ── CORS ──────────────────────────────────────────────────────────────────
  // Configure via ALLOWED_ORIGINS env var (comma-separated list of origins).
  // Policy in server/_core/cors-policy.ts: the app's own origin is always
  // allowed; in production other origins must be listed. A disallowed origin
  // gets a 403 here — never an error thrown into the 500 handler.
  const configuredOrigins = [ENV.appUrl, ...ENV.allowedOrigins].filter(Boolean);
  // Export for testing
  (app as any).__allowedOrigins = configuredOrigins;
  app.use((req: Request, res: Response, next: NextFunction) => {
    const allowed = isOriginAllowed(
      { origin: req.headers.origin, host: req.headers.host },
      { isProduction: ENV.isProduction, configuredOrigins },
    );
    if (allowed) return next();
    console.warn(`[cors] rejected origin ${req.headers.origin} for ${req.method} ${req.path} — add it to ALLOWED_ORIGINS if it is legitimate`);
    res.status(403).json({ error: "Origin not allowed" });
  });
  app.use(
    cors({
      // Only origins that passed the gate above reach here, so reflect them.
      origin: true,
      credentials: true,
      methods: ["GET", "POST", "PUT", "PATCH", "DELETE", "OPTIONS"],
      allowedHeaders: ["Content-Type", "Authorization", "X-Requested-With"],
    })
  );

  // ── Response compression ────────────────────────────────────────────────
  app.use(compression());

  // ── HTTP Parameter Pollution protection ──────────────────────────────────
  app.use(hpp());

  // ── Request ID tracing ───────────────────────────────────────────────────
  // Attach a unique X-Request-ID to every request for distributed tracing
  app.use((req: Request, res: Response, next: NextFunction) => {
    const reqId = (req.headers["x-request-id"] as string) || uuidv4();
    res.setHeader("X-Request-ID", reqId);
    (req as any).requestId = reqId;
    next();
  });

  // ── Rate limiting ──────────────────────────────────────────────────────────
  // Global limiter: 200 req/min per IP
  app.use(
    rateLimit({
      windowMs: 60_000,
      max: 200,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many requests — please slow down" },
      skip: () => !ENV.isProduction, // Only enforce in production
    })
  );

  // Stricter limiter for auth endpoints: 20 req/min per IP
  app.use(
    "/api/auth",
    rateLimit({
      windowMs: 60_000,
      max: 20,
      standardHeaders: true,
      legacyHeaders: false,
      message: { error: "Too many authentication attempts" },
      skip: () => !ENV.isProduction,
    })
  );

  // Brute-force slow-down for auth endpoints: delay after 5 requests
  app.use(
    "/api/auth",
    slowDown({
      windowMs: 60_000,
      delayAfter: 5,
      delayMs: (hits) => hits * 200, // 200ms, 400ms, 600ms...
      skip: () => !ENV.isProduction,
    })
  );

  // ── Redis-backed distributed rate limiting (server/auth/ratelimit.ts) ─────
  // Limits are per-instance-independent (shared via Redis). Auth/token,
  // settlement/payment, PHI routes, and (phase 24, F3) the general tRPC
  // limiter FAIL CLOSED in production when Redis is unavailable. Limits
  // configurable via RATE_LIMIT_* env vars.
  app.use("/api/auth", authRateLimiter());
  app.use("/api/settlement", sensitiveRateLimiter());
  app.use("/api/fhir", sensitiveRateLimiter());
  app.use("/api/trpc", apiRateLimiter());

  // ── Request logging (morgan) ──────────────────────────────────────────────
  // Use 'combined' format in production for full Apache-style logs, 'dev' in development
  app.use(morgan(ENV.isProduction ? "combined" : "dev"));

  // ── Authenticated settlement-provider callbacks ───────────────────────────
  // This route must stay before express.json so the signature covers the exact
  // bytes received from the provider. It records externally settled evidence;
  // it never initiates or releases funds.
  app.post("/api/settlement/callbacks", express.raw({ type: "application/json", limit: "256kb" }), async (req: Request, res: Response) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const mtls = verifySettlementMtls({
      required: ENV.isProduction || process.env.SETTLEMENT_MTLS_REQUIRED === "true",
      verifiedHeader: req.header(SETTLEMENT_MTLS_VERIFIED_HEADER) ?? undefined,
      fingerprintHeader: req.header(SETTLEMENT_MTLS_FINGERPRINT_HEADER) ?? undefined,
      ingressTokenHeader: req.header(SETTLEMENT_MTLS_INGRESS_TOKEN_HEADER) ?? undefined,
      expectedIngressToken: process.env.SETTLEMENT_MTLS_INGRESS_TOKEN,
      allowedFingerprints: parseSettlementMtlsFingerprints(process.env.SETTLEMENT_MTLS_CLIENT_FINGERPRINTS),
    });
    if (!mtls.valid) {
      res.status(401).json({ error: "Invalid settlement mTLS ingress", reason: mtls.reason });
      return;
    }
    const verification = verifySettlementCallbackSignature({
      secret: process.env.SETTLEMENT_CALLBACK_SECRET,
      keyring: parseSettlementCallbackKeyring(process.env.SETTLEMENT_CALLBACK_KEYRING),
      keyId: req.header(SETTLEMENT_KEY_ID_HEADER),
      timestamp: req.header(SETTLEMENT_TIMESTAMP_HEADER),
      signature: req.header(SETTLEMENT_SIGNATURE_HEADER),
      rawBody,
    });
    if (!verification.valid) {
      res.status(401).json({ error: "Invalid settlement callback", reason: verification.reason });
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBody);
    } catch {
      res.status(400).json({ error: "Settlement callback body must be valid JSON" });
      return;
    }
    const parsed = settlementCallbackSchema.safeParse(parsedPayload);
    if (!parsed.success) {
      res.status(400).json({ error: "Invalid settlement callback payload", issues: parsed.error.issues });
      return;
    }
    const providerEventHeader = req.header(SETTLEMENT_EVENT_ID_HEADER);
    if (!providerEventHeader || providerEventHeader !== parsed.data.eventId) {
      res.status(400).json({ error: "Settlement event identifier header does not match the signed payload" });
      return;
    }
    const expectedProvider = process.env.SETTLEMENT_CALLBACK_PROVIDER ?? "mojaloop";
    if (parsed.data.provider !== expectedProvider) {
      res.status(403).json({ error: "Unexpected settlement provider" });
      return;
    }

    try {
      // Replay guard (G1): atomically claim the derived per-transmission nonce
      // in the same request path as verification, before any business effect.
      const nonce = deriveSettlementCallbackNonce({
        signature: req.header(SETTLEMENT_SIGNATURE_HEADER) as string,
        timestamp: req.header(SETTLEMENT_TIMESTAMP_HEADER) as string,
        rawBody,
      });
      if (!(await claimSettlementCallbackNonce(nonce))) {
        console.warn("[settlement] replayed callback rejected", { requestId: (req as any).requestId });
        res.status(409).json({ error: "Settlement callback replay detected" });
        return;
      }
      const reconciliation = await reconcileAuthenticatedSettlementCallback(parsed.data, parsedPayload as Record<string, unknown>);
      res.setHeader("Cache-Control", "no-store");
      res.status(reconciliation.duplicate ? 200 : 202).json({
        status: reconciliation.duplicate ? "duplicate" : "reconciled",
        settlementCallbackId: reconciliation.settlementCallbackId,
        ledgerEntryId: reconciliation.ledgerEntryId,
      });
    } catch (error) {
      const message = error instanceof Error ? error.message : "Settlement reconciliation failed";
      const status = error instanceof LedgerIntegrityError ? 409 : 503;
      console.error("[settlement] authenticated callback reconciliation failed", { requestId: (req as any).requestId, message });
      res.status(status).json({ error: "Settlement callback was not reconciled", message });
    }
  });

  // Provider reports are independently signed and arrive only through the same
  // trusted mutual-TLS ingress. They reconcile a pre-authorized transfer; no
  // browser or internal tRPC procedure can manufacture a provider report.
  app.post("/api/settlement/reports", express.raw({ type: "application/json", limit: "256kb" }), async (req: Request, res: Response) => {
    const rawBody = Buffer.isBuffer(req.body) ? req.body.toString("utf8") : "";
    const mtls = verifySettlementMtls({
      required: ENV.isProduction || process.env.SETTLEMENT_MTLS_REQUIRED === "true",
      verifiedHeader: req.header(SETTLEMENT_MTLS_VERIFIED_HEADER) ?? undefined,
      fingerprintHeader: req.header(SETTLEMENT_MTLS_FINGERPRINT_HEADER) ?? undefined,
      ingressTokenHeader: req.header(SETTLEMENT_MTLS_INGRESS_TOKEN_HEADER) ?? undefined,
      expectedIngressToken: process.env.SETTLEMENT_MTLS_INGRESS_TOKEN,
      allowedFingerprints: parseSettlementMtlsFingerprints(process.env.SETTLEMENT_MTLS_CLIENT_FINGERPRINTS),
    });
    if (!mtls.valid) {
      res.status(401).json({ error: "Invalid settlement mTLS ingress", reason: mtls.reason });
      return;
    }
    const verification = verifySettlementCallbackSignature({
      secret: process.env.SETTLEMENT_CALLBACK_SECRET,
      keyring: parseSettlementCallbackKeyring(process.env.SETTLEMENT_CALLBACK_KEYRING),
      keyId: req.header(SETTLEMENT_KEY_ID_HEADER),
      timestamp: req.header(SETTLEMENT_TIMESTAMP_HEADER),
      signature: req.header(SETTLEMENT_SIGNATURE_HEADER),
      rawBody,
    });
    if (!verification.valid) {
      res.status(401).json({ error: "Invalid settlement report", reason: verification.reason });
      return;
    }

    let parsedPayload: unknown;
    try {
      parsedPayload = JSON.parse(rawBody);
    } catch {
      res.status(400).json({ error: "Settlement report body must be valid JSON" });
      return;
    }
    const parsed = providerSettlementReportSchema.safeParse(parsedPayload);
    if (!parsed.success) {
      res.status(400).json({ error: "Settlement report payload", issues: parsed.error.issues });
      return;
    }
    if (req.header(SETTLEMENT_EVENT_ID_HEADER) !== parsed.data.reportId) {
      res.status(400).json({ error: "Settlement report identifier header does not match the signed payload" });
      return;
    }
    const expectedProvider = process.env.SETTLEMENT_CALLBACK_PROVIDER ?? "mojaloop";
    if (parsed.data.provider !== expectedProvider) {
      res.status(403).json({ error: "Unexpected settlement provider" });
      return;
    }
    try {
      // Replay guard (G1): same derived-nonce protection as /callbacks.
      const nonce = deriveSettlementCallbackNonce({
        signature: req.header(SETTLEMENT_SIGNATURE_HEADER) as string,
        timestamp: req.header(SETTLEMENT_TIMESTAMP_HEADER) as string,
        rawBody,
      });
      if (!(await claimSettlementCallbackNonce(nonce))) {
        console.warn("[settlement] replayed report rejected", { requestId: (req as any).requestId });
        res.status(409).json({ error: "Settlement report replay detected" });
        return;
      }
      const reconciliation = await reconcileProviderSettlementReport(parsed.data, parsedPayload as Record<string, unknown>);
      res.setHeader("Cache-Control", "no-store");
      res.status(reconciliation.duplicate ? 200 : reconciliation.reconciliationStatus === "exception" ? 409 : 202).json(reconciliation);
    } catch (error) {
      const message = error instanceof Error ? error.message : "Settlement report reconciliation failed";
      const status = error instanceof LedgerIntegrityError ? 409 : 503;
      console.error("[settlement] provider report reconciliation failed", { requestId: (req as any).requestId, message });
      res.status(status).json({ error: "Settlement report was not reconciled", message });
    }
  });

  // ── Phase 19: raw bulk-upload chunk endpoint ──────────────────────────────
  // Raw routes that need exact request bytes MUST stay before express.json
  // (precedent: /api/settlement/callbacks above). The Phase 20 Stripe webhook
  // (POST /api/billing/stripe-webhook) will follow the same convention and be
  // registered in this block. Chunk bodies are opaque octet-streams; auth is
  // the session cookie / Bearer token via the same createContext as tRPC.
  app.use("/api/bulk-upload", apiRateLimiter());
  app.put(
    "/api/bulk-upload/:sessionId/chunks/:chunkIndex",
    express.raw({ type: () => true, limit: "10mb" }),
    async (req: Request, res: Response) => {
      const { handleChunkUpload } = await import("../ingest/chunk-handler");
      await handleChunkUpload(req, res);
    }
  );

  // ── Stripe billing webhook (Phase 20-C) ───────────────────────────────────
  // Must stay BEFORE express.json so the HMAC signature covers the exact
  // bytes received (settlement-callback precedent; coexists with the Phase 19
  // bulk-upload raw mount above). Raw only; no auth cookies — Stripe is the
  // caller and the signature IS the authentication. Fail-closed: 503 when
  // STRIPE_* env is absent, 401 on any signature failure.
  app.post(
    "/api/billing/stripe-webhook",
    express.raw({ type: "application/json", limit: "256kb" }),
    async (req: Request, res: Response) => {
      const { stripeWebhookHandler } = await import("../billing/stripe-webhook");
      await stripeWebhookHandler(req, res);
    }
  );

  // ── Body parsers ──────────────────────────────────────────────────────────
  app.use(express.json({ limit: "50mb" }));
  app.use(express.urlencoded({ limit: "50mb", extended: true }));

  // ── Structured JSON logging for production ────────────────────────────────
  if (ENV.isProduction) {
    morgan.token("request-id", (req: Request) => (req as any).requestId ?? "-");
    morgan.token("user-id", (req: Request) => (req as any).user?.id ?? "-");
    app.use(morgan((tokens, req, res) => {
      return JSON.stringify({
        timestamp: new Date().toISOString(),
        requestId: tokens["request-id"](req, res),
        method: tokens.method(req, res),
        url: tokens.url(req, res),
        status: tokens.status(req, res),
        responseTimeMs: parseFloat(tokens["response-time"](req, res) ?? "0"),
        // morgan has no "content-length" token of its own — read the response header via tokens.res().
        contentLength: Number(tokens.res(req, res, "content-length")) || null,
        userId: tokens["user-id"](req, res),
        userAgent: tokens["user-agent"](req, res),
        remoteAddr: tokens["remote-addr"](req, res),
      });
    }));
  }

  // ── Health check ──────────────────────────────────────────────────────────
  const startTime = Date.now();
  app.get("/api/health", async (_req: Request, res: Response) => {
    let dbOk = false;
    try {
      const { getDb } = await import("../db");
      const db = await getDb();
      dbOk = db !== null;
    } catch { /* db unavailable */ }

    const status = dbOk ? 200 : 503;
    res.status(status).json({
      ok: dbOk,
      db: dbOk ? "connected" : "unavailable",
      version: process.env.npm_package_version ?? "unknown",
      uptime: Math.round((Date.now() - startTime) / 1000),
      env: ENV.isProduction ? "production" : "development",
    });
  });

  // ── Liveness probe (Kubernetes/Docker-compatible) ─────────────────────────────────
  app.get("/api/ready", (_req: Request, res: Response) => {
    res.status(200).json({ ready: true, uptime: Math.round((Date.now() - startTime) / 1000) });
  });

  // ── /healthz — process liveness only ──────────────────────────────────────
  // Never touches dependencies; returns 200 as long as the HTTP server answers.
  // Used by Docker/Kubernetes liveness probes. Do not point load balancers here.
  app.get("/healthz", (_req: Request, res: Response) => {
    res.status(200).json({ status: "ok", uptime: Math.round((Date.now() - startTime) / 1000) });
  });

  // ── /readyz — dependency readiness gate ───────────────────────────────────
  // Fails closed (503) unless PostgreSQL AND Redis answer within
  // READYZ_TIMEOUT_MS (default 2000). Compose healthchecks, orchestrator
  // readiness probes, and load balancers must gate traffic on this endpoint.
  app.get("/readyz", async (_req: Request, res: Response) => {
    const timeoutMs = parseInt(process.env.READYZ_TIMEOUT_MS ?? "2000", 10);
    const withTimeout = (p: Promise<unknown>, label: string) =>
      Promise.race([
        p,
        new Promise((_resolve, reject) =>
          setTimeout(() => reject(new Error(`${label} probe timed out after ${timeoutMs}ms`)), timeoutMs)
        ),
      ]);

    let dbOk = false;
    try {
      // getDb() verifies connectivity with SELECT 1 before resolving.
      const { getDb } = await import("../db");
      const db = (await withTimeout(getDb(), "postgres")) as unknown;
      dbOk = db !== null;
    } catch { /* stays false */ }

    let redisOk = false;
    try {
      const { getRedisClient } = await import("../redis");
      const client = getRedisClient();
      if (!client) throw new Error("Redis client not configured");
      await withTimeout(client.ping(), "redis");
      redisOk = true;
    } catch { /* stays false */ }

    const ready = dbOk && redisOk;
    res.status(ready ? 200 : 503).json({
      ready,
      checks: {
        postgres: dbOk ? "ok" : "unavailable",
        redis: redisOk ? "ok" : "unavailable",
      },
      uptime: Math.round((Date.now() - startTime) / 1000),
    });
  });

  // ── FHIR R4 read endpoint — GET /api/fhir/Claim/:id ───────────────────────
  // Returns a dispute as a FHIR R4 Claim resource (application/fhir+json).
  // PHI: requires authentication (Keycloak Bearer token or session cookie via
  // requireApiAuth) AND dispute-level read authorization (server/authz.ts).
  // This route was previously unauthenticated — remediated in the PHI audit.
  app.get("/api/fhir/Claim/:id", requireApiAuth(), async (req: Request, res: Response) => {
    try {
      const user = (req as any).user as { id: string; role: "user" | "admin" };
      try {
        await assertDisputeAccess(user.id, user.role, req.params.id, "read");
      } catch {
        res.status(403).json({ resourceType: "OperationOutcome", issue: [{ severity: "error", code: "forbidden", diagnostics: "You do not have read access to this claim" }] });
        return;
      }
      const { getDb } = await import("../db");
      const { disputes: disputesTable } = await import("../../drizzle/schema");
      const { eq } = await import("drizzle-orm");
      const db = await getDb();
      if (!db) {
        res.status(503).json({ resourceType: "OperationOutcome", issue: [{ severity: "error", code: "exception", diagnostics: "Database unavailable" }] });
        return;
      }
      const rows = await db.select().from(disputesTable).where(eq(disputesTable.id, req.params.id)).limit(1);
      if (!rows.length) {
        res.status(404).json({ resourceType: "OperationOutcome", issue: [{ severity: "error", code: "not-found", diagnostics: `Claim/${req.params.id} not found` }] });
        return;
      }
      // PHI read audit (fire-and-forget — never blocks the response)
      {
        const { createAuditEntry } = await import("../db");
        const ip = (req.headers["x-forwarded-for"] as string | undefined)?.split(",")[0]?.trim() ?? req.ip ?? null;
        createAuditEntry({
          userId: user.id,
          action: "phi.read",
          entityType: "fhir.Claim",
          entityId: req.params.id,
          oldValue: null,
          newValue: null,
          ipAddress: ip,
          userAgent: (req.headers["user-agent"] as string | undefined) ?? null,
        }).catch(err => console.warn("[audit] phi.read write failed:", err instanceof Error ? err.message : err));
      }
      const d = rows[0];
      const claim = {
        resourceType: "Claim",
        id: d.id,
        meta: { versionId: "1", lastUpdated: d.updatedAt?.toISOString() },
        status: d.status === "closed" ? "cancelled" : "active",
        type: { coding: [{ system: "http://terminology.hl7.org/CodeSystem/claim-type", code: "professional", display: "Professional" }] },
        use: "claim",
        patient: { reference: `Patient/${d.initiatingPartyId}`, display: d.initiatingPartyName ?? undefined },
        created: d.createdAt?.toISOString(),
        insurer: { display: d.respondingPartyName ?? undefined },
        provider: { display: d.initiatingPartyName ?? undefined },
        priority: { coding: [{ code: "normal" }] },
        total: d.billedAmount ? { value: parseFloat(d.billedAmount), currency: "USD" } : undefined,
        identifier: [{ system: "https://healthpoint.idr/reference", value: d.referenceNumber }],
        extension: ([
          { url: "https://healthpoint.idr/fhir/StructureDefinition/idr-step", valueString: d.currentStep },
          d.determinationWinner ? { url: "https://healthpoint.idr/fhir/StructureDefinition/determination-winner", valueString: d.determinationWinner } : null,
          d.serviceType ? { url: "https://healthpoint.idr/fhir/StructureDefinition/service-type", valueString: d.serviceType } : null,
        ]).filter(Boolean),
      };
      res.setHeader("Content-Type", "application/fhir+json");
      res.setHeader("Cache-Control", "no-store"); // PHI responses must not be cached
      res.status(200).json(claim);
    } catch (err) {
      console.error("[fhir] Claim read failed:", err);
      res.status(500).json({ resourceType: "OperationOutcome", issue: [{ severity: "error", code: "exception", diagnostics: "Failed to read the Claim resource" }] });
    }
  });

  // ── CDS Hooks discovery — GET /cds-services ───────────────────────────────
  // CDS Hooks spec discovery document listing registered ACTIVE hooks:
  //   { services: [{ hook, id, title, description }] }
  // Auth: when CDS_JWT_REQUIRED=true, requires a Bearer JWT signed with the
  // HS256 shared secret CDS_JWT_SECRET (per the CDS Hooks mutual-auth
  // deployment pattern). Otherwise the endpoint is OPEN (documented) — hook
  // metadata is non-PHI and EHRs commonly fetch discovery pre-authorization.
  const { registerCdsDiscovery } = await import("./cds-discovery");
  registerCdsDiscovery(app);

  // ── Keycloak OIDC routes ──────────────────────────────────────────────────────
  registerKeycloakRoutes(app);

  // NOTE: the Dapr pub/sub ingress (GET /dapr/subscribe + POST /api/events/*)
  // was removed — Dapr infrastructure is retired branch-wide and the internal
  // event flow uses the in-process/Kafka bus in server/events/bus.ts instead.

  // ── Legacy unauthenticated transfer callback retirement ───────────────────
  app.post("/api/mojaloop/callbacks/transfers", (_req: Request, res: Response) => {
    res.status(410).json({
      error: "Deprecated callback route",
      message: "Use /api/settlement/callbacks with the required signed callback headers.",
    });
  });

  // ── Scheduled heartbeat endpoints (auth-guarded in production) ───────────
  app.post("/api/scheduled/deadline-check", scheduledAuth, deadlineCheckHandler);
  app.post("/api/scheduled/idr-deadline-check", scheduledAuth, idrDeadlineCheckHandler);
  app.post("/api/scheduled/weekly-digest", scheduledAuth, weeklyDigestHandler);
  app.post("/api/scheduled/settlement-balance-proof", scheduledAuth, settlementBalanceProofHandler);
  app.post("/api/scheduled/ledger-reconciliation", scheduledAuth, ledgerReconciliationHandler);
  app.post("/api/scheduled/webhook-retry", scheduledAuth, webhookRetryWorkerHandler);
  app.post("/api/scheduled/notification-retry", scheduledAuth, notificationRetryWorkerHandler);
  app.post("/api/scheduled/daily-digest", scheduledAuth, dailyDigestHandler);
  app.post("/api/scheduled/regulatory-feed-poll", scheduledAuth, regulatoryFeedPollHandler);
  app.post("/api/scheduled/bulk-fhir-worker", scheduledAuth, bulkFhirWorkerHandler);
  app.post("/api/scheduled/retention-purge", scheduledAuth, retentionWorkerHandler);
  // Wave p27 fix (F-3c): manual trigger for the daily RLS orphan scan.
  app.post("/api/scheduled/rls-orphan-scan", scheduledAuth, async (req, res) => {
    const { rlsOrphanScanHandler } = await import("../db/rls");
    return rlsOrphanScanHandler(req, res);
  });
  app.post("/api/scheduled/deadline-autopilot", scheduledAuth, deadlineAutopilotHandler);
  // Phase 21: nightly offer-strategy-v2 model refresh (nightly cron; default
  // after deadline-autopilot — see OFFER_MODEL_REFRESH_CRON in .env.example).
  app.post("/api/scheduled/offer-model-refresh", scheduledAuth, offerModelRefreshHandler);
  // Phase 22: nightly closed-learning-loop refresh (bandit reward
  // attribution, outcome-model-v2 training, calibration join, ranking stats).
  // Run AFTER offer-model-refresh (LEARNING_LOOP_REFRESH_CRON in .env.example).
  app.post("/api/scheduled/learning-loop-refresh", scheduledAuth, learningLoopRefreshHandler);
  // Wave p30 (R-3): expiry sweep for parked portal-RPA checkpoints — external
  // cron endpoint plus the in-process interval fallback below
  // (RPA_SWEEP_INTERVAL_MS, default 5 min; 0 disables).
  app.post("/api/scheduled/rpa-checkpoint-sweep", scheduledAuth, rpaCheckpointSweepHandler);
  {
    const intervalMs = Number(process.env.RPA_SWEEP_INTERVAL_MS ?? 5 * 60 * 1000);
    if (Number.isFinite(intervalMs) && intervalMs > 0) startRpaCheckpointSweepWorker(intervalMs);
  }

  // PHI retention purge (fhir_resource_cache, smart_form_extractions) on an
  // env-configurable cadence (RETENTION_SWEEP_INTERVAL_MS, default daily; 0
  // disables the in-process interval — e.g. when an external cron drives
  // POST /api/scheduled/retention-purge above).
  {
    const intervalMs = Number(process.env.RETENTION_SWEEP_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
    if (Number.isFinite(intervalMs) && intervalMs > 0) startRetentionWorker(intervalMs);
  }

  // Wave p27 fix (F-3c): daily org-orphan scan feeding the §6.3 audit-soak
  // exit criteria (evidence rows in audit_log, action 'rls_orphan_scan').
  // Runs whenever RLS is engaged (audit or enforce); off mode stays
  // byte-identical (no scan, no writes).
  if ((process.env.RLS_ENABLED ?? "off") !== "off") {
    const intervalMs = Number(process.env.RLS_ORPHAN_SCAN_INTERVAL_MS ?? 24 * 60 * 60 * 1000);
    if (Number.isFinite(intervalMs) && intervalMs > 0) {
      const { startRlsOrphanScanWorker } = await import("../db/rls");
      startRlsOrphanScanWorker(intervalMs);
    }
  }

  // Durable settlement and payment-evidence events are reconciled after their
  // transaction commits. The worker is single-flight in each process; database
  // event claims prevent duplicate in-process dispatch across instances.
  startOutboxWorker();

  // Postgres ↔ TigerBeetle ledger reconciliation on an env-configurable
  // cadence (LEDGER_RECONCILIATION_INTERVAL_MINUTES, default hourly; 0
  // disables the in-process scheduler — e.g. when an external cron drives
  // POST /api/scheduled/ledger-reconciliation above).
  startLedgerReconciliationScheduler();

  // ── Ollama pull-stream SSE endpoint ────────────────────────────────────────
  // Streams NDJSON progress from Ollama's /api/pull endpoint as SSE events.
  // Requires an authenticated ADMIN (Bearer token or session cookie), enforced
  // by requireApiAdmin() — the admin requirement was previously comment-only.
  app.get("/api/ollama/pull-stream", requireApiAdmin(), async (req: Request, res: Response) => {
    const model = req.query.model as string;
    if (!model || model.trim().length === 0) {
      res.status(400).json({ error: "model query param required" });
      return;
    }
    const ollamaBase = (process.env.OLLAMA_BASE_URL || "http://localhost:11434").replace(/\/$/, "");

    res.setHeader("Content-Type", "text/event-stream");
    res.setHeader("Cache-Control", "no-cache");
    res.setHeader("Connection", "keep-alive");
    res.setHeader("X-Accel-Buffering", "no");
    res.flushHeaders();

    const sendEvent = (data: object) => {
      res.write(`data: ${JSON.stringify(data)}\n\n`);
    };

    const abortController = new AbortController();
    req.on("close", () => abortController.abort());

    try {
      const pullRes = await fetch(`${ollamaBase}/api/pull`, {
        method: "POST",
        headers: { "content-type": "application/json" },
        body: JSON.stringify({ name: model.trim(), stream: true }),
        signal: abortController.signal,
      });

      if (!pullRes.ok || !pullRes.body) {
        sendEvent({ type: "error", message: `Ollama returned ${pullRes.status}` });
        res.end();
        return;
      }

      const reader = pullRes.body.getReader();
      const decoder = new TextDecoder();
      let buffer = "";

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        buffer += decoder.decode(value, { stream: true });
        const lines = buffer.split("\n");
        for (const line of lines) {
          const trimmed = line.trim();
          if (!trimmed) continue;
          try {
            const parsed = JSON.parse(trimmed) as {
              status?: string;
              completed?: number;
              total?: number;
              error?: string;
            };
            if (parsed.error) {
              sendEvent({ type: "error", message: parsed.error });
            } else {
              sendEvent({
                type: "progress",
                status: parsed.status ?? "",
                completed: parsed.completed ?? 0,
                total: parsed.total ?? 0,
                pct: parsed.total && parsed.total > 0
                  ? Math.round((parsed.completed ?? 0) / parsed.total * 100)
                  : null,
              });
            }
          } catch {
            // non-JSON line — skip
          }
        }
      }

      sendEvent({ type: "done" });
    } catch (err: unknown) {
      if ((err as Error)?.name !== "AbortError") {
        sendEvent({ type: "error", message: String(err) });
      }
    } finally {
      res.end();
    }
  });

  // ── tRPC API ──────────────────────────────────────────────────────────────
  // Phase 24 guards run BEFORE the tRPC handler (see server/_core/trpc-guards.ts):
  //   - trpcBatchSizeGuard (F3): reject batches > 10 calls (the rate limiter
  //     counts a batch as one request; the cap closes the amplification gap).
  //   - ollamaActiveBackendGuard (F0, INTERIM): require an admin session for
  //     ollama.activeBackend until the procedure itself is restricted in
  //     routers.ts (staged separately; it currently leaks the LLM apiKey).
  app.use("/api/trpc", trpcBatchSizeGuard, ollamaActiveBackendGuard);
  app.use(
    "/api/trpc",
    createExpressMiddleware({
      router: rootRouter,
      createContext,
      // Phase 24 (F3, defense in depth): enforce the same batch cap at the
      // framework layer — trpcBatchSizeGuard above parses req.path itself,
      // and any guard/adapter parsing divergence would otherwise reopen the
      // amplification gap. tRPC rejects oversized batches with 400, the same
      // status the guard returns, so client-visible semantics are unchanged.
      maxBatchSize: TRPC_MAX_BATCH_SIZE,
      // phase14-perfa: short private caching for slow-changing reference-data
      // reads (fee schedules, IDRE directory, QPA benchmark tables, org
      // branding). All other tRPC responses keep their previous headers
      // (no explicit Cache-Control) — PHI-bearing reads are never cached.
      responseMeta({ paths, type }) {
        if (type !== "query") return {};
        const CACHEABLE = new Set([
          "feeSchedules.list",
          "idreDirectory.list",
          "qpaBenchmarks.list",
          "qpaBenchmarks.stateModifiers",
          "orgs.getBranding",
        ]);
        if (paths?.some(p => CACHEABLE.has(p))) {
          return {
            headers: {
              "Cache-Control": "private, max-age=30, stale-while-revalidate=60",
            },
          };
        }
        return {};
      },
      onError: ({ error, path }) => {
        if (error.code === "INTERNAL_SERVER_ERROR") {
          console.error(`[tRPC] Internal error on ${path}:`, error.message);
        }
      },
    })
  );

  // ── Global error handler ──────────────────────────────────────────────────
  // eslint-disable-next-line @typescript-eslint/no-unused-vars
  app.use((err: Error, _req: Request, res: Response, _next: NextFunction) => {
    console.error("[server] Unhandled error:", err.message);
    res.status(500).json({ error: "Internal server error" });
  });

  // ── Static / Vite ─────────────────────────────────────────────────────────
  if (process.env.NODE_ENV === "development") {
    await setupVite(app, server);
  } else {
    serveStatic(app);
  }

  // ── Background startup tasks (non-blocking) ─────────────────────────────
  bootstrapOpenSearchIndices().catch(err =>
    console.warn("[startup] OpenSearch bootstrap failed (non-fatal):", err)
  );
  bootstrapPermifySchema().catch(err =>
    console.warn("[startup] Permify schema bootstrap failed (non-fatal):", err)
  );
  startKafkaConsumer().catch(err =>
    console.warn("[startup] Kafka consumer failed to start (non-fatal):", err)
  );

  // ── Phase 19: bulk-ingest resume + drop-folder poller (env-gated) ─────────
  if (process.env.BULK_INGEST_ENABLED !== "false") {
    import("../ingest/bulk-ingest").then(({ resumePendingSessions }) =>
      resumePendingSessions().catch(err =>
        console.warn("[startup] bulk-ingest resume failed (non-fatal):", err)
      )
    ).catch(() => undefined);
  }
  if (process.env.DROP_FOLDER_ENABLED === "true") {
    import("../ingest/drop-folder").then(({ startDropFolderPoller }) =>
      startDropFolderPoller()
    ).catch(err =>
      console.warn("[startup] drop-folder poller failed to start (non-fatal):", err)
    );
  }

  // ── Port binding ──────────────────────────────────────────────────────────
  const preferredPort = parseInt(process.env.PORT || "3000");
  const port = await findAvailablePort(preferredPort);
  if (port !== preferredPort) {
    console.log(`Port ${preferredPort} is busy, using port ${port} instead`);
  }

  server.listen(port, () => {
    console.log(`Server running on http://localhost:${port}/`);
  });

  // ── Graceful shutdown ─────────────────────────────────────────────────────
  const shutdown = (signal: string) => {
    console.log(`[server] Received ${signal} — shutting down gracefully`);
    void stopTigerBeetleTunnel();
    server.close(() => {
      console.log("[server] HTTP server closed");
      process.exit(0);
    });
    // Force exit after 10s if connections don't drain
    setTimeout(() => {
      console.error("[server] Forced shutdown after timeout");
      process.exit(1);
    }, 10_000);
  };

  process.on("SIGTERM", () => shutdown("SIGTERM"));
  process.on("SIGINT", () => shutdown("SIGINT"));
  process.on("uncaughtException", (err) => {
    console.error("[server] Uncaught exception:", err);
    shutdown("uncaughtException");
  });
  process.on("unhandledRejection", (reason) => {
    console.error("[server] Unhandled rejection:", reason);
  });
}

startServer().catch(console.error);
