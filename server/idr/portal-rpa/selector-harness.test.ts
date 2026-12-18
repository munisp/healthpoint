/**
 * selector-harness.test.ts — wave p30 (R-1): the selector shadow harness,
 * EXECUTED under real headless chromium against the SYNTHETIC recorded
 * fixtures (test-harness). Asserts the harness reports every default-map
 * field selector as exactly-one, detects challenge indicators on challenge
 * fixtures and their absence on clean pages, and captures the confirmation
 * reference pattern. Proves map↔fixture consistency ONLY — the report's
 * livePortalValidated stays false; live validation remains a supervised
 * dry-run activity. Skipped (STATIC-ONLY) when no chromium binary exists.
 */
import { describe, it, expect } from "vitest";
import { mkdtempSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defaultPortalMap } from "./config";
import { runSelectorAudit } from "./selector-harness";
import { FAKE_CONFIRMATION_REFERENCE, syntheticFixtures } from "./test-harness/fake-portal";

async function chromiumAvailable(): Promise<boolean> {
  try {
    const pw = (await import("playwright" as any)) as any;
    const b = await pw.chromium.launch({ headless: true });
    await b.close();
    return true;
  } catch {
    return false;
  }
}

const hasBrowser = await chromiumAvailable();

describe.skipIf(!hasBrowser)("selector shadow harness (REAL chromium, synthetic fixtures)", () => {
  it("every default-map field selector resolves EXACTLY ONE element on its fixture", async () => {
    const report = await runSelectorAudit(defaultPortalMap);
    expect(report.portalMapVersion).toBe(defaultPortalMap.version);
    expect(report.provenance).toBe("synthetic-recorded-fixtures");
    expect(report.livePortalValidated).toBe(false);
    expect(report.fixtureSetHash).toMatch(/^[a-f0-9]{64}$/);

    // One fixture per map step; every FIELD selector ok (exactly-one rule).
    // Checkpoint/confirmation alternates are asserted via aggregates below.
    expect(report.steps.length).toBe(defaultPortalMap.steps.length);
    for (const step of report.steps) {
      expect(step.fields.length).toBe(defaultPortalMap.steps.find((s) => s.stepId === step.stepId)!.fields.length);
      for (const v of step.fields) {
        expect({ key: v.portalFieldKey, status: v.status }).toEqual({ key: v.portalFieldKey, status: "ok" });
        expect(v.count).toBe(1);
      }
    }
    // Ambiguity (the never-safe condition) and harness errors: zero anywhere.
    expect(report.summary.ambiguous).toBe(0);
    expect(report.summary.errors).toBe(0);
  }, 60_000);

  it("MFA/CAPTCHA kinds are DETECTED on challenge fixtures and absent on every clean page", async () => {
    const report = await runSelectorAudit(defaultPortalMap);
    // Indicators are alternates (driver ORs them): per-kind detection requires ≥1.
    expect(report.checkpoints.mfaDetected).toBe(true);
    expect(report.checkpoints.captchaDetected).toBe(true);
    // Every individual indicator verdict is reported honestly (no hiding misses).
    expect(report.checkpoints.mfa.length).toBe(defaultPortalMap.checkpoints.mfa.length);
    expect(report.checkpoints.captcha.length).toBe(defaultPortalMap.checkpoints.captcha.length);
    expect(report.checkpoints.mfaAbsentOnCleanPages).toBe(true);
    expect(report.checkpoints.captchaAbsentOnCleanPages).toBe(true);
  }, 60_000);

  it("confirmation reference pattern matches the fixture confirmation text", async () => {
    const report = await runSelectorAudit(defaultPortalMap);
    expect(report.confirmation.referencePatternMatched).toBe(true);
    expect(report.confirmation.capturedSample).toBe(FAKE_CONFIRMATION_REFERENCE);
    // At least one reference selector resolves; fallbacks may legitimately miss.
    expect(report.confirmation.selectors.some((v) => v.status === "ok")).toBe(true);
  }, 60_000);

  it("recorded-fixture directory mode: missing fixtures degrade to honest error verdicts", async () => {
    const dir = mkdtempSync(join(tmpdir(), "rpa-fixtures-"));
    // Only one step recorded — everything else must report errors, never ok.
    writeFileSync(join(dir, "PARTY_INFO.html"), syntheticFixtures().PARTY_INFO);
    const report = await runSelectorAudit(defaultPortalMap, { fixtureDir: dir });
    expect(report.provenance).toBe("recorded-fixtures");
    expect(report.livePortalValidated).toBe(false);
    const party = report.steps.find((s) => s.stepId === "PARTY_INFO")!;
    expect(party.fields.every((v) => v.status === "ok")).toBe(true);
    const review = report.steps.find((s) => s.stepId === "REVIEW")!;
    expect(review.fields.every((v) => v.status === "error")).toBe(true);
    expect(report.summary.errors).toBeGreaterThan(0);
  }, 60_000);
});
