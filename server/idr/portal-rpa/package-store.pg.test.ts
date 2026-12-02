/**
 * package-store.pg.test.ts — wave p30 (R-2): Postgres persistence for the
 * submission package store. Requires a live DATABASE_URL with migration
 * 0069 applied; skips when unset (CI-safe).
 *
 * Covers: save → fresh instance → read-back (restart persistence), hash
 * re-verification on read, unknown-id behavior, and owner scoping columns.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { PostgresSubmissionPackageStore, computePackageHash } from "./package-store";
import { buildSubmissionPackage } from "../submission-automation/package-builder";

const HAS_DB = Boolean(process.env.DATABASE_URL);

const COMPLETE_INPUT = {
  initiatingPartyName: "Acme Emergency Physicians",
  initiatingPartyContactEmail: "idr@acme.example",
  initiatingPartyContactPhone: "555-0100",
  respondingPartyName: "Example Health Plan",
  respondingPartyContactEmail: "idr@plan.example",
  respondingPartyContactPhone: "555-0199",
  initiatingPartyTin: "12-3456789",
  claimNumber: "CLM-PG-1",
  serviceCode: "99285",
  dateOfService: "2026-08-01",
  billedCharge: 1850,
  qualifyingPaymentAmount: 490,
  initialPlanPayment: 380,
  openNegotiationInitiationDate: "2026-07-01",
  openNegotiationNoticeProofRef: "storage://proof/on-notice.pdf",
  certificationAttestedAt: "2026-09-05",
  certificationAttestorName: "J. Smith",
  supportingDocuments: ["storage://proof/on-notice.pdf"],
  strictMode: false as const,
};

describe.skipIf(!HAS_DB)("submission package store (live PG)", () => {
  beforeAll(async () => {
    const { getDb } = await import("../../db");
    const db = await getDb();
    expect(db, "DATABASE_URL must point at the migrated scratch DB").toBeTruthy();
    await new PostgresSubmissionPackageStore().setForTests();
  });

  it("save → fresh instance → get round-trips with hash re-verified", async () => {
    const pkg = buildSubmissionPackage(COMPLETE_INPUT);
    const a = new PostgresSubmissionPackageStore();
    const saved = await a.save({
      submissionRef: `pg-${Date.now()}`,
      disputeId: "D-PG-1",
      ownerUserId: "user-pg-1",
      package: pkg,
    });
    expect(saved.contentHash).toBe(computePackageHash(pkg));
    // Fresh instance: nothing is cached in-process — this row comes from PG.
    const b = new PostgresSubmissionPackageStore();
    const loaded = await b.get(saved.packageId);
    expect(loaded).toBeDefined();
    expect(loaded!.contentHash).toBe(saved.contentHash);
    expect(loaded!.ownerUserId).toBe("user-pg-1");
    expect(loaded!.disputeId).toBe("D-PG-1");
    expect(loaded!.package.portalFields.claimNumber).toBe("CLM-PG-1");
  });

  it("unknown packageId returns undefined", async () => {
    expect(await new PostgresSubmissionPackageStore().get("pkg-does-not-exist")).toBeUndefined();
  });
});
