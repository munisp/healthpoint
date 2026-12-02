/**
 * drizzle/schema-submission-packages.ts
 *
 * Wave p30 (CMS RPA robustness, gap R-2): persistence for portal-ready
 * submission packages produced by buildSubmissionPackage
 * (server/idr/submission-automation/package-builder.ts).
 *
 * Purpose: close the startRun trust-boundary seam. Before this table the
 * portal RPA router accepted client-supplied `portalFields` — arbitrary
 * key/value content typed into a government portal under a logged-in
 * session with zero server-side validation. Now the client registers a
 * package (server-side buildSubmissionPackage validation: 45 CFR
 * 149.510(b) completeness, NPI Luhn, TIN/date sanity) and startRun loads
 * the persisted, hash-verified artifact keyed by packageId. Clients never
 * supply portal content at run time.
 *
 * Integrity: contentHash = sha256(canonicalJson(package)) — the same
 * canonical form used by the submission event hash chain. The hash is
 * re-verified on every read; a mismatch throws (fail-closed) rather than
 * running the driver against tampered content.
 *
 * Defined in a separate module (not appended inline to drizzle/schema.ts) to
 * avoid concurrent-edit conflicts on the shared schema file — same convention
 * as drizzle/schema-portal-rpa.ts. Re-exported from drizzle/schema.ts and
 * covered by the drizzle.config.ts `schema-*.ts` glob. Applied by the
 * hand-written migration drizzle/migrations/0069_wave_p30_rpa.sql — keep the
 * column lists in sync with that migration.
 */

import {
  pgTable,
  varchar,
  timestamp,
  jsonb,
  index,
} from "drizzle-orm/pg-core";

// ── Portal submission packages ──────────────────────────────────────────────
// package: full SubmissionPackage JSON (complete/missing/warnings/portalFields/
// checklist/generatedAt). portalFields contains TINs, so owner_user_id scopes
// access and startRun enforces owner-or-admin (fail-closed on unknown owner),
// mirroring the run/checkpoint ownership pattern in schema-portal-rpa.ts.
export const idrSubmissionPackages = pgTable(
  "idr_submission_packages",
  {
    packageId: varchar("package_id", { length: 64 }).primaryKey(),
    /** Client-chosen idempotency anchor echoed into the RPA run record. */
    submissionRef: varchar("submission_ref", { length: 128 }).notNull(),
    disputeId: varchar("dispute_id", { length: 64 }),
    ownerUserId: varchar("owner_user_id", { length: 128 }),
    /** sha256 hex of canonicalJson(package) — verified on every read. */
    contentHash: varchar("content_hash", { length: 64 }).notNull(),
    package: jsonb("package").notNull(),
    createdAt: timestamp("created_at").defaultNow().notNull(),
  },
  (t) => [
    index("idr_submission_packages_submission_ref_idx").on(t.submissionRef),
    index("idr_submission_packages_owner_idx").on(t.ownerUserId),
    index("idr_submission_packages_dispute_idx").on(t.disputeId),
  ]
);
export type IdrSubmissionPackageRow = typeof idrSubmissionPackages.$inferSelect;
export type InsertIdrSubmissionPackageRow = typeof idrSubmissionPackages.$inferInsert;
