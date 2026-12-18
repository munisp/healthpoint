-- Wave p30 — CMS portal RPA robustness hardening (gap R-2).
-- Append-only, idempotent; safe to re-run.
--
-- R-2: the portal RPA router's startRun accepted client-supplied
-- `portalFields` (arbitrary content typed into the federal IDR portal under
-- a logged-in session). This table persists submission packages built
-- server-side by buildSubmissionPackage (45 CFR 149.510(b) completeness +
-- format validation), so startRun/resumeRun/resolveCheckpoint load a
-- persisted, sha256-verified artifact keyed by packageId and clients never
-- supply portal content at run time.
--
-- content_hash = sha256 hex of canonicalJson(package) (same canonical form
-- as the submission event hash chain in server/idr/submission-automation/
-- store.ts); re-verified on every read — tamper fails closed.
--
-- REVERT:
--   DROP TABLE IF EXISTS idr_submission_packages;

CREATE TABLE IF NOT EXISTS idr_submission_packages (
  package_id     varchar(64)  PRIMARY KEY,
  submission_ref varchar(128) NOT NULL,
  dispute_id     varchar(64),
  owner_user_id  varchar(128),
  content_hash   varchar(64)  NOT NULL,
  package        jsonb        NOT NULL,
  created_at     timestamp    NOT NULL DEFAULT now()
);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idr_submission_packages_submission_ref_idx
  ON idr_submission_packages (submission_ref);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idr_submission_packages_owner_idx
  ON idr_submission_packages (owner_user_id);
--> statement-breakpoint
CREATE INDEX IF NOT EXISTS idr_submission_packages_dispute_idx
  ON idr_submission_packages (dispute_id);
