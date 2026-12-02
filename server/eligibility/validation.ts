/**
 * server/eligibility/validation.ts
 *
 * Phase 29 (audit findings E-3/E-4/E-7): data-quality validation layer for
 * the eligibility engine. Field PRESENCE is the required-fields dictionary's
 * job; this module judges whether present values are SEMANTICALLY VALID
 * enough to support a confident verdict.
 *
 * Design rules:
 *  - Every problem found is a NEEDS_REVIEW driver, never silent-pass and
 *    never BLOCKED on format alone (a typo is not substantive ineligibility).
 *  - No inference, no repair: invalid values are reported as-is.
 *  - Composes the verified validators from submission-automation
 *    (NPI Luhn-80840, date sanity) — no rule logic duplicated.
 */

import { isValidNpi } from "../idr/submission-automation/validators";
import { isCalendarValidIsoDate } from "./dates";

/** USPS state/territory codes (50 states + DC + territories CMS recognizes). */
const USPS_CODES = new Set([
  "AL","AK","AZ","AR","CA","CO","CT","DE","DC","FL","GA","HI","ID","IL","IN","IA",
  "KS","KY","LA","ME","MD","MA","MI","MN","MS","MO","MT","NE","NV","NH","NJ",
  "NM","NY","NC","ND","OH","OK","OR","PA","PR","RI","SC","SD","TN","TX","UT",
  "VT","VA","VI","WA","WV","WI","WY","GU","AS","MP",
]);

/** CPT (5 numeric) or HCPCS Level II (alpha + 4 numeric). */
const CPT_HCPCS_RE = /^(\d{5}|[A-VX-Z]\d{4})$/i;

/** NSA applies to items/services furnished on or after 2022-01-01. */
export const NSA_EFFECTIVE_DATE = "2022-01-01";

export interface DataQualityProblem {
  field: string;
  value: string;
  problem: string;
}

export interface EngineFieldValidationInput {
  serviceDate?: string | null;
  initialPaymentDate?: string | null;
  priorPaymentDeterminationDate?: string | null;
  openNegotiationEndDate?: string | null;
  denialDate?: string | null;
  renderingNpi?: string | null;
  billingNpi?: string | null;
  cptCodes?: string[] | null;
  billedCents?: number | null;
  serviceState?: string | null;
  networkStatus?: string | null;
  planType?: string | null;
  noticeConsentStatus?: string | null;
  serviceCategory?: string | null;
}

const KNOWN_NETWORK = new Set(["out_of_network", "in_network"]);
const KNOWN_PLAN = new Set(["FULLY_INSURED", "SELF_FUNDED", "FEHB"]);
const KNOWN_NC = new Set(["none", "signed", "waived_exception"]);
const KNOWN_CATEGORY = new Set(["EMERGENCY", "NON_EMERGENCY", "POST_STABILIZATION", "AIR_AMBULANCE"]);

function checkDate(
  problems: DataQualityProblem[],
  field: string,
  v: string | null | undefined,
  opts: { forbidFuture?: boolean; notBefore?: string; now?: Date } = {},
): void {
  if (v === null || v === undefined || v === "") return; // absence is completeness' job
  if (!isCalendarValidIsoDate(v)) {
    problems.push({ field, value: v, problem: "not a calendar-valid ISO date (YYYY-MM-DD); impossible dates are rejected, never normalized" });
    return;
  }
  if (opts.forbidFuture && opts.now) {
    const today = opts.now.toISOString().slice(0, 10);
    if (v > today) problems.push({ field, value: v, problem: "date is in the future" });
  }
  if (opts.notBefore && v < opts.notBefore) {
    problems.push({ field, value: v, problem: `date precedes ${opts.notBefore}` });
  }
}

/**
 * Validate present field values. Returns an empty array when every present
 * value is semantically valid. Pure and deterministic given `now`.
 */
export function validateEligibilityFields(
  input: EngineFieldValidationInput,
  opts: { now?: Date } = {},
): DataQualityProblem[] {
  const now = opts.now ?? new Date();
  const problems: DataQualityProblem[] = [];

  checkDate(problems, "serviceDate", input.serviceDate, { forbidFuture: true, notBefore: NSA_EFFECTIVE_DATE, now });
  checkDate(problems, "initialPaymentDate", input.initialPaymentDate, { forbidFuture: true, now });
  checkDate(problems, "denialDate", input.denialDate, { forbidFuture: true, now });
  checkDate(problems, "priorPaymentDeterminationDate", input.priorPaymentDeterminationDate, { forbidFuture: true, now });
  checkDate(problems, "openNegotiationEndDate", input.openNegotiationEndDate, { forbidFuture: true, now });

  // Impossible ordering: ONP cannot end before the initial payment/denial that anchors it.
  if (
    isCalendarValidIsoDate(input.openNegotiationEndDate) &&
    isCalendarValidIsoDate(input.initialPaymentDate) &&
    input.openNegotiationEndDate! < input.initialPaymentDate!
  ) {
    problems.push({
      field: "openNegotiationEndDate",
      value: input.openNegotiationEndDate!,
      problem: `open-negotiation end precedes the initial payment/denial date (${input.initialPaymentDate}) — impossible ordering`,
    });
  }

  for (const [field, npi] of [["renderingNpi", input.renderingNpi], ["billingNpi", input.billingNpi]] as const) {
    if (npi === null || npi === undefined || npi === "") continue;
    if (!/^\d{10}$/.test(npi)) {
      problems.push({ field, value: npi, problem: "NPI must be exactly 10 digits" });
    } else if (!isValidNpi(npi)) {
      problems.push({ field, value: npi, problem: "NPI fails the Luhn-80840 check digit (CMS/NPPES standard)" });
    }
  }

  if (input.cptCodes) {
    for (const code of input.cptCodes) {
      if (!CPT_HCPCS_RE.test(code)) {
        problems.push({ field: "cptCodes", value: code, problem: "not a valid CPT (5 digits) or HCPCS Level II (letter + 4 digits) code" });
      }
    }
  }

  if (input.billedCents !== null && input.billedCents !== undefined) {
    if (!Number.isInteger(input.billedCents) || input.billedCents <= 0) {
      problems.push({ field: "billedCents", value: String(input.billedCents), problem: "billed charge must be a positive integer number of cents" });
    }
  }

  if (input.serviceState && !USPS_CODES.has(input.serviceState.toUpperCase())) {
    problems.push({ field: "serviceState", value: input.serviceState, problem: "not a USPS state/territory code" });
  }

  // In-engine enum defense (E-4): the router validates enums at the boundary,
  // but the engine is exported and must never silently accept out-of-enum
  // values from any caller.
  if (input.networkStatus && !KNOWN_NETWORK.has(input.networkStatus)) {
    problems.push({ field: "networkStatus", value: input.networkStatus, problem: `unknown network status (expected one of ${[...KNOWN_NETWORK].join(", ")})` });
  }
  if (input.planType && !KNOWN_PLAN.has(input.planType)) {
    problems.push({ field: "planType", value: input.planType, problem: `unknown plan type (expected one of ${[...KNOWN_PLAN].join(", ")})` });
  }
  if (input.noticeConsentStatus && !KNOWN_NC.has(input.noticeConsentStatus)) {
    problems.push({ field: "noticeConsentStatus", value: input.noticeConsentStatus, problem: `unknown notice-and-consent status (expected one of ${[...KNOWN_NC].join(", ")})` });
  }
  if (input.serviceCategory && !KNOWN_CATEGORY.has(input.serviceCategory)) {
    problems.push({ field: "serviceCategory", value: input.serviceCategory, problem: `unknown service category (expected one of ${[...KNOWN_CATEGORY].join(", ")})` });
  }

  return problems;
}
