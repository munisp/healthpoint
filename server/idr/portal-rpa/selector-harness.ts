/**
 * selector-harness.ts — wave p30 (CMS RPA robustness, gap R-1): the selector
 * shadow harness. Replays every selector in a PortalMap against RECORDED DOM
 * fixtures under a real headless browser (Playwright chromium), enforcing
 * the driver's exactly-one rule per field and reporting per-selector
 * resolution counts.
 *
 * Why: the shipped portal map's selectors were derived from public CMS
 * documents and had NEVER been evaluated against any DOM (audit finding:
 * selector resilience 4/10 — "selectors never verified"). This harness is
 * the verification gate between "invented selector" and "selector allowed
 * anywhere near a LIVE run".
 *
 * Provenance honesty:
 *  - Default fixtures are the SYNTHETIC test-harness pages
 *    (test-harness/fake-portal.ts syntheticFixtures). An audit against them
 *    is labeled `synthetic-recorded-fixtures`; it proves the map is
 *    self-consistent with the harness DOM, NOT with the real portal.
 *  - `fixtureDir` (env RPA_FIXTURE_DIR for the tRPC procedure) points at a
 *    directory of RECORDED captures from a supervised dry-run shadow period:
 *    `<STEPID>.html` per step plus `MFA.html` / `CAPTCHA.html` challenge
 *    captures. An audit against them is labeled `recorded-fixtures`.
 *  - `livePortalValidated` is ALWAYS false here. Only a supervised dry-run
 *    against the live portal (operator-run, out of this process) can flip
 *    the per-field `unverified` stamps — this harness never does.
 *
 * Fail-closed: playwright unresolvable → RpaError("PLAYWRIGHT_UNAVAILABLE");
 * a missing fixture file → per-field `error` verdicts (never silently ok).
 */
import { createHash } from "node:crypto";
import { importPlaywright, RpaError } from "./driver";
import type { PortalMap, SelectorStrategy } from "./config";
import { syntheticFixtures } from "./test-harness/fake-portal";

export type SelectorVerdictStatus = "ok" | "missing" | "ambiguous" | "error";

export interface SelectorVerdict {
  /** Field key, or `checkpoint:mfa[i]` / `checkpoint:captcha[i]` / `confirmation[i]`. */
  portalFieldKey: string;
  strategy: "css" | "xpath" | "labelText";
  selector: string;
  count: number;
  status: SelectorVerdictStatus;
  detail?: string;
}

export interface SelectorAuditReport {
  portalMapVersion: string;
  provenance: "synthetic-recorded-fixtures" | "recorded-fixtures";
  /** Always false — this harness never touches the live portal. */
  livePortalValidated: false;
  auditedAt: string;
  /** sha256 over the fixture set actually audited (replay pinning). */
  fixtureSetHash: string;
  steps: Array<{ stepId: string; fields: SelectorVerdict[] }>;
  checkpoints: {
    /** Each indicator must resolve ≥1 element on its challenge fixture.
     * Indicators are ALTERNATES (the driver ORs them): per-kind detection
     * only requires at least one to resolve — see mfaDetected/captchaDetected. */
    mfa: SelectorVerdict[];
    captcha: SelectorVerdict[];
    /** At least one MFA indicator resolved on the challenge fixture. */
    mfaDetected: boolean;
    /** At least one CAPTCHA indicator resolved on the challenge fixture. */
    captchaDetected: boolean;
    /** Each indicator must resolve 0 elements on every clean step fixture. */
    mfaAbsentOnCleanPages: boolean;
    captchaAbsentOnCleanPages: boolean;
  };
  confirmation: {
    selectors: SelectorVerdict[];
    referencePatternMatched: boolean;
    capturedSample: string | null;
  };
  summary: { total: number; ok: number; missing: number; ambiguous: number; errors: number };
}

/** Load fixtures from a directory of recorded captures. Fail-closed: returns
 * only the files that exist; missing ones surface as error verdicts. */
function loadRecordedFixtures(dir: string): Record<string, string> {
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const fs = require("node:fs") as typeof import("node:fs");
  // eslint-disable-next-line @typescript-eslint/no-var-requires
  const path = require("node:path") as typeof import("node:path");
  const out: Record<string, string> = {};
  let entries: string[] = [];
  try {
    entries = fs.readdirSync(dir).filter((f) => f.toLowerCase().endsWith(".html"));
  } catch (err) {
    throw new RpaError(
      "FIXTURES",
      `RPA fixture directory unreadable: ${dir} (${err instanceof Error ? err.message : String(err)})`
    );
  }
  for (const f of entries) {
    out[f.replace(/\.html$/i, "").toUpperCase()] = fs.readFileSync(path.join(dir, f), "utf8");
  }
  return out;
}

function strategyOf(s: SelectorStrategy): { kind: SelectorVerdict["strategy"]; selector: string } {
  // Mirror the driver's resolution priority: css → xpath → labelText.
  if (s.css) return { kind: "css", selector: s.css };
  if (s.xpath) return { kind: "xpath", selector: s.xpath };
  return { kind: "labelText", selector: s.labelText ?? "" };
}

function verdict(key: string, s: SelectorStrategy, count: number): SelectorVerdict {
  const { kind, selector } = strategyOf(s);
  return {
    portalFieldKey: key,
    strategy: kind,
    selector,
    count,
    status: count === 1 ? "ok" : count === 0 ? "missing" : "ambiguous",
  };
}

/** Checkpoint-indicator verdict: PRESENCE semantics (challenge fixture).
 * Indicators are alternates — an individual miss is reported honestly but is
 * not a failure when a sibling indicator of the same kind resolves. */
function presenceVerdict(key: string, s: SelectorStrategy, count: number): SelectorVerdict {
  const v = verdict(key, s, count);
  v.status = count >= 1 ? "ok" : "missing";
  if (count === 0) v.detail = "alternate indicator unresolved (only fatal if no sibling indicator resolves)";
  if (count > 1) v.detail = "resolves multiple elements on the challenge fixture (acceptable for an indicator)";
  return v;
}

export async function runSelectorAudit(
  map: PortalMap,
  opts: { fixtureDir?: string } = {}
): Promise<SelectorAuditReport> {
  const fixtures = opts.fixtureDir ? loadRecordedFixtures(opts.fixtureDir) : syntheticFixtures();
  const provenance: SelectorAuditReport["provenance"] = opts.fixtureDir
    ? "recorded-fixtures"
    : "synthetic-recorded-fixtures";
  const fixtureSetHash = createHash("sha256")
    .update(JSON.stringify(Object.keys(fixtures).sort().map((k) => [k, createHash("sha256").update(fixtures[k]).digest("hex")])))
    .digest("hex");

  const pw = await importPlaywright(); // fail-closed when the browser engine is absent
  const browser = await pw.chromium.launch({ headless: true });
  try {
    const page = await (await browser.newContext()).newPage();

    const countOf = async (s: SelectorStrategy): Promise<number> => {
      if (s.css) return page.locator(s.css).count();
      if (s.xpath) return page.locator(`xpath=${s.xpath}`).count();
      if (s.labelText) return page.getByLabel(s.labelText).count();
      return 0;
    };

    const steps: SelectorAuditReport["steps"] = [];
    for (const step of map.steps) {
      const html = fixtures[step.stepId];
      const fields: SelectorVerdict[] = [];
      if (!html) {
        for (const f of step.fields) {
          const { kind, selector } = strategyOf(f.selectorStrategy);
          fields.push({
            portalFieldKey: f.portalFieldKey,
            strategy: kind,
            selector,
            count: 0,
            status: "error",
            detail: `no fixture recorded for step ${step.stepId}`,
          });
        }
      } else {
        await page.setContent(html);
        for (const f of step.fields) {
          try {
            fields.push(verdict(f.portalFieldKey, f.selectorStrategy, await countOf(f.selectorStrategy)));
          } catch (err) {
            const { kind, selector } = strategyOf(f.selectorStrategy);
            fields.push({
              portalFieldKey: f.portalFieldKey,
              strategy: kind,
              selector,
              count: 0,
              status: "error",
              detail: err instanceof Error ? err.message : String(err),
            });
          }
        }
      }
      steps.push({ stepId: step.stepId, fields });
    }

    // Challenge fixtures: MFA/CAPTCHA indicators must be PRESENT on the
    // challenge capture and ABSENT on every clean step fixture.
    const challengeCounts = async (
      fixtureKey: string,
      selectors: SelectorStrategy[],
      prefix: string
    ): Promise<SelectorVerdict[]> => {
      const html = fixtures[fixtureKey];
      if (!html) {
        return selectors.map((s, i) => {
          const { kind, selector } = strategyOf(s);
          return {
            portalFieldKey: `${prefix}[${i}]`,
            strategy: kind,
            selector,
            count: 0,
            status: "error" as const,
            detail: `no ${fixtureKey} challenge fixture recorded`,
          };
        });
      }
      await page.setContent(html);
      const out: SelectorVerdict[] = [];
      for (let i = 0; i < selectors.length; i++) {
        out.push(presenceVerdict(`${prefix}[${i}]`, selectors[i], await countOf(selectors[i])));
      }
      return out;
    };
    const mfa = await challengeCounts("MFA", map.checkpoints.mfa, "checkpoint:mfa");
    const captcha = await challengeCounts("CAPTCHA", map.checkpoints.captcha, "checkpoint:captcha");

    const absentOn = async (selectors: SelectorStrategy[]): Promise<boolean> => {
      for (const step of map.steps) {
        const html = fixtures[step.stepId];
        if (!html) continue; // missing fixture already reported per-field
        await page.setContent(html);
        for (const s of selectors) {
          if ((await countOf(s)) > 0) return false;
        }
      }
      return true;
    };
    const mfaAbsentOnCleanPages = await absentOn(map.checkpoints.mfa);
    const captchaAbsentOnCleanPages = await absentOn(map.checkpoints.captcha);


    // Confirmation: at least one reference selector must resolve and its
    // text must match referencePattern (this is what captureConfirmation
    // depends on for the fail-closed SUBMITTED_UNCONFIRMED distinction).
    const confirmationSelectors: SelectorVerdict[] = [];
    let capturedSample: string | null = null;
    const confHtml = fixtures["CONFIRMATION"];
    const pattern = new RegExp(map.confirmation.referencePattern);
    if (!confHtml) {
      map.confirmation.referenceSelectors.forEach((s, i) => {
        const { kind, selector } = strategyOf(s);
        confirmationSelectors.push({
          portalFieldKey: `confirmation[${i}]`,
          strategy: kind,
          selector,
          count: 0,
          status: "error",
          detail: "no CONFIRMATION fixture recorded",
        });
      });
    } else {
      await page.setContent(confHtml);
      for (let i = 0; i < map.confirmation.referenceSelectors.length; i++) {
        const s = map.confirmation.referenceSelectors[i];
        confirmationSelectors.push(verdict(`confirmation[${i}]`, s, await countOf(s)));
        if (capturedSample === null) {
          let text: string | null = null;
          if (s.css && (await page.locator(s.css).count()) > 0) {
            text = await page.locator(s.css).first().textContent().catch(() => null);
          } else if (s.labelText) {
            text = await page.getByLabel(s.labelText).first().textContent().catch(() => null);
          }
          const m = text?.match(pattern);
          if (m) capturedSample = m[0];
        }
      }
    }

    const all = [...steps.flatMap((s) => s.fields), ...mfa, ...captcha, ...confirmationSelectors];
    const summary = {
      total: all.length,
      ok: all.filter((v) => v.status === "ok").length,
      missing: all.filter((v) => v.status === "missing").length,
      ambiguous: all.filter((v) => v.status === "ambiguous").length,
      errors: all.filter((v) => v.status === "error").length,
    };

    return {
      portalMapVersion: map.version,
      provenance,
      livePortalValidated: false,
      auditedAt: new Date().toISOString(),
      fixtureSetHash,
      steps,
      checkpoints: {
        mfa,
        captcha,
        mfaDetected: mfa.some((v) => v.count >= 1),
        captchaDetected: captcha.some((v) => v.count >= 1),
        mfaAbsentOnCleanPages,
        captchaAbsentOnCleanPages,
      },
      confirmation: {
        selectors: confirmationSelectors,
        referencePatternMatched: capturedSample !== null,
        capturedSample,
      },
      summary,
    };
  } finally {
    await browser.close().catch(() => undefined);
  }
}
