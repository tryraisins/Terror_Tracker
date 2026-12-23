/**
 * The review queue as the unattended cloud scan sees it, used only by apply.ts.
 *
 * The server scan holds what it cannot verify in `incident_reviews`. The cloud
 * scan may close two kinds of those rows: held duplicate leads and reports the
 * model never read. Evidence-grounding, fetch and late-report rows stay for a
 * person. It gets the fields a decision needs, never the stored article text or
 * the notes, because the snapshot is committed to a public branch.
 */

import mongoose from "mongoose";
import { locationsCanAgree } from "../../src/lib/location-identity";
import IncidentReview from "../../src/lib/models/IncidentReview";
import { coveringRecordConflict, REVIEW_CASES, type ReviewCase } from "../../src/lib/review-closure";
import { MODEL_UNAVAILABLE_REASON } from "../../src/lib/search-led-discovery";

export const REVIEW_ROW_CAP = 40;
export const REVIEW_ROW_AGE_DAYS = 14;

export type Row = Record<string, any>;
export type RecordDoc = Record<string, any>;

const since = () => new Date(Date.now() - REVIEW_ROW_AGE_DAYS * 86_400_000);
const DUPLICATE_ROWS = { kind: "duplicate" };
const MODEL_ROWS = { kind: "extraction", reason: MODEL_UNAVAILABLE_REASON };
const oid = (value: string) => new mongoose.Types.ObjectId(value);
const isId = (value: unknown): value is string => typeof value === "string" && /^[a-f0-9]{24}$/.test(value);

/** Database addresses never leave the database, whatever field they were found in. */
export const redact = (text: string) => text.replace(/mongodb(\+srv)?:\/\/\S+|\S+\.mongodb\.net\S*/g, "[database]");
const clip = (value: unknown, max: number) => redact(String(value ?? "")).slice(0, max);
const dayOf = (value: unknown) => {
  const date = new Date(value as string);
  return value && !Number.isNaN(date.getTime()) ? date.toISOString().slice(0, 10) : null;
};

/**
 * The settlement rule for anything the scan merges or closes. The shared rules
 * drop words like "community" only in lower case, so both sides are lowered here
 * rather than loosening what ingest does.
 */
export function placesAgree(a: Row | undefined, b: Row | undefined): boolean {
  const lower = (at: Row | undefined) => ({ town: String(at?.town || "").toLowerCase(), lga: String(at?.lga || "").toLowerCase() });
  return locationsCanAgree(lower(a), lower(b));
}

/** Every article a row cites. A quote that closes it must come from one of these. */
export function rowUrls(row: Row): string[] {
  return [row.sourceUrl, ...(row.candidates || []).flatMap((c: Row) => (c.sources || []).map((s: Row) => s.url))].filter(Boolean);
}

export const isStoredPair = (row: Row) => Boolean(row.sourceEvidence?.candidateId);

/** Why the cloud scan may not close this row, or null when it may. */
export function rowProblem(row: Row | null): string | null {
  if (!row) return "row not found";
  if (row.status !== "pending") return `row is already ${row.status}`;
  if (row.kind !== "duplicate" && !(row.kind === "extraction" && row.reason === MODEL_UNAVAILABLE_REASON)) {
    return `not a row the cloud scan may close (${row.kind}); it stays for a person`;
  }
  if (new Date(row.createdAt) < since()) return `row is older than ${REVIEW_ROW_AGE_DAYS} days`;
  return null;
}

/**
 * Why `record` cannot be shown to hold the event in a held or unread lead, or
 * null. Passing is necessary, not sufficient: the caller has read the article.
 */
export function coverProblem(row: Row, record: RecordDoc | null): string | null {
  if (!record || record._deleted) return "the record is missing or deleted";
  const lead = row.candidates?.[0];
  const conflict = coveringRecordConflict(lead, row.state, record);
  if (conflict) return conflict.message;
  if (lead?.location && !placesAgree(lead.location, record.location)) {
    const place = (at: Row) => `${at?.town || "Unknown"}, ${at?.lga || "Unknown"}`;
    return `the lead (${clip(place(lead.location), 120)}) and the record (${clip(place(record.location), 120)}) name a different settlement or LGA; leave both`;
  }
  return null;
}

export const loadRow = (id: string) => IncidentReview.collection.findOne({ _id: oid(id) }) as Promise<Row | null>;

/** Compare-and-set: a row someone decided meanwhile is left as it is. */
export async function closeRow(id: string, how: { status: "resolved" | "dismissed"; case: ReviewCase; note: string; record?: string; by: string }): Promise<boolean> {
  const now = new Date();
  const target = how.record ? ` [record ${how.record}]` : "";
  const result = await IncidentReview.collection.updateOne({ _id: oid(id), status: "pending" }, { $set: {
    status: how.status, reviewedAt: now, reviewedBy: how.by, retryable: false, nextRetryAt: null, updatedAt: now,
    dispositionNote: `${REVIEW_CASES[how.case]}: ${how.note}${target}`.slice(0, 2000),
  } });
  return result.modifiedCount === 1;
}

/** Marks a row the scan read and could not decide, so unread rows get the next places. */
export async function leaveRow(id: string): Promise<boolean> {
  const result = await IncidentReview.collection.updateOne(
    { _id: oid(id), status: "pending", $or: [DUPLICATE_ROWS, MODEL_ROWS] },
    { $set: { cloudCheckedAt: new Date() } },
  );
  return result.matchedCount === 1;
}

/** A private copy of the touched rows, without the article text they hold. */
export async function snapshotRows(ids: string[]) {
  return IncidentReview.collection.find({ _id: { $in: ids.map(oid) } }, { projection: {
    sourceUrl: 1, kind: 1, status: 1, title: 1, state: 1, attempts: 1, retryable: 1, nextRetryAt: 1, createdAt: 1, updatedAt: 1,
    reviewedAt: 1, reviewedBy: 1, dispositionNote: 1, cloudCheckedAt: 1, "sourceEvidence.existingId": 1, "sourceEvidence.candidateId": 1,
  } }).toArray();
}

function publicRow(row: Row) {
  const evidence = row.sourceEvidence || {};
  const lead = row.candidates?.[0];
  const pair = isStoredPair(row);
  const type = pair ? "stored_pair" : row.kind === "duplicate" ? "held_lead" : "model_unavailable";
  const casualties = Object.fromEntries(["killed", "injured", "kidnapped", "displaced"].map((key) =>
    [key, typeof lead?.casualties?.[key] === "number" ? lead.casualties[key] : null]));
  return {
    row: String(row._id),
    type,
    queued: dayOf(row.createdAt),
    lastLooked: dayOf(row.cloudCheckedAt),
    url: clip(row.sourceUrl, 800),
    publisher: clip(row.publisher, 100),
    title: clip(row.title, 200),
    published: dayOf(row.publishedAt),
    ...(pair ? { pair: [evidence.existingId, evidence.candidateId].filter(isId) } : {}),
    ...(!pair && isId(evidence.existingId) ? { existingId: evidence.existingId } : {}),
    ...(!pair && lead ? { lead: {
      date: dayOf(lead.date),
      datePrecision: clip(lead.datePrecision, 20),
      state: clip(lead.location?.state, 40),
      lga: clip(lead.location?.lga, 80),
      town: clip(lead.location?.town, 120),
      group: clip(lead.group, 80),
      casualties,
    } } : {}),
  };
}

/**
 * Pending rows for one run. Rows never looked at come first, newest first. The
 * two kinds share the cap, because reports the model never read arrive a
 * hundred at a time and would otherwise push every held lead out of it.
 */
export async function queuedRows() {
  const projection = {
    kind: 1, sourceUrl: 1, publisher: 1, title: 1, publishedAt: 1, createdAt: 1, cloudCheckedAt: 1,
    "sourceEvidence.existingId": 1, "sourceEvidence.candidateId": 1,
    "candidates.date": 1, "candidates.datePrecision": 1, "candidates.location.state": 1, "candidates.location.lga": 1,
    "candidates.location.town": 1, "candidates.casualties": 1, "candidates.group": 1,
  };
  const pick = (kind: Record<string, unknown>) => {
    const filter = { ...kind, status: "pending", createdAt: { $gte: since() } };
    return Promise.all([
      // A row never looked at has no cloudCheckedAt, which sorts first.
      IncidentReview.collection.find(filter, { projection }).sort({ cloudCheckedAt: 1, createdAt: -1 }).limit(REVIEW_ROW_CAP).toArray(),
      IncidentReview.collection.countDocuments(filter),
    ]);
  };
  const [[duplicates, duplicateTotal], [unread, unreadTotal]] = await Promise.all([pick(DUPLICATE_ROWS), pick(MODEL_ROWS)]);
  const half = REVIEW_ROW_CAP / 2;
  const takeDuplicates = Math.min(duplicates.length, Math.max(half, REVIEW_ROW_CAP - unread.length));
  const rows = [...duplicates.slice(0, takeDuplicates), ...unread.slice(0, REVIEW_ROW_CAP - takeDuplicates)].map(publicRow);
  return {
    reviews: rows,
    reviewBacklog: { duplicate: duplicateTotal, modelUnavailable: unreadTotal },
    recordIds: [...new Set(rows.flatMap((row) => [row.existingId, ...(row.pair || [])].filter(isId)))],
  };
}
