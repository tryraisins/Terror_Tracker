/**
 * The confirmation run and the duplicate pair finder, used only by apply.ts.
 *
 * Most stored records are `unconfirmed` or `developing`, and the other runs only
 * edit recent ones, so a report that later settled the toll or the place was never
 * attached. A confirmation run takes a few of them a day. It edits old records
 * with nobody watching, so it is held to more than the other runs are.
 */

import mongoose from "mongoose";
import { isUnknownPlace, locationsCanAgree, normalizePlaceTokens, placeKey, placesPlausiblySame, sameLga } from "../../src/lib/location-identity";
import { CASUALTY_FIELDS } from "../../src/lib/incident-uncertainty";
import Attack from "../../src/lib/models/Attack";
import IncidentReview, { createIncidentReviewKey, normalizeIncidentReviewSourceUrl } from "../../src/lib/models/IncidentReview";
import { countQuoteSupports, textNamesPlace, type TollCategory } from "../../src/lib/quote-grounding";
import { normalizeSourceUrl } from "../../src/lib/search-led-discovery";
import { MODES, PAIR_FINDER, type RecordDoc } from "./reviews";

const DAY = 86_400_000;
export const CONFIRM_RECORDS = 40;
/** The daily run searches the first four days itself. */
const SETTLE_DAYS = 4;
const RECHECK_DAYS = 30;
/** An older event is looked at once: news about it has stopped. */
const RECHECK_UNTIL_DAYS = 180;
const MAX_DATE_MOVE_DAYS = 7;

const startOf = (doc: RecordDoc) => new Date(doc.dateRange?.start || doc.date).getTime();
const ago = (days: number) => new Date(Date.now() - days * DAY);

/** What a further report could settle, so the run knows what to look for. */
function gapsIn(doc: RecordDoc): string[] {
  const gaps: string[] = [];
  if ((doc.sources || []).length < 2) gaps.push("one source");
  if (isUnknownPlace(doc.location?.town)) gaps.push("no settlement");
  if (isUnknownPlace(doc.location?.lga)) gaps.push("no LGA");
  if (CASUALTY_FIELDS.every((field) => !doc.casualties?.[field])) gaps.push("no toll");
  if (doc.datePrecision && doc.datePrecision !== "exact_day") gaps.push("date not exact");
  return gaps;
}

/** Records for one run: never looked at first, then the longest unseen, newest event first. */
export async function recordsToConfirm(projection: Record<string, 1>) {
  const filter = {
    _deleted: { $ne: true },
    status: { $ne: "confirmed" },
    date: { $gte: ago(MODES.confirm.editAgeDays), $lte: ago(SETTLE_DAYS) },
    $or: [{ confirmCheckedAt: null }, { confirmCheckedAt: { $lt: ago(RECHECK_DAYS) }, date: { $gte: ago(RECHECK_UNTIL_DAYS) } }],
  };
  const [docs, waiting] = await Promise.all([
    Attack.collection.find(filter, { projection: { ...projection, confirmCheckedAt: 1 } }).sort({ confirmCheckedAt: 1, date: -1 }).limit(CONFIRM_RECORDS).toArray(),
    Attack.collection.countDocuments(filter),
  ]);
  return { records: docs.map((doc) => ({ ...doc, gaps: gapsIn(doc) })), waiting };
}

export async function markChecked(ids: string[]): Promise<number> {
  const result = await Attack.collection.updateMany({ _id: { $in: ids.map((id) => new mongoose.Types.ObjectId(id)) } }, { $set: { confirmCheckedAt: new Date() } });
  return result.matchedCount;
}

export type ProvenQuote = { url: string; quote: string; page: string };
type Update = { set: Record<string, any>; addSources: Array<{ url: string; publishedAt?: string }> };

/** Whether an article (lower case, single spaced) names the record's settlement or LGA, or its state when neither is known. */
function namesPlace(page: string, location: RecordDoc): boolean {
  const known = [location?.town, location?.lga].filter((place) => !isUnknownPlace(place)) as string[];
  const names = known.length ? known : [String(location?.state || "")];
  const joined = page.replace(/ /g, "");
  return names.flatMap((name) => [name, ...name.split(/[,/()–-]/)]).some((name) => {
    const words = name.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, " ").trim();
    // A name made only of generic words ("Town", "Community") identifies nothing.
    if (!normalizePlaceTokens(name).length) return false;
    // "Dan Gulbi" is also written "Dangulbi". Short names need the word itself.
    return textNamesPlace(page, words) || (placeKey(name).length >= 7 && joined.includes(placeKey(name)));
  });
}

const OFFICIAL = /\b(?:police|army|military|troops|navy|air force|defence|dss|state services|nscdc|civil defence|ppro|commissioner|commandant|governor|(?<!local )government|senator|minister|council chair\w*|local government chair\w*|nema|sema|emergency management|amotekun)\b/i;
const STATES_IT = /\b(?:confirm\w*|said|says|stated|told|announced|disclosed|revealed|statement|according to)\b/i;
const DENIES_IT = /\b(?:not|yet to|unable|declined|denied|unconfirmed|unreachable|no official|never)\b|n['’]t\b/i;
/** "A military source confirmed" is nobody on the record. */
const UNNAMED = /\b(?:sources?|anonym\w*|condition of|pleaded|not authori[sz]ed)\b/i;

/** Whether a sentence shows an authority vouching for the event, rather than being asked about it or quoted unnamed. */
export const isOfficialConfirmation = (quote: string) => OFFICIAL.test(quote) && STATES_IT.test(quote) && !DENIES_IT.test(quote) && !UNNAMED.test(quote);

/** Why a confirmation run may not make this update, or null. */
export function confirmUpdateProblem(doc: RecordDoc, entry: Update, proven: ProvenQuote[]): string | null {
  const { set } = entry;
  if (doc.status === "confirmed") return "the record is already confirmed; a confirmation run leaves it alone";
  const elsewhere = proven.find((item) => !namesPlace(item.page, doc.location));
  if (elsewhere) return `the article at ${new URL(elsewhere.url).hostname} does not name the record's settlement or LGA`;
  if (set.location && (set.location.state !== doc.location?.state || !locationsCanAgree(set.location, doc.location))) {
    return "the new place is a different one, not a more precise one; report it instead";
  }
  if (set.date && Math.abs(new Date(set.date).getTime() - new Date(doc.date).getTime()) > MAX_DATE_MOVE_DAYS * DAY) {
    return `the date would move more than ${MAX_DATE_MOVE_DAYS} days; report it instead`;
  }
  const start = set.date ? Math.min(new Date(set.date).getTime(), new Date(set.dateRange?.start || set.date).getTime()) : startOf(doc);
  for (const source of entry.addSources) {
    const published = new Date(source.publishedAt || "").getTime();
    if (Number.isNaN(published)) return `give publishedAt for ${source.url}`;
    if (published < start - DAY) return `${source.url} was published before the event`;
  }
  if (set.status === "confirmed" && !proven.some((item) => isOfficialConfirmation(item.quote))) {
    return "\"confirmed\" needs a quote in which an official or a security agency states it";
  }
  for (const field of CASUALTY_FIELDS) {
    const value = set.casualties?.[field];
    if (value == null || value === doc.casualties?.[field]) continue;
    const victims: TollCategory = field === "kidnapped" ? "abducted" : field;
    if (!proven.some((item) => countQuoteSupports(item.quote, value, victims))) return `no quote states ${value} ${field}`;
  }
  return null;
}

/**
 * Why two records deserve a comparison, or null. The further apart the dates, the
 * more it takes: a town attacked again weeks later is common, one attack
 * recorded under two dates is not. It never says they are one event.
 */
export function pairReason(a: RecordDoc, b: RecordDoc): string | null {
  if (a.location?.state !== b.location?.state) return null;
  const days = Math.abs(new Date(a.date).getTime() - new Date(b.date).getTime()) / DAY;
  if (!(days <= 45) || !locationsCanAgree(a.location, b.location)) return null;
  const urls = new Set((a.sources || []).map((item: RecordDoc) => normalizeSourceUrl(item.url)));
  const shared = (b.sources || []).some((item: RecordDoc) => urls.has(normalizeSourceUrl(item.url)));
  const town = placesPlausiblySame(a.location.town, b.location.town);
  const toll = (["killed", "injured", "kidnapped"] as const).some((field) => a.casualties?.[field] > 2 && a.casualties[field] === b.casualties?.[field]);
  const near = days <= 3 && sameLga(a.location.lga, b.location.lga);
  const enough = days <= 7 ? town || shared || toll || near : shared || (town && toll);
  if (!enough) return null;
  const signals = [town && "same settlement", near && !town && "same LGA", shared && "shared source", toll && "same toll"].filter(Boolean);
  return `Records ${Math.round(days)} day(s) apart: ${signals.join(", ")}.`;
}

/** Queues stored pairs nobody has compared yet. A pair with a row, open or decided, is never queued again. */
export async function queueSuspectPairs(): Promise<number> {
  const docs = await Attack.collection.find({ _deleted: { $ne: true }, date: { $gte: ago(MODES.confirm.editAgeDays) }, datePrecision: { $ne: "unknown" } }, {
    projection: { title: 1, date: 1, location: 1, casualties: 1, "sources.url": 1, "sources.publisher": 1 },
  }).sort({ date: 1, _id: 1 }).toArray() as RecordDoc[];
  const rows = await IncidentReview.collection.find({ kind: "duplicate", "sourceEvidence.candidateId": { $gt: "" } }, {
    projection: { "sourceEvidence.existingId": 1, "sourceEvidence.candidateId": 1 },
  }).toArray();
  const keyOf = (x: unknown, y: unknown) => [String(x), String(y)].sort().join("/");
  const known = new Set(rows.map((row) => keyOf(row.sourceEvidence.existingId, row.sourceEvidence.candidateId)));
  let queued = 0;
  for (const [index, older] of docs.entries()) {
    for (const newer of docs.slice(index + 1)) {
      if (newer.date.getTime() - older.date.getTime() > 45 * DAY) break;
      const key = keyOf(older._id, newer._id);
      const reason = known.has(key) ? null : pairReason(older, newer);
      const url = newer.sources?.[0]?.url || older.sources?.[0]?.url;
      if (!reason || !url) continue;
      const sourceUrl = normalizeIncidentReviewSourceUrl(url);
      const now = new Date();
      const reviewKey = createIncidentReviewKey({ sourceUrl, kind: "duplicate", reason: `Stored event pair ${key}` });
      const result = await IncidentReview.updateOne({ reviewKey }, { $setOnInsert: {
        sourceUrl, kind: "duplicate", status: "pending", reason, title: String(newer.title).slice(0, 500),
        publisher: String(newer.sources?.[0]?.publisher || "").slice(0, 200), state: newer.location.state, lastSeenAt: now,
        sourceEvidence: { existingId: String(older._id), candidateId: String(newer._id), classification: PAIR_FINDER },
        candidates: [], attempts: 0, retryable: false, nextRetryAt: null,
      } }, { upsert: true, runValidators: true });
      queued += result.upsertedCount;
    }
  }
  return queued;
}
