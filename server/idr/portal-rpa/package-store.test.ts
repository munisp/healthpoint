/**
 * package-store.test.ts — wave p30 (R-2): submission-package persistence,
 * integrity hashing, and tamper fail-closed behavior.
 */
import { describe, it, expect } from "vitest";
import {
  InMemorySubmissionPackageStore,
  computePackageHash,
  PackageIntegrityError,
} from "./package-store";
import { buildSubmissionPackage } from "../submission-automation/package-builder";

const COMPLETE_INPUT = {
  initiatingPartyName: "Acme Emergency Physicians",
  initiatingPartyContactEmail: "idr@acme.example",
  initiatingPartyContactPhone: "555-0100",
  respondingPartyName: "Example Health Plan",
  respondingPartyContactEmail: "idr@plan.example",
  respondingPartyContactPhone: "555-0199",
  initiatingPartyTin: "12-3456789",
  claimNumber: "CLM-000123",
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
};

describe("submission package store (R-2)", () => {
  it("save → get round-trips with a stable sha256 content hash", async () => {
    const store = new InMemorySubmissionPackageStore();
    const pkg = buildSubmissionPackage({ ...COMPLETE_INPUT, strictMode: false });
    expect(pkg.complete).toBe(true);
    const saved = await store.save({
      submissionRef: "sub-pkg-1",
      disputeId: "D-1",
      ownerUserId: "user-1",
      package: pkg,
    });
    expect(saved.packageId).toBeTruthy();
    expect(saved.contentHash).toMatch(/^[a-f0-9]{64}$/);
    expect(saved.contentHash).toBe(computePackageHash(pkg));

    const loaded = await store.get(saved.packageId);
    expect(loaded).toBeDefined();
    expect(loaded!.ownerUserId).toBe("user-1");
    expect(loaded!.submissionRef).toBe("sub-pkg-1");
    expect(loaded!.package.portalFields.initiatingPartyName).toBe("Acme Emergency Physicians");
    expect(loaded!.contentHash).toBe(saved.contentHash);
  });

  it("hash is content-addressed: identical packages hash identically", () => {
    const a = buildSubmissionPackage({ ...COMPLETE_INPUT, strictMode: false, now: new Date("2026-12-03T00:00:00Z") });
    const b = buildSubmissionPackage({ ...COMPLETE_INPUT, strictMode: false, now: new Date("2026-12-03T00:00:00Z") });
    expect(computePackageHash(a)).toBe(computePackageHash(b));
  });

  it("unknown packageId returns undefined (not an error)", async () => {
    const store = new InMemorySubmissionPackageStore();
    expect(await store.get("nope")).toBeUndefined();
  });

  it("tampered payload fails closed with PackageIntegrityError on read", async () => {
    const store = new InMemorySubmissionPackageStore();
    const pkg = buildSubmissionPackage({ ...COMPLETE_INPUT, strictMode: false });
    const saved = await store.save({ submissionRef: "sub-pkg-2", ownerUserId: "user-1", package: pkg });
    // Simulate a DB-level payload edit (hash column unchanged).
    store.corruptForTests(saved.packageId, (p) => {
      p.portalFields.initiatingPartyName = "Mallory Importers LLC";
    });
    await expect(store.get(saved.packageId)).rejects.toThrow(PackageIntegrityError);
    await expect(store.get(saved.packageId)).rejects.toThrow(/integrity/i);
  });

  it("idGen override produces deterministic ids (testability seam)", async () => {
    const store = new InMemorySubmissionPackageStore();
    const pkg = buildSubmissionPackage({ ...COMPLETE_INPUT, strictMode: false });
    const saved = await store.save({ submissionRef: "s", package: pkg, idGen: () => "pkg-fixed-1" });
    expect(saved.packageId).toBe("pkg-fixed-1");
  });
});
