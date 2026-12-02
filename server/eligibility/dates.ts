/**
 * server/eligibility/dates.ts
 *
 * Strict ISO calendar-date parsing for legally-anchored eligibility dates.
 *
 * WHY THIS EXISTS (Phase 29, audit finding E-1): `new Date("2026-02-30")`
 * does NOT fail in V8 — it silently normalizes to 2026-03-02 (and
 * 2026-04-31 → 2026-05-01). For dates that anchor statutory windows
 * (§149.510(b)(2)(i) initiation, §149.510(c)(4)(vii)(B) cooling-off) a
 * silently-shifted date is a wrong verdict, not a data error. These helpers
 * reject impossible calendar dates outright; callers must treat a null
 * return as a data-quality failure (NEEDS_REVIEW), never proceed.
 *
 * EXECUTED-VERIFIED via server/eligibility/engine.test.ts (P29 cases).
 */

const ISO_RE = /^\d{4}-\d{2}-\d{2}$/;

/** True only for strings that are format-valid AND calendar-true ISO dates. */
export function isCalendarValidIsoDate(v: string | null | undefined): v is string {
  if (!v || !ISO_RE.test(v)) return false;
  const [y, m, d] = v.split("-").map(Number);
  if (m < 1 || m > 12 || d < 1 || d > 31) return false;
  const dt = new Date(Date.UTC(y, m - 1, d));
  // Round-trip proof: normalization (Feb 30 → Mar 2) breaks component equality.
  return dt.getUTCFullYear() === y && dt.getUTCMonth() === m - 1 && dt.getUTCDate() === d;
}

/**
 * Strict parse: returns a UTC-midnight Date for calendar-true ISO dates,
 * null otherwise (format-invalid OR calendar-impossible).
 */
export function parseIsoDateStrict(v: string | null | undefined): Date | null {
  if (!isCalendarValidIsoDate(v)) return null;
  return new Date(`${v}T00:00:00Z`);
}
