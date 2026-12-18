/**
 * server/eligibility/x12/envelope.ts
 *
 * X12 envelope primitives shared by the 270 builder and 271 parser
 * (Phase 29, audit finding E-8). Dependency-free by design (frozen lockfile).
 *
 * Implements the envelope rules that carry legal/audit weight:
 *  - Delimiter detection from the fixed-width ISA segment (ISA is 106 chars).
 *  - Control-number echo validation: ISA13↔IEA02, GS06↔GE02, ST02↔SE02.
 *  - Segment-count validation: SE01 == segments from ST through SE inclusive.
 * Any violation throws X12ParseError — a malformed EDI document is never
 * "best-effort" parsed into eligibility facts.
 */

export class X12ParseError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "X12ParseError";
  }
}

export interface X12Delimiters {
  element: string;   // ISA position 104 (1-based)
  repetition: string; // ISA position 83
  component: string; // ISA position 105
  segment: string;   // ISA position 106
}

/** Extract delimiters from the fixed-width ISA segment (106 chars incl. terminator). */
export function delimitersFromIsa(isa: string): X12Delimiters {
  if (!isa.startsWith("ISA")) throw new X12ParseError("Document does not begin with an ISA segment.");
  if (isa.length !== 106) {
    throw new X12ParseError(`ISA segment must be exactly 106 characters including the segment terminator; got ${isa.length}.`);
  }
  return {
    element: isa[3],      // position 4 (1-based)
    repetition: isa[82],  // position 83
    component: isa[104],  // position 105 (ISA16)
    segment: isa[105],    // position 106
  };
}

export interface X12Segment {
  /** Raw segment text without terminator. */
  raw: string;
  /** Elements split on the element delimiter (elements[0] = segment tag). */
  elements: string[];
}

export interface X12Document {
  delimiters: X12Delimiters;
  segments: X12Segment[];
}

/**
 * Split a raw EDI document into validated segments. Throws X12ParseError on
 * envelope violations (bad ISA, control-number echo mismatch, SE count
 * mismatch, unbalanced ST/SE).
 */
export function parseX12Document(raw: string): X12Document {
  // ISA is fixed-width (106 chars including its segment terminator).
  const isaRaw = raw.slice(0, 106);
  const delims = delimitersFromIsa(isaRaw);
  const parts = raw
    .split(delims.segment)
    .map(s => s.replace(/[\r\n]+/g, "").trim())
    .filter(s => s.length > 0);
  const segments: X12Segment[] = parts.map(p => ({ raw: p, elements: p.split(delims.element) }));

  // Envelope validation: control-number echoes + segment counts.
  const isa = segments.find(s => s.elements[0] === "ISA");
  const iea = segments.find(s => s.elements[0] === "IEA");
  if (!isa || !iea) throw new X12ParseError("Missing ISA or IEA envelope segment.");
  if (isa.elements[13] !== iea.elements[2]) {
    throw new X12ParseError(`Interchange control echo mismatch: ISA13=${isa.elements[13]} vs IEA02=${iea.elements[2]}.`);
  }
  const gs = segments.find(s => s.elements[0] === "GS");
  const ge = segments.find(s => s.elements[0] === "GE");
  if (!gs || !ge) throw new X12ParseError("Missing GS or GE envelope segment.");
  if (gs.elements[6] !== ge.elements[2]) {
    throw new X12ParseError(`Functional-group control echo mismatch: GS06=${gs.elements[6]} vs GE02=${ge.elements[2]}.`);
  }
  const stIdx = segments.findIndex(s => s.elements[0] === "ST");
  const seIdx = segments.findIndex(s => s.elements[0] === "SE");
  if (stIdx === -1 || seIdx === -1 || seIdx < stIdx) throw new X12ParseError("Missing or unbalanced ST/SE transaction envelope.");
  const st = segments[stIdx], se = segments[seIdx];
  if (st.elements[2] !== se.elements[2]) {
    throw new X12ParseError(`Transaction control echo mismatch: ST02=${st.elements[2]} vs SE02=${se.elements[2]}.`);
  }
  const declared = Number(se.elements[1]);
  const actual = seIdx - stIdx + 1; // ST..SE inclusive
  if (!Number.isInteger(declared) || declared !== actual) {
    throw new X12ParseError(`SE segment-count mismatch: SE01 declares ${se.elements[1]}, actual ST..SE count is ${actual}.`);
  }
  return { delimiters: delims, segments };
}

/** Pad/truncate an ISA fixed-width field. */
export function isaField(v: string, width: number): string {
  if (v.length > width) throw new X12ParseError(`ISA field "${v}" exceeds fixed width ${width}.`);
  return v.padEnd(width, " ");
}

export interface EnvelopeIds {
  senderId: string;
  receiverId: string;
  /** Interchange control number (ISA13/IEA02). */
  interchangeControl: string;
  /** Group control number (GS06/GE02). */
  groupControl: string;
  /** Transaction control number (ST02/SE02). */
  transactionControl: string;
  /** YYYYMMDD of generation. */
  date: string;
  /** HHMM of generation. */
  time: string;
}

/** Build ISA + IEA bookends with echoed control numbers. */
export function buildIsa(ids: EnvelopeIds, gsFunctionalCode: string): { isa: string; iea: string; gs: string; ge: string } {
  const yymmdd = ids.date.slice(2);
  const isa = [
    "ISA", "00", "          ", "00", "          ",
    "ZZ", isaField(ids.senderId, 15), "ZZ", isaField(ids.receiverId, 15),
    yymmdd, ids.time, "^", "00501", ids.interchangeControl.padStart(9, "0"), "1", "T", ":",
  ].join("*");
  if (isa.length !== 105) throw new X12ParseError(`constructed ISA content is ${isa.length} chars (must be 105, terminator excluded)`);
  const gs = ["GS", gsFunctionalCode, ids.senderId, ids.receiverId, ids.date, ids.time, ids.groupControl, "X"].join("*");
  const ge = ["GE", "1", ids.groupControl].join("*");
  const iea = ["IEA", "1", ids.interchangeControl.padStart(9, "0")].join("*");
  return { isa, gs, ge, iea };
}
