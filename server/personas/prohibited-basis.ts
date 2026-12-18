/**
 * server/personas/prohibited-basis.ts — 45 CFR § 149.510(c)(4)(ii) prohibited
 * determination-basis screen. A certified IDR entity must NOT consider usual
 * and customary charges (UCR), billed charges, or public-payer
 * (Medicare/Medicaid) rates as the basis for a payment determination. This is
 * a simple keyword guard over the arbitrator's stated rationale — it screens
 * the *stated basis*, not the arithmetic.
 */

const PROHIBITED_PATTERNS: Array<{ pattern: RegExp; label: string }> = [
  { pattern: /\bUCR\b/i, label: "UCR (usual and customary rates)" },
  { pattern: /\bU\s*[&/]\s*C\b/i, label: "U&C (usual and customary abbreviation)" },
  { pattern: /usual\s*(?:,|and|&|,?\s*and)\s*customary(\s*(?:,|and|&)\s*reasonable)?/i, label: "usual and customary (and reasonable) charges" },
  { pattern: /billed\s+charge/i, label: "billed charges" },
  { pattern: /billed\s+amount/i, label: "billed charges" },
  { pattern: /charge\s*-?\s*master|chargemaster/i, label: "chargemaster (billed-charge schedule)" },
  { pattern: /gross\s+charge/i, label: "gross charges (billed charges)" },
  { pattern: /prevailing\s+(charge|rate|fee)/i, label: "prevailing charges (UCR analogue)" },
  { pattern: /\bMedicare\b/i, label: "Medicare rates" },
  { pattern: /\bMedicaid\b/i, label: "Medicaid rates" },
  { pattern: /public\s+payer\s+(rate|fee|amount)/i, label: "public-payer rates" },
  { pattern: /\bTRICARE\b/i, label: "TRICARE rates (public-payer program)" },
  { pattern: /\bVA\s+(rate|fee|allowable)/i, label: "Veterans Affairs rates (public-payer program)" },
];

/** Returns the matched prohibited-basis label, or null when the rationale is clean. */
export function screenProhibitedBasis(rationale: string): string | null {
  for (const { pattern, label } of PROHIBITED_PATTERNS) {
    if (pattern.test(rationale)) return label;
  }
  return null;
}
