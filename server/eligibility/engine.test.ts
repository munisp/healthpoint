/**
 * Eligibility engine rule matrix — EXECUTED-VERIFIED (pure functions).
 * Verdicts: QUALIFIES only when all required fields present AND all rules
 * pass; BLOCKED on rule failure; NEEDS_REVIEW on missing fields / bifurcated
 * jurisdiction. All rule outcomes carry CFR citations. Verdicts are
 * eligibility determinations — never an assurance of outcome.
 */
import { describe, it, expect, beforeAll } from "vitest";
import { evaluateClaimEligibility, ELIGIBILITY_RULES_VERSION, type EligibilityClaimInput } from "./engine";
import { seedStateRegistry } from "../idr/state-programs/seed";
import { evaluateContextCompleteness, REQUIRED_FIELDS } from "./required-fields";

const NOW = new Date("2026-09-05T12:00:00Z");

function daysAgo(n: number): string {
  return new Date(NOW.getTime() - n * 86400_000).toISOString().slice(0, 10);
}

/** Fully-populated, federally-eligible claim (state NM: no registered state program → FEDERAL). */
function qualifyingClaim(): EligibilityClaimInput {
  return {
    claimId: "PCN-Q1",
    planType: "SELF_FUNDED",
    serviceCategory: "EMERGENCY",
    serviceState: "NM",
    serviceDate: daysAgo(15),
    cptCodes: ["99285"],
    billedCents: 420000,
    payerId: "60054",
    renderingNpi: "1234567893",
    networkStatus: "out_of_network",
    noticeConsentStatus: "none",
    initialPaymentDate: daysAgo(10), // anchors the start of the ON period
    openNegotiationEndDate: daysAgo(4), // distinct ON-period end (E-2); +4BD deadline = 2026-09-07 > NOW → within window
  };
}

beforeAll(() => {
  seedStateRegistry(); // registers TX (full), CA/FL/GA (partial), federal-path states
});

describe("eligibility engine rule matrix", () => {
  it("QUALIFIES: all fields present, federal jurisdiction, all rules pass", () => {
    const r = evaluateClaimEligibility(qualifyingClaim(), { now: NOW });
    expect(r.verdict).toBe("QUALIFIES");
    expect(r.jurisdiction).toBe("FEDERAL");
    expect(r.missingFields).toEqual([]);
    expect(r.completenessPct).toBe(100);
    // Citations on every fired rule.
    for (const f of r.rulesFired) expect(f.citation).toMatch(/45 CFR|CMS-9897-F/);
    expect(r.rulesFired.some(f => f.rule === "jurisdiction" && f.citation.includes("149.140"))).toBe(true);
    expect(r.rulesFired.some(f => f.rule === "idr_initiation_window" && f.citation.includes("149.510(b)(2)(i)"))).toBe(true);
  });

  it("NEEDS_REVIEW: missing eligibility-critical fields (E6) — never QUALIFIES", () => {
    const c = qualifyingClaim();
    c.planType = null;
    c.networkStatus = null;
    c.initialPaymentDate = null;
    c.openNegotiationEndDate = null;
    const r = evaluateClaimEligibility(c, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(r.missingFields).toContain("planType");
    expect(r.missingFields).toContain("networkStatus");
    expect(r.missingFields).toContain("initialPaymentDate");
    expect(r.missingFields).toContain("openNegotiationEndDate");
    expect(r.completenessPct).toBeLessThan(100);
  });

  it("BLOCKED: in-network provider — NSA OON protections inapplicable", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), networkStatus: "in_network" }, { now: NOW });
    expect(r.verdict).toBe("BLOCKED");
    expect(r.rulesFired.find(f => f.rule === "network_status")?.effect).toBe("block");
    expect(r.blockReasons[0]).toMatch(/IN-NETWORK/i);
  });

  it("BLOCKED: late IDR initiation (§149.510(b)(2)(i))", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), initialPaymentDate: daysAgo(430), openNegotiationEndDate: daysAgo(400) },
      { now: NOW },
    );
    expect(r.verdict).toBe("BLOCKED");
    expect(r.rulesFired.find(f => f.rule === "idr_initiation_window")?.effect).toBe("block");
    expect(r.blockReasons.join(" ")).toMatch(/lapsed/i);
  });

  it("E-2: window is driven by the DISTINCT openNegotiationEndDate, not proxied by initialPaymentDate", () => {
    // Same initial payment date as the qualifying fixture; an ON end long in
    // the past must flip the window to late even though initialPaymentDate
    // is unchanged — proof the two anchors are no longer conflated.
    const late = evaluateClaimEligibility(
      { ...qualifyingClaim(), openNegotiationEndDate: daysAgo(400) },
      { now: NOW },
    );
    expect(late.rulesFired.find(f => f.rule === "idr_initiation_window")?.effect).toBe("block");
    const onTime = evaluateClaimEligibility(qualifyingClaim(), { now: NOW });
    expect(onTime.rulesFired.find(f => f.rule === "idr_initiation_window")?.effect).toBe("pass");
  });

  it("BLOCKED: cooling-off in effect (§149.510(c)(4)(vii)(B))", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), priorPaymentDeterminationDate: daysAgo(30) },
      { now: NOW },
    );
    expect(r.verdict).toBe("BLOCKED");
    expect(r.rulesFired.find(f => f.rule === "cooling_off")?.effect).toBe("block");
  });

  it("BLOCKED: valid notice-and-consent waiver (non-emergency, waivable)", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), serviceCategory: "NON_EMERGENCY", noticeConsentStatus: "signed" },
      { now: NOW },
    );
    expect(r.verdict).toBe("BLOCKED");
    expect(r.rulesFired.find(f => f.rule === "notice_consent")?.effect).toBe("block");
  });

  it("QUALIFIES despite signed notice when category is non-waivable (emergency)", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), noticeConsentStatus: "signed" },
      { now: NOW },
    );
    // Emergency services: waiver ineffective → protections stand.
    expect(r.verdict).toBe("QUALIFIES");
    expect(r.rulesFired.find(f => f.rule === "notice_consent")?.effect).toBe("pass");
  });

  it("BLOCKED: full-scope specified state law (TX SB 1264, fully-insured) → state process", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), planType: "FULLY_INSURED", serviceState: "TX" },
      { now: NOW },
    );
    expect(r.verdict).toBe("BLOCKED");
    expect(r.jurisdiction).toBe("STATE");
    expect(r.rulesFired.find(f => f.rule === "jurisdiction")?.effect).toBe("block");
  });

  it("NEEDS_REVIEW: bifurcated (partial) state program (FL, fully-insured)", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), planType: "FULLY_INSURED", serviceState: "FL" },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(r.jurisdiction).toBe("BIFURCATED_SPLIT");
  });

  it("NEEDS_REVIEW: prohibited basis in rationale (§149.510(c)(4)(ii))", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), determinationRationale: "Determination based on usual and customary charges" },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(r.rulesFired.find(f => f.rule === "prohibited_basis")?.effect).toBe("review");
  });

  it("FEHB resolves FEDERAL (5 U.S.C. § 8902(p))", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), planType: "FEHB", serviceState: "TX" }, { now: NOW });
    expect(r.jurisdiction).toBe("FEDERAL");
  });
});

describe("required-fields dictionary (standalone)", () => {
  it("declares required fields with citations and sources for all contexts", () => {
    for (const ctx of ["claim_ingestion", "open_negotiation_initiation", "idr_initiation", "batching", "delegation_attestation"] as const) {
      const specs = REQUIRED_FIELDS[ctx];
      expect(specs.length).toBeGreaterThan(0);
      for (const s of specs) {
        expect(s.citation).toMatch(/45 CFR|CMS-9897-F/);
        expect(s.sources.length).toBeGreaterThan(0);
      }
    }
  });

  it("evaluateContextCompleteness is fail-closed (missing = NEEDS_REVIEW driver)", () => {
    const r = evaluateContextCompleteness("claim_ingestion", { claimId: "X" });
    expect(r.missingFields.length).toBeGreaterThan(0);
    expect(r.completenessPct).toBeLessThan(100);
    const full = evaluateContextCompleteness("claim_ingestion", {
      claimId: "X", serviceDate: "2026-08-14", cptCodes: ["99285"], billedCents: 100,
      serviceState: "TX", payerId: "P", renderingNpi: "1234567893",
      networkStatus: "out_of_network", planType: "SELF_FUNDED",
    });
    expect(full.missingFields).toEqual([]);
    expect(full.completenessPct).toBe(100);
  });
});
describe("data-quality validation layer (Phase 29, E-1/E-3/E-4)", () => {
  const dq = (r: ReturnType<typeof evaluateClaimEligibility>) =>
    r.rulesFired.find(f => f.rule === "data_quality");

  it("NEEDS_REVIEW: calendar-impossible serviceDate (2026-02-30) is rejected, never normalized", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), serviceDate: "2026-02-30" }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.effect).toBe("review");
    expect(dq(r)?.detail).toContain("serviceDate");
    expect(dq(r)?.detail).toMatch(/calendar-valid|impossible/i);
  });

  it("NEEDS_REVIEW: NPI failing the Luhn-80840 check digit", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), renderingNpi: "1234567890" }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toContain("renderingNpi");
    expect(dq(r)?.detail).toMatch(/Luhn-80840/);
  });

  it("NEEDS_REVIEW: non-CPT/HCPCS service code", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), cptCodes: ["99X85"] }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toContain("cptCodes");
  });

  it("NEEDS_REVIEW: future serviceDate (cannot have been furnished yet)", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), serviceDate: "2027-01-15" }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toMatch(/future/i);
  });

  it("NEEDS_REVIEW: serviceDate preceding the NSA effective date (2022-01-01)", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), serviceDate: "2021-12-31" }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toMatch(/2022-01-01/);
  });

  it("NEEDS_REVIEW: non-positive billed charge", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), billedCents: 0 }, { now: NOW });
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toContain("billedCents");
  });

  it("NEEDS_REVIEW: impossible ordering — ON end before the initial payment date", () => {
    // Date pair chosen so the (mis-ordered) ON end is still inside the
    // 4-BD initiation window: ON end 2026-08-31 → deadline 2026-09-04, and
    // NOW (2026-09-05, Saturday) adds no business days → window on-time,
    // isolating the data-quality verdict from the late-initiation block.
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), initialPaymentDate: daysAgo(3), openNegotiationEndDate: daysAgo(5) },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toMatch(/impossible ordering/i);
  });

  it("NEEDS_REVIEW: out-of-enum values are rejected in-engine (E-4 defense in depth)", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), networkStatus: "out_of_netwrok" as never },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(dq(r)?.detail).toContain("networkStatus");
  });

  it("data-quality problems NEVER block on format alone and never silently pass", () => {
    const r = evaluateClaimEligibility({ ...qualifyingClaim(), serviceDate: "2026-02-30" }, { now: NOW });
    expect(r.verdict).not.toBe("BLOCKED"); // a typo is not substantive ineligibility
    expect(r.verdict).not.toBe("QUALIFIES"); // and it is never waved through
  });
});

describe("rules versioning + expanded prohibited basis (Phase 29, E-5/E-6)", () => {
  it("every verdict carries the engine rules version", () => {
    const r = evaluateClaimEligibility(qualifyingClaim(), { now: NOW });
    expect(r.rulesVersion).toBe(ELIGIBILITY_RULES_VERSION);
    expect(r.rulesVersion).toMatch(/^\d{4}-\d{2}-\d{2}\.p29$/);
  });

  it("NEEDS_REVIEW: chargemaster basis is caught by the expanded prohibited-basis screen", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), determinationRationale: "QPA derived from the provider's chargemaster rates" },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(r.rulesFired.find(f => f.rule === "prohibited_basis")?.effect).toBe("review");
  });

  it("NEEDS_REVIEW: public-payer basis beyond Medicare/Medicaid (TRICARE) is caught", () => {
    const r = evaluateClaimEligibility(
      { ...qualifyingClaim(), determinationRationale: "Amount set by reference to the TRICARE allowable" },
      { now: NOW },
    );
    expect(r.verdict).toBe("NEEDS_REVIEW");
    expect(r.rulesFired.find(f => f.rule === "prohibited_basis")?.effect).toBe("review");
  });
});
