/**
 * server/eligibility/x12/parser.ts
 *
 * X12 271 (Eligibility, Coverage or Benefit Response) parser —
 * 005010X279A1 structure. Dependency-free.
 *
 * Accuracy contract (proven by golden-vector tests in x12.test.ts):
 *  - Envelope integrity enforced via parseX12Document (control echoes, SE
 *    count) — a malformed 271 is NEVER parsed into coverage facts.
 *  - EB01 mapping is explicit and conservative: "1" → active, "6" → inactive,
 *    anything else → "unknown" with the raw code preserved. Never guesses.
 *  - AAA rejection segments surface as structured rejections (not silently
 *    dropped); a 271 containing ONLY rejections yields zero coverages.
 *  - Unknown/missing plan dates stay null — never fabricated.
 */

import { parseX12Document, X12ParseError } from "./envelope";

export type CoverageStatus = "active" | "inactive" | "unknown";

export interface Coverage271 {
  status: CoverageStatus;
  /** Raw EB01 code preserved for audit ("1","6","I",…). */
  statusCode: string;
  coverageLevel?: string;         // EB02 (e.g. IND)
  serviceTypeCodes: string[];     // EB03 (e.g. ["30"])
  insuranceType?: string;         // EB04
  planDescription?: string;       // EB05
}

export interface Rejection271 {
  /** AAA01 Y/N, AAA03 reject reason code (e.g. "75" = subscriber not found). */
  validRequest: boolean;
  code: string;
  location: string; // loop/segment context (HL level when known)
  raw: string;
}

export interface Eligibility271 {
  transactionType: "271";
  /** BHT03 trace number echoed from the 270. */
  traceNumber: string | null;
  payerName: string | null;
  providerNpi: string | null;
  subscriber: {
    memberId: string | null;
    lastName: string | null;
    firstName: string | null;
    dob: string | null;           // ISO YYYY-MM-DD
    gender: string | null;
  };
  /** REF*6P (group number) within the subscriber loop. */
  groupNumber: string | null;
  /** DTP*346 plan begin / DTP*347 plan end (ISO), null when absent. */
  planBeginDate: string | null;
  planEndDate: string | null;
  coverages: Coverage271[];
  rejections: Rejection271[];
}

function isoFromD8(v: string | undefined): string | null {
  if (!v || !/^\d{8}$/.test(v)) return null;
  return `${v.slice(0, 4)}-${v.slice(4, 6)}-${v.slice(6, 8)}`;
}

function mapEb01(code: string | undefined): CoverageStatus {
  if (code === "1") return "active";
  if (code === "6") return "inactive";
  return "unknown";
}

/** Parse a 271 response. Throws X12ParseError on envelope/structural violations. */
export function parse271(raw: string): Eligibility271 {
  const doc = parseX12Document(raw);
  const st = doc.segments.find(s => s.elements[0] === "ST");
  if (!st || st.elements[1] !== "271") {
    throw new X12ParseError(`Expected ST*271 transaction set; got ${st ? `ST*${st.elements[1]}` : "none"}.`);
  }
  const bht = doc.segments.find(s => s.elements[0] === "BHT");

  const result: Eligibility271 = {
    transactionType: "271",
    traceNumber: bht?.elements[3] ?? null,
    payerName: null,
    providerNpi: null,
    subscriber: { memberId: null, lastName: null, firstName: null, dob: null, gender: null },
    groupNumber: null,
    planBeginDate: null,
    planEndDate: null,
    coverages: [],
    rejections: [],
  };

  // Walk the HL hierarchy; collect loop-scoped facts for the subscriber (22).
  let level: string | null = null;
  for (const seg of doc.segments) {
    const el = seg.elements;
    switch (el[0]) {
      case "HL":
        level = el[3] ?? null; // 20 source / 21 receiver / 22 subscriber
        break;
      case "NM1": {
        const qual = el[1];
        if (qual === "PR") result.payerName = el[3] || null;
        else if (qual === "1P") result.providerNpi = el[9] || null;
        else if (qual === "IL" && level === "22") {
          result.subscriber.lastName = el[3] || null;
          result.subscriber.firstName = el[4] || null;
          result.subscriber.memberId = el[9] || null;
        }
        break;
      }
      case "REF":
        if (level === "22" && el[1] === "6P") result.groupNumber = el[2] || null;
        break;
      case "DMG":
        if (level === "22") {
          result.subscriber.dob = isoFromD8(el[2]);
          result.subscriber.gender = el[3] || null;
        }
        break;
      case "DTP":
        if (el[1] === "346") result.planBeginDate = isoFromD8(el[3]);
        else if (el[1] === "347") result.planEndDate = isoFromD8(el[3]);
        break;
      case "EB":
        result.coverages.push({
          status: mapEb01(el[1]),
          statusCode: el[1] ?? "",
          coverageLevel: el[2] || undefined,
          serviceTypeCodes: (el[3] || "").split(doc.delimiters.component).filter(Boolean),
          insuranceType: el[4] || undefined,
          planDescription: el[5] || undefined,
        });
        break;
      case "AAA":
        result.rejections.push({
          validRequest: (el[1] ?? "") === "Y",
          code: el[3] ?? "",
          location: level ? `HL${level}` : "unknown",
          raw: seg.raw,
        });
        break;
      default:
        break;
    }
  }
  return result;
}

/** Convenience verdict: single roll-up of the strongest coverage signal. */
export function summarizeCoverage(r: Eligibility271): { covered: boolean | null; basis: string } {
  if (r.rejections.length > 0 && r.coverages.length === 0) {
    return { covered: null, basis: `271 contains only AAA rejections (${r.rejections.map(x => x.code).join(", ")}); coverage undetermined.` };
  }
  const active = r.coverages.find(c => c.status === "active");
  if (active) return { covered: true, basis: `EB01=1 (active coverage) reported${active.planDescription ? ` — ${active.planDescription}` : ""}.` };
  const inactive = r.coverages.find(c => c.status === "inactive");
  if (inactive) return { covered: false, basis: "EB01=6 (inactive coverage) reported." };
  if (r.coverages.length > 0) {
    return { covered: null, basis: `271 returned ${r.coverages.length} EB segment(s) with non-definitive status codes (${r.coverages.map(c => c.statusCode).join(", ")}); manual verification required.` };
  }
  return { covered: null, basis: "271 contained no EB coverage segments; coverage undetermined." };
}
