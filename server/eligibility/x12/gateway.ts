/**
 * server/eligibility/x12/gateway.ts
 *
 * Clearinghouse gateway for live X12 270/271 eligibility verification
 * (Phase 29, audit finding E-8).
 *
 * HONESTY CONTRACT (binding):
 *  - CMS/payers operate no free public eligibility API; a live 270/271
 *    exchange requires a clearinghouse contract (Availity, Change, Stedi,
 *    etc.). Without configured vendor credentials this module is DISABLED
 *    and throws — it NEVER fabricates a 271 or a coverage verdict.
 *  - When configured, the gateway posts the exact bytes of the 270 built by
 *    builder.ts and parses the response with the real parser (parser.ts).
 *    Parse failures propagate as errors; they are never converted into a
 *    synthetic "active" result.
 *  - PHI note: 270 payloads carry subscriber demographics. Only the parsed
 *    coverage metadata returns to callers; raw EDI is never logged here.
 */

import { build270, type EligibilityInquiry } from "./builder";
import { parse271, type Eligibility271 } from "./parser";

export interface EligibilityGateway {
  /** Throws when the gateway is not configured (fail-closed). */
  verify(input: Omit<EligibilityInquiry, "ids">): Promise<Eligibility271>;
  readonly mode: "disabled" | "http";
  readonly statusDetail: string;
}

export const X12_GATEWAY_ENVS = [
  "X12_CLEARINGHOUSE_URL",
  "X12_CLEARINGHOUSE_SENDER_ID",
  "X12_CLEARINGHOUSE_RECEIVER_ID",
  "X12_CLEARINGHOUSE_API_KEY",
] as const;

class DisabledGateway implements EligibilityGateway {
  readonly mode = "disabled" as const;
  readonly statusDetail =
    `X12 clearinghouse gateway DISABLED: set ${X12_GATEWAY_ENVS.join(", ")} to enable live 270/271 exchange. ` +
    "No live verification is possible without a clearinghouse contract; nothing is fabricated in this state.";
  verify(): Promise<Eligibility271> {
    return Promise.reject(new Error(this.statusDetail));
  }
}

class HttpClearinghouseGateway implements EligibilityGateway {
  readonly mode = "http" as const;
  readonly statusDetail = "X12 clearinghouse gateway configured (HTTP transport).";
  constructor(
    private url: string,
    private senderId: string,
    private receiverId: string,
    private apiKey: string,
  ) {}
  async verify(input: Omit<EligibilityInquiry, "ids">): Promise<Eligibility271> {
    const now = new Date();
    const pad = (n: number) => String(n).padStart(2, "0");
    const date = `${now.getUTCFullYear()}${pad(now.getUTCMonth() + 1)}${pad(now.getUTCDate())}`;
    const time = `${pad(now.getUTCHours())}${pad(now.getUTCMinutes())}`;
    const control = String(Math.floor(Math.random() * 1e9)).padStart(9, "0"); // interchange control number — uniqueness only, not security
    const raw270 = build270({
      ...input,
      senderId: this.senderId,
      receiverId: this.receiverId,
      ids: {
        senderId: this.senderId,
        receiverId: this.receiverId,
        interchangeControl: control,
        groupControl: "1",
        transactionControl: "0001",
        date,
        time,
      },
    });
    const res = await fetch(this.url, {
      method: "POST",
      headers: {
        "Content-Type": "application/edi-x12",
        Authorization: `Bearer ${this.apiKey}`,
      },
      body: raw270,
      signal: AbortSignal.timeout(30_000),
    });
    if (!res.ok) {
      throw new Error(`Clearinghouse returned HTTP ${res.status}; no coverage verdict is available (fail-closed).`);
    }
    const raw271 = await res.text();
    // Real parse — any structural violation throws; nothing is fabricated.
    return parse271(raw271);
  }
}

/**
 * Resolve the gateway from the environment. Fail-closed: ALL four envs must
 * be present; a partially-configured gateway is DISABLED, never "attempted".
 */
export function eligibilityGateway(env: NodeJS.ProcessEnv = process.env): EligibilityGateway {
  const url = env.X12_CLEARINGHOUSE_URL;
  const sender = env.X12_CLEARINGHOUSE_SENDER_ID;
  const receiver = env.X12_CLEARINGHOUSE_RECEIVER_ID;
  const key = env.X12_CLEARINGHOUSE_API_KEY;
  if (!url || !sender || !receiver || !key) return new DisabledGateway();
  return new HttpClearinghouseGateway(url, sender, receiver, key);
}
