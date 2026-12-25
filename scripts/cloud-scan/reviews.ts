/**
 * The review queue as the unattended cloud scan sees it, used only by apply.ts.
 *
 * The collector held what it could not verify in `incident_reviews`. A daily or
 * weekly run may close two kinds of those rows: held duplicate leads and reports
 * the model never read. A queue run works the rest: evidence-grounding, fetch and
 * late-report rows, and anything too old for the other runs. The snapshot gets
 * the fields a decision needs, never the stored article text or the notes,
 * because it is committed to a public branch.
 */

import mongoose from "mongoose";
import { locationsCanAgree } from "../../src/lib/location-identity";
import IncidentReview from "../../src/lib/models/IncidentReview";
import { coveringRecordConflict, REVIEW_CASES } from "../../src/lib/review-closure";
import { MODEL_UNAVAILABLE_REASON } from "../../src/lib/search-led-discovery";

/**
 * What one run may reach. `daily` is the default and the narrowest. `weekly`
 * looks back over the 14 days the server's Sunday scan covered. `queue` searches
 * for nothing: it only answers rows that are already queued. `confirm` looks for
 * later reports on stored records that are not confirmed, and settles stored pairs.
 */
export const MODES = {
  daily: { lookbackHours: 96, addAgeDays: 7, editAgeDays: 14, rows: 40, rowAgeDays: 14 },
  weekly: { lookbackHours: 336, addAgeDays: 15, editAgeDays: 35, rows: 40, rowAgeDays: 14 },
  queue: { lookbackHours: 0, addAgeDays: 45, editAgeDays: 45, rows: 80, rowAgeDays: 60 },
  confirm: { lookbackHours: 0, addAgeDays: 0, editAgeDays: 400, rows: 15, rowAgeDays: 365 },
} as const;
export type Mode = keyof typeof MODES;

/** The shared cases, plus one only a queue run may use. */
export const CLOUD_CASES = { ...REVIEW_CASES, not_incident: "No eligible incident" } as const;
export type CloudCase = keyof typeof CLOUD_CASES;

export type Row = Record<string, any>;
export type RecordDoc = Record<string, any>;

const since = (mode: Mode) => new Date(Date.now() - MODES[mode].rowAgeDays * 86_400_000);
const DUPLICATE_ROWS = { kind: "duplicate" };
/** Marks a pair the finder queued. Its records can be too old for any other run to merge. */
export const PAIR_FINDER = "pair_finder";
const NOT_FINDER = { "sourceEvidence.classification": { $ne: PAIR_FINDER } };
const STORED_PAIRS = { kind: "duplicate", "sourceEvidence.candidateId": { $gt: "" } };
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

/** Every article a row cites. A quote that closes it must come from one of these. */
export function rowUrls(row: Row): string[] {
  return [row.sourceUrl, ...(row.candidates || []).flatMap((c: Row) => (c.sources || []).map((s: Row) => s.url))].filter(Boolean);
}

export const isStoredPair = (row: Row) => Boolean(row.sourceEvidence?.candidateId);

/** Why the cloud scan may not close this row, or null when it may. */
export function rowProblem(row: Row | null, mode: Mode): string | null {
  if (!row) return "row not found";
  if (row.status !== "pending") return `row is already ${row.status}`;
  if (mode === "confirm" && !isStoredPair(row)) return "a confirmation run only settles stored pairs";
  if (mode !== "queue" && row.kind !== "duplicate" && !(row.kind === "extraction" && row.reason === MODEL_UNAVAILABLE_REASON)) {
    return `not a row the cloud scan may close (${row.kind}); it is left for a queue run`;
  }
  if (new Date(row.createdAt) < since(mode)) return `row is older than ${MODES[mode].rowAgeDays} days`;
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
  if (lead?.location && !locationsCanAgree(lead.location, record.location || {})) {
    const place = (at: Row) => `${at?.town || "Unknown"}, ${at?.lga || "Unknown"}`;
    return `the lead (${clip(place(lead.location), 120)}) and the record (${clip(place(record.location), 120)}) name a different settlement or LGA; leave both`;
  }
  return null;
}

/**
 * An unreadable article cannot be quoted, so its row is matched by what the feed
 * gave: the state, and a publication date from the event day to 10 days after.
 */
export function unreadCoverProblem(row: Row, record: RecordDoc | null): string | null {
  if (!record || record._deleted) return "the record is missing or deleted";
  if (!row.state || row.state !== record.location?.state) return `the row is in ${clip(row.state, 40) || "no known state"}, the record in ${record.location?.state}`;
  const lag = new Date(row.publishedAt).getTime() - new Date(record.dateRange?.end || record.date).getTime();
  if (!row.publishedAt || !(lag >= -86_400_000 && lag <= 10 * 86_400_000)) return "the row's publication date does not fit the record's event date";
  return null;
}

export const loadRow = (id: string) => IncidentReview.collection.findOne({ _id: oid(id) }) as Promise<Row | null>;

/** Whether these two records are waiting in the queue as a pair to compare. */
export async function isQueuedPair(a: string, b: string): Promise<boolean> {
  return Boolean(await IncidentReview.collection.findOne({ status: "pending", ...DUPLICATE_ROWS, $or: [
    { "sourceEvidence.existingId": a, "sourceEvidence.candidateId": b },
    { "sourceEvidence.existingId": b, "sourceEvidence.candidateId": a },
  ] }));
}

/** Compare-and-set: a row someone decided meanwhile is left as it is. */
export async function closeRow(id: string, how: { status: "resolved" | "dismissed"; case: CloudCase; note: string; record?: string; by: string }): Promise<boolean> {
  const now = new Date();
  const target = how.record ? ` [record ${how.record}]` : "";
  const result = await IncidentReview.collection.updateOne({ _id: oid(id), status: "pending" }, { $set: {
    status: how.status, reviewedAt: now, reviewedBy: how.by, retryable: false, nextRetryAt: null, updatedAt: now,
    dispositionNote: `${CLOUD_CASES[how.case]}: ${how.note}${target}`.slice(0, 2000),
  } });
  return result.modifiedCount === 1;
}

/** Marks a row the scan read and could not decide, so unread rows get the next places. */
export async function leaveRow(id: string, mode: Mode): Promise<boolean> {
  const result = await IncidentReview.collection.updateOne(
    { _id: oid(id), status: "pending", ...(mode === "queue" ? {} : { $or: [DUPLICATE_ROWS, MODEL_ROWS] }) },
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
  const type = pair ? "stored_pair" : row.kind === "duplicate" ? "held_lead"
    : row.kind === "extraction" ? (row.reason === MODEL_UNAVAILABLE_REASON ? "model_unavailable" : "unverified") : row.kind;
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
    state: clip(row.state, 40),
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
export async function queuedRows(mode: Mode) {
  const cap = MODES[mode].rows;
  const projection = {
    kind: 1, reason: 1, state: 1, sourceUrl: 1, publisher: 1, title: 1, publishedAt: 1, createdAt: 1, cloudCheckedAt: 1,
    "sourceEvidence.existingId": 1, "sourceEvidence.candidateId": 1,
    "candidates.date": 1, "candidates.datePrecision": 1, "candidates.location.state": 1, "candidates.location.lga": 1,
    "candidates.location.town": 1, "candidates.casualties": 1, "candidates.group": 1,
  };
  const pick = (kind: Record<string, unknown>) => {
    const filter = { status: "pending", createdAt: { $gte: since(mode) }, ...kind };
    return Promise.all([
      // A row never looked at has no cloudCheckedAt, which sorts first.
      IncidentReview.collection.find(filter, { projection }).sort({ cloudCheckedAt: 1, createdAt: -1 }).limit(cap).toArray(),
      IncidentReview.collection.countDocuments(filter),
    ]);
  };
  const answer = (rows: ReturnType<typeof publicRow>[], reviewBacklog: Record<string, number>) => ({
    reviews: rows,
    reviewBacklog,
    recordIds: [...new Set(rows.flatMap((row) => [row.existingId, ...(row.pair || [])].filter(isId)))],
  });
  if (mode === "queue") {
    // Everything the daily and weekly runs cannot take.
    const [rows, total] = await pick({ ...NOT_FINDER, $nor: [DUPLICATE_ROWS, MODEL_ROWS].map((kind) => ({ ...kind, createdAt: { $gte: since("daily") } })) });
    return answer(rows.map(publicRow), { queue: total });
  }
  if (mode === "confirm") {
    const [rows, total] = await pick(STORED_PAIRS);
    return answer(rows.map(publicRow), { storedPairs: total });
  }
  const [[duplicates, duplicateTotal], [unread, unreadTotal]] = await Promise.all([pick({ ...DUPLICATE_ROWS, ...NOT_FINDER }), pick(MODEL_ROWS)]);
  const half = cap / 2;
  const takeDuplicates = Math.min(duplicates.length, Math.max(half, cap - unread.length));
  const rows = [...duplicates.slice(0, takeDuplicates), ...unread.slice(0, cap - takeDuplicates)].map(publicRow);
  return answer(rows, { duplicate: duplicateTotal, modelUnavailable: unreadTotal });
}
