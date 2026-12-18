/**
 * server/eligibility/x12/builder.ts
 *
 * X12 270 (Eligibility, Coverage or Benefit Inquiry) builder —
 * 005010X279A1 structure. Dependency-free.
 *
 * Accuracy contract (proven by golden-vector tests in x12.test.ts):
 *  - Byte-exact output for a fixed input (known-answer tested).
 *  - SE01 segment count is COMPUTED from the actual ST..SE span.
 *  - Control numbers echo ISA13→IEA02, GS06→GE02, ST02→SE02.
 *  - Dates are calendar-validated before encoding (server/eligibility/dates).
 */

import { isCalendarValidIsoDate } from "../dates";
import { buildIsa, X12ParseError, type EnvelopeIds } from "./envelope";

export interface EligibilityInquiry {
  /** Submitter/sender id (ISA06) — typically the clearinghouse-assigned id. */
  senderId: string;
  /** Receiver id (ISA08) — payer/clearinghouse. */
  receiverId: string;
  payerName: string;
  /** Payer identifier (NM109, PI qualifier). */
  payerId: string;
  /** Information receiver (rendering/billing provider). */
  providerName: string;
  providerNpi: string;
  /** Subscriber (patient) identity. */
  subscriber: {
    memberId: string;
    lastName: string;
    firstName: string;
    dob: string;           // ISO YYYY-MM-DD
    gender?: "M" | "F" | "U";
    patientAccountNumber?: string;
  };
  /** ISO date of service for the inquiry (DTP*291). */
  serviceDate: string;
  /** Service type codes for EQ (default ["30"] = health benefit plan coverage). */
  serviceTypeCodes?: string[];
  /** Trace number (BHT03) — echoed by the payer's 271. */
  traceNumber: string;
  ids: EnvelopeIds;
}

function compact(iso: string): string {
  return iso.replace(/-/g, "");
}

/** Build a complete 270 transaction set string (segments joined with ~). */
export function build270(inq: EligibilityInquiry): string {
  for (const [label, v] of [["subscriber.dob", inq.subscriber.dob], ["serviceDate", inq.serviceDate]] as const) {
    if (!isCalendarValidIsoDate(v)) {
      throw new X12ParseError(`${label} "${v}" is not a calendar-valid ISO date; refusing to encode.`);
    }
  }
  if (!/^\d{10}$/.test(inq.providerNpi)) {
    throw new X12ParseError(`providerNpi must be 10 digits; got "${inq.providerNpi}".`);
  }
  const env = buildIsa(inq.ids, "HS");
  const body: string[] = [
    `ST*270*${inq.ids.transactionControl}*005010X279A1`,
    `BHT*0022*13*${inq.traceNumber}*${inq.ids.date}*${inq.ids.time}`,
    // HL*1: information source (payer)
    `HL*1**20*1`,
    `NM1*PR*2*${inq.payerName}*****PI*${inq.payerId}`,
    // HL*2: information receiver (provider)
    `HL*2*1*21*1`,
    `NM1*1P*2*${inq.providerName}*****XX*${inq.providerNpi}`,
    // HL*3: subscriber (patient)
    `HL*3*2*22*0`,
    `NM1*IL*1*${inq.subscriber.lastName}*${inq.subscriber.firstName}****MI*${inq.subscriber.memberId}`,
  ];
  if (inq.subscriber.patientAccountNumber) {
    body.push(`REF*EJ*${inq.subscriber.patientAccountNumber}`);
  }
  body.push(`DMG*D8*${compact(inq.subscriber.dob)}*${inq.subscriber.gender ?? "U"}`);
  body.push(`DTP*291*D8*${compact(inq.serviceDate)}`);
  for (const stc of inq.serviceTypeCodes ?? ["30"]) {
    body.push(`EQ*${stc}`);
  }
  // SE: count = body segments + ST + SE itself.
  const seCount = body.length + 1;
  const tx = [...body, `SE*${seCount}*${inq.ids.transactionControl}`];
  return [env.isa, env.gs, ...tx, env.ge, env.iea].join("~") + "~";
}
