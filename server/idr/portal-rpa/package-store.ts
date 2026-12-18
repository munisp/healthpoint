/**
 * server/idr/portal-rpa/package-store.ts — persistence for portal-ready
 * submission packages (wave p30, audit gap R-2).
 *
 * Closes the startRun trust-boundary seam documented in routes.ts: portal
 * field content now comes from a PERSISTED package built and validated
 * server-side (buildSubmissionPackage — 45 CFR 149.510(b) completeness,
 * NPI Luhn, TIN/date sanity), never from client-supplied key/value pairs at
 * run time.
 *
 * Integrity: every package carries contentHash = sha256(canonicalJson(pkg))
 * (same canonical form as the submission event hash chain). Reads re-verify
 * the hash and throw PackageIntegrityError on mismatch — the driver never
 * runs against tampered content.
 *
 * Access: packages carry ownerUserId; the routes layer enforces
 * owner-or-admin (fail-closed on unknown owner), mirroring the run and
 * checkpoint ownership guards.
 *
 * Mirrors the lazy-getDb + setForTests pattern of PostgresRunStore
 * (store.ts) and PostgresSubmissionStore (submission-automation/store.ts).
 */
import { createHash, randomUUID } from "node:crypto";
import { eq } from "drizzle-orm";
import { idrSubmissionPackages } from "../../../drizzle/schema-submission-packages";
import { canonicalJson } from "../submission-automation/store";
import type { SubmissionPackage } from "../submission-automation/package-builder";

export interface StoredSubmissionPackage {
  packageId: string;
  /** Client-chosen idempotency anchor echoed into the RPA run record. */
  submissionRef: string;
  disputeId?: string;
  ownerUserId?: string;
  /** sha256 hex of canonicalJson(package). */
  contentHash: string;
  package: SubmissionPackage;
  createdAt: string;
}

export class PackageIntegrityError extends Error {
  constructor(packageId: string) {
    super(`submission package ${packageId} failed integrity verification (content hash mismatch)`);
    this.name = "PackageIntegrityError";
  }
}

export function computePackageHash(pkg: SubmissionPackage): string {
  return createHash("sha256").update(canonicalJson(pkg)).digest("hex");
}

export interface SubmissionPackageStore {
  save(input: {
    submissionRef: string;
    disputeId?: string;
    ownerUserId?: string;
    package: SubmissionPackage;
    idGen?: () => string;
  }): Promise<StoredSubmissionPackage>;
  /** Returns undefined when unknown; throws PackageIntegrityError on tamper. */
  get(packageId: string): Promise<StoredSubmissionPackage | undefined>;
}

function verifyIntegrity(stored: StoredSubmissionPackage): StoredSubmissionPackage {
  if (computePackageHash(stored.package) !== stored.contentHash) {
    throw new PackageIntegrityError(stored.packageId);
  }
  return stored;
}

// ─── Postgres implementation ────────────────────────────────────────────────

type Db = NonNullable<Awaited<ReturnType<typeof import("../../db").getDb>>>;
async function requireDb(): Promise<Db> {
  const { getDb } = await import("../../db");
  const db = await getDb();
  if (!db) throw new Error("submission package store: database not available");
  return db;
}

function fromRow(row: typeof idrSubmissionPackages.$inferSelect): StoredSubmissionPackage {
  return verifyIntegrity({
    packageId: row.packageId,
    submissionRef: row.submissionRef,
    disputeId: row.disputeId ?? undefined,
    ownerUserId: row.ownerUserId ?? undefined,
    contentHash: row.contentHash,
    package: row.package as SubmissionPackage,
    createdAt: new Date(row.createdAt).toISOString(),
  });
}

export class PostgresSubmissionPackageStore implements SubmissionPackageStore {
  async save(input: {
    submissionRef: string;
    disputeId?: string;
    ownerUserId?: string;
    package: SubmissionPackage;
    idGen?: () => string;
  }): Promise<StoredSubmissionPackage> {
    const db = await requireDb();
    const row: typeof idrSubmissionPackages.$inferInsert = {
      packageId: input.idGen?.() ?? randomUUID(),
      submissionRef: input.submissionRef,
      disputeId: input.disputeId ?? null,
      ownerUserId: input.ownerUserId ?? null,
      contentHash: computePackageHash(input.package),
      package: input.package,
      createdAt: new Date(),
    };
    await db.insert(idrSubmissionPackages).values(row);
    return {
      packageId: row.packageId,
      submissionRef: row.submissionRef,
      disputeId: input.disputeId,
      ownerUserId: input.ownerUserId,
      contentHash: row.contentHash,
      package: input.package,
      createdAt: (row.createdAt as Date).toISOString(),
    };
  }

  async get(packageId: string): Promise<StoredSubmissionPackage | undefined> {
    const db = await requireDb();
    const rows = await db
      .select()
      .from(idrSubmissionPackages)
      .where(eq(idrSubmissionPackages.packageId, packageId))
      .limit(1);
    return rows[0] ? fromRow(rows[0]) : undefined;
  }

  async setForTests(): Promise<void> {
    const db = await requireDb();
    await db.delete(idrSubmissionPackages);
  }
}

// ─── In-memory implementation (tests / dev) ─────────────────────────────────

export class InMemorySubmissionPackageStore implements SubmissionPackageStore {
  private byId = new Map<string, StoredSubmissionPackage>();

  async save(input: {
    submissionRef: string;
    disputeId?: string;
    ownerUserId?: string;
    package: SubmissionPackage;
    idGen?: () => string;
  }): Promise<StoredSubmissionPackage> {
    const stored: StoredSubmissionPackage = {
      packageId: input.idGen?.() ?? randomUUID(),
      submissionRef: input.submissionRef,
      disputeId: input.disputeId,
      ownerUserId: input.ownerUserId,
      contentHash: computePackageHash(input.package),
      package: input.package,
      createdAt: new Date().toISOString(),
    };
    this.byId.set(stored.packageId, stored);
    return { ...stored };
  }

  async get(packageId: string): Promise<StoredSubmissionPackage | undefined> {
    const found = this.byId.get(packageId);
    return found ? verifyIntegrity({ ...found }) : undefined;
  }

  /** Test-only: mutate the persisted payload to exercise the tamper path. */
  corruptForTests(packageId: string, mutate: (pkg: SubmissionPackage) => void): void {
    const found = this.byId.get(packageId);
    if (found) mutate(found.package);
  }
}

// ── Singletons (Postgres default; in-memory stays injectable for tests) ─────
let _packageStore: SubmissionPackageStore | null = null;

export function getSubmissionPackageStore(): SubmissionPackageStore {
  if (!_packageStore) _packageStore = new PostgresSubmissionPackageStore();
  return _packageStore;
}

export function setSubmissionPackageStoreForTests(store: SubmissionPackageStore | null): void {
  _packageStore = store;
}
