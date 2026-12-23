/**
 * What it takes to close a queued duplicate lead against a stored record.
 * Shared by `scripts/dismiss-duplicate-reviews.ts`, run by a person, and the
 * unattended cloud scan's apply step, so the two cannot drift apart.
 */

export const REVIEW_CASES = {
  same_event: "Same event already recorded",
  distinct_events: "Distinct events",
  promoted: "Promoted",
} as const;
export type ReviewCase = keyof typeof REVIEW_CASES;

export const MAX_CASE_DATE_GAP_MS = 3 * 86_400_000;

/**
 * Why a record cannot be the same event as a queued lead: another state, or an
 * event date too far off. Null when neither applies. A missing date or state
 * says nothing and passes.
 */
export function coveringRecordConflict(
  lead: { date?: unknown; location?: { state?: string } } | null | undefined,
  rowState: string | null | undefined,
  record: { date?: unknown; location?: { state?: string } },
  { allowDateGap = false }: { allowDateGap?: boolean } = {},
): { kind: "state" | "date"; message: string } | null {
  const leadState = (lead?.location?.state || rowState || "").toLowerCase();
  if (leadState && record.location?.state && leadState !== String(record.location.state).toLowerCase()) {
    return { kind: "state", message: `candidate is in ${leadState}, record in ${record.location.state}; a different state is not a duplicate` };
  }
  const gap = Math.abs(new Date(lead?.date as string).getTime() - new Date(record.date as string).getTime());
  if (!allowDateGap && Number.isFinite(gap) && gap > MAX_CASE_DATE_GAP_MS) {
    return { kind: "date", message: `candidate date is ${(gap / 86_400_000).toFixed(1)} days from the record` };
  }
  return null;
}
