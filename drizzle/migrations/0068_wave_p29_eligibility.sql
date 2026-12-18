-- Wave p29 — Eligibility engine accuracy hardening (gaps E-2 / E-6).
-- Append-only, idempotent; safe to re-run.
--
-- E-2: practice_claims gains openNegotiationEndDate as a DISTINCT stored
-- field. Previously the engine proxied the end of the 30-business-day open
-- negotiation window (45 CFR §149.510(b)(2)) with initialPaymentDate, which
-- conflates the payment-denial anchor with the negotiation deadline and can
-- mis-fire the cooling-off / initiation-window rules. Null stays unknown —
-- never defaulted.
--
-- E-6: practice_claim_scores gains rulesVersion carrying
-- ELIGIBILITY_RULES_VERSION (server/eligibility/engine.ts) so every verdict
-- row is attributable to the exact rule set that produced it. Existing rows
-- keep NULL = "pre-versioning" — no backfill fabrication.
--
-- REVERT:
--   ALTER TABLE practice_claim_scores DROP COLUMN IF EXISTS "rulesVersion";
--   ALTER TABLE practice_claims DROP COLUMN IF EXISTS "openNegotiationEndDate";

ALTER TABLE practice_claims
  ADD COLUMN IF NOT EXISTS "openNegotiationEndDate" varchar(10);
--> statement-breakpoint
ALTER TABLE practice_claim_scores
  ADD COLUMN IF NOT EXISTS "rulesVersion" varchar(32);
