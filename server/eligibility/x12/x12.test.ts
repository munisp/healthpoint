/**
 * server/eligibility/x12/x12.test.ts — golden-vector known-answer tests for
 * the 270 builder / 271 parser (Phase 29, E-8 proof-of-accuracy).
 *
 * KAT discipline: builder output was hand-verified against 005010X279A1
 * segment structure BEFORE the byte-exact expectation was frozen here.
 * Parser fixtures are realistic 271 responses (active / inactive / AAA
 * reject / malformed); every parsed field is asserted exactly.
 */
import { describe, it, expect } from "vitest";
import { build270, type EligibilityInquiry } from "./builder";
import { parse271, summarizeCoverage } from "./parser";
import { parseX12Document, X12ParseError } from "./envelope";
import { eligibilityGateway } from "./gateway";

const IDS = {
  senderId: "SENDER1",
  receiverId: "RECEIVER1",
  interchangeControl: "905",
  groupControl: "1",
  transactionControl: "0001",
  date: "20261203",
  time: "1200",
};

const INQUIRY: EligibilityInquiry = {
  senderId: "SENDER1",
  receiverId: "RECEIVER1",
  payerName: "AETNA HEALTH",
  payerId: "60054",
  providerName: "JOURNEY MEDICAL GROUP",
  providerNpi: "1234567893",
  subscriber: { memberId: "MBR123456", lastName: "DOE", firstName: "JANE", dob: "1985-04-17", gender: "F" },
  serviceDate: "2026-11-20",
  traceNumber: "TRN-0001",
  ids: IDS,
};

describe("270 builder", () => {
  it("produces the hand-verified byte-exact 270 (golden KAT)", () => {
    const out = build270(INQUIRY);
    const expected = [
      "ISA*00*          *00*          *ZZ*SENDER1        *ZZ*RECEIVER1      *261203*1200*^*00501*000000905*1*T*:",
      "GS*HS*SENDER1*RECEIVER1*20261203*1200*1*X",
      "ST*270*0001*005010X279A1",
      "BHT*0022*13*TRN-0001*20261203*1200",
      "HL*1**20*1",
      "NM1*PR*2*AETNA HEALTH*****PI*60054",
      "HL*2*1*21*1",
      "NM1*1P*2*JOURNEY MEDICAL GROUP*****XX*1234567893",
      "HL*3*2*22*0",
      "NM1*IL*1*DOE*JANE****MI*MBR123456",
      "DMG*D8*19850417*F",
      "DTP*291*D8*20261120",
      "EQ*30",
      "SE*12*0001",
      "GE*1*1",
      "IEA*1*000000905",
    ].join("~") + "~";
    expect(out).toBe(expected);
  });

  it("passes its own envelope validation (control echoes + SE count)", () => {
    const doc = parseX12Document(build270(INQUIRY));
    const st = doc.segments.find(s => s.elements[0] === "ST");
    expect(st?.elements[1]).toBe("270");
  });

  it("refuses to encode calendar-impossible dates (E-1 discipline)", () => {
    expect(() => build270({ ...INQUIRY, serviceDate: "2026-02-30" })).toThrow(X12ParseError);
    expect(() => build270({ ...INQUIRY, subscriber: { ...INQUIRY.subscriber, dob: "1985-13-01" } })).toThrow(X12ParseError);
  });

  it("refuses a malformed provider NPI", () => {
    expect(() => build270({ ...INQUIRY, providerNpi: "123" })).toThrow(X12ParseError);
  });
});

const RESP_HEADER = [
  "ISA*00*          *00*          *ZZ*RECEIVER1      *ZZ*SENDER1        *261203*1205*^*00501*000000906*1*T*:",
  "GS*HB*RECEIVER1*SENDER1*20261203*1205*1*X*005010X279A1",
  "ST*271*0001*005010X279A1",
  "BHT*0022*11*TRN-0001*20261203*1205",
  "HL*1**20*1",
  "NM1*PR*2*AETNA HEALTH*****PI*60054",
  "HL*2*1*21*1",
  "NM1*1P*2*JOURNEY MEDICAL GROUP*****XX*1234567893",
  "HL*3*2*22*0",
  "NM1*IL*1*DOE*JANE****MI*MBR123456",
];

function resp271(bodySegments: string[], extraCount = 0): string {
  // SE01 counts segments ST..SE inclusive; RESP_HEADER's first two entries
  // (ISA, GS) are OUTSIDE the transaction set.
  const se = [`SE*${RESP_HEADER.length - 2 + bodySegments.length + 1 + extraCount}*0001`];
  return [...RESP_HEADER, ...bodySegments, ...se, "GE*1*1", "IEA*1*000000906"].join("~") + "~";
}

describe("271 parser", () => {
  it("parses an active-coverage 271 exactly (golden)", () => {
    const r = parse271(resp271([
      "REF*6P*GRP-88231",
      "DMG*D8*19850417*F",
      "DTP*346*D8*20260101",
      "DTP*347*D8*20261231",
      "EB*1*IND*30**GOLD PPO PLAN",
    ]));
    expect(r.transactionType).toBe("271");
    expect(r.traceNumber).toBe("TRN-0001");
    expect(r.payerName).toBe("AETNA HEALTH");
    expect(r.providerNpi).toBe("1234567893");
    expect(r.subscriber).toEqual({ memberId: "MBR123456", lastName: "DOE", firstName: "JANE", dob: "1985-04-17", gender: "F" });
    expect(r.groupNumber).toBe("GRP-88231");
    expect(r.planBeginDate).toBe("2026-01-01");
    expect(r.planEndDate).toBe("2026-12-31");
    expect(r.coverages).toHaveLength(1);
    expect(r.coverages[0]).toMatchObject({ status: "active", statusCode: "1", coverageLevel: "IND", serviceTypeCodes: ["30"], planDescription: "GOLD PPO PLAN" });
    expect(r.rejections).toHaveLength(0);
    expect(summarizeCoverage(r).covered).toBe(true);
  });

  it("parses inactive coverage (EB*6) as covered=false", () => {
    const r = parse271(resp271(["EB*6*IND*30"]));
    expect(r.coverages[0].status).toBe("inactive");
    const s = summarizeCoverage(r);
    expect(s.covered).toBe(false);
    expect(s.basis).toMatch(/EB01=6/);
  });

  it("surfaces AAA rejections and yields covered=null (never fabricates)", () => {
    const r = parse271(resp271(["AAA*Y**75*C"], 0));
    expect(r.coverages).toHaveLength(0);
    expect(r.rejections).toHaveLength(1);
    expect(r.rejections[0]).toMatchObject({ validRequest: true, code: "75" });
    const s = summarizeCoverage(r);
    expect(s.covered).toBeNull();
    expect(s.basis).toMatch(/75/);
  });

  it("keeps non-definitive EB codes as unknown with the raw code preserved", () => {
    const r = parse271(resp271(["EB*I*IND*30"]));
    expect(r.coverages[0].status).toBe("unknown");
    expect(r.coverages[0].statusCode).toBe("I");
    expect(summarizeCoverage(r).covered).toBeNull();
  });

  it("throws on envelope violations (fail-closed, never best-effort)", () => {
    // SE count lie:
    expect(() => parse271(resp271(["EB*1*IND*30"], 5))).toThrow(X12ParseError);
    // control echo mismatch:
    expect(() => parse271(resp271(["EB*1*IND*30"]).replace("IEA*1*000000906", "IEA*1*000000999"))).toThrow(X12ParseError);
    // wrong transaction type:
    expect(() => parse271(resp271(["EB*1*IND*30"]).replace("ST*271*0001", "ST*270*0001"))).toThrow(X12ParseError);
    // garbage:
    expect(() => parse271("not edi at all")).toThrow(X12ParseError);
  });
});

describe("clearinghouse gateway", () => {
  it("is fail-closed DISABLED without vendor envs (never fabricates a 271)", async () => {
    const gw = eligibilityGateway({});
    expect(gw.mode).toBe("disabled");
    await expect(gw.verify({
      payerName: "AETNA", payerId: "60054", providerName: "P", providerNpi: "1234567893",
      subscriber: { memberId: "M", lastName: "DOE", firstName: "J", dob: "1985-04-17" },
      serviceDate: "2026-11-20", traceNumber: "T1",
    })).rejects.toThrow(/DISABLED/);
  });
});
