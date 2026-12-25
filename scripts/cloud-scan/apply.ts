/**
 * The only path by which the unattended Claude cloud scan reaches the database.
 * It runs in GitHub Actions (.github/workflows/cloud-scan.yml), which holds
 * MONGODB_URI; the cloud session never does.
 *
 *   npx tsx scripts/cloud-scan/apply.ts export --out snapshot.json [--request request.json]
 *   npx tsx scripts/cloud-scan/apply.ts apply --input changes.json --result result.json [--apply]
 *
 * It also closes rows of the review queue (reviews.ts). The request and the change
 * file name a mode, daily, weekly, queue or confirm, which sets how far back a run reaches.
 *
 * Nobody reviews a change before it lands and the cloud session reads untrusted
 * web pages, so every change is checked here: each needs a quote that this
 * process finds again in the cited article, only recent records can be changed,
 * removals are capped and always soft, and snapshots are written first.
 */

import { config } from "dotenv";
config({ path: ".env.local", quiet: true });
// The cloud session is the judge. No model is called from this process.
process.env.DEEPSEEK_DUPLICATE_CHECK_ENABLED = "false";

import { spawnSync } from "node:child_process";
import fs from "node:fs";
import path from "node:path";
import mongoose from "mongoose";
import { z } from "zod";
import Attack from "../../src/lib/models/Attack";
import ScanRun from "../../src/lib/models/ScanRun";
import { assertActiveAttackDateIntegrity, parseIncidentDate } from "../../src/lib/attack-data-integrity";
import { normalizeIncidentDate } from "../../src/lib/incident-date";
import { CASUALTY_PRECISION_VALUES, LOCATION_PRECISION_VALUES } from "../../src/lib/incident-uncertainty";
import { screenIncidentCandidate } from "../../src/lib/incident-scope";
import { locationsCanAgree, placesPlausiblySame } from "../../src/lib/location-identity";
import { normalizeForQuote } from "../../src/lib/quote-grounding";
import { sweepIncidentReviews } from "../../src/lib/incident-review";
import { VALID_STATE_NAMES } from "../../src/lib/normalize-state";
import { hashFor, ingestSearchLedAttacks, normalizeSourceUrl, readArticle } from "../../src/lib/search-led-discovery";
import { CONFIRM_RECORDS, confirmUpdateProblem, markChecked, queueSuspectPairs, recordsToConfirm } from "./confirm";
import { CLOUD_CASES, closeRow, coverProblem, isQueuedPair, isStoredPair, leaveRow, loadRow, MODES, queuedRows, redact, rowProblem, rowUrls, snapshotRows, unreadCoverProblem, type CloudCase, type Mode, type Row } from "./reviews";

const ACTOR = "claude-cloud-scan";
const DAY = 86_400_000;
const CAPS = { delete: 10, absorb: 15, update: 40, add: 100 };
/** A run closes at most as many rows as it was offered. */
const capsFor = (mode: Mode) => ({ ...CAPS, close: MODES[mode].rows });
const modeName = z.enum(Object.keys(MODES) as [Mode, ...Mode[]]);

const STATES = [...VALID_STATE_NAMES] as string[];
const id = z.string().regex(/^[a-f0-9]{24}$/);
const httpUrl = z.url({ protocol: /^https?$/ });
const reason = z.string().trim().min(10).max(300);
const quotes = z.array(z.strictObject({ url: httpUrl, quote: z.string().min(30).max(600) })).min(1).max(20);
const source = z.strictObject({ url: httpUrl, title: z.string().max(500).default(""), publisher: z.string().max(200).default(""), publishedAt: z.string().optional() });
const count = z.number().int().min(0).max(100_000).nullable();
const casualtyNote = z.strictObject({
  precision: z.enum(CASUALTY_PRECISION_VALUES), min: count.optional(), max: count.optional(), estimate: count.optional(),
  sourceText: z.string().max(300).optional(), note: z.string().max(500).optional(),
});
const casualtyMeta = z.strictObject({ killed: casualtyNote, injured: casualtyNote, kidnapped: casualtyNote, displaced: casualtyNote }).partial();
const location = z.strictObject({
  state: z.enum(STATES as [string, ...string[]]), lga: z.string().min(1).max(120), town: z.string().min(1).max(200),
  precision: z.enum(LOCATION_PRECISION_VALUES).optional(), notes: z.string().max(500).optional(),
});
const dateFields = {
  date: z.string(),
  datePrecision: z.enum(["exact_day", "date_range", "month_only"]),
  dateRange: z.strictObject({ start: z.string().nullable(), end: z.string().nullable() }),
  dateEvidence: z.string().max(1000),
};
const status = z.enum(["confirmed", "unconfirmed", "developing"]);
const candidate = z.strictObject({
  title: z.string().trim().min(10).max(500),
  description: z.string().trim().min(10).max(5000),
  date: dateFields.date,
  datePrecision: dateFields.datePrecision.default("exact_day"),
  dateRange: dateFields.dateRange.optional(),
  dateEvidence: dateFields.dateEvidence.optional(),
  location,
  group: z.string().trim().min(1).max(200),
  casualties: z.strictObject({ killed: count, injured: count, kidnapped: count, displaced: count }),
  casualtyMeta: casualtyMeta.optional(),
  sources: z.array(source).min(1).max(20),
  civilianCasualties: z.boolean().default(true),
  status: status.default("developing"),
  tags: z.array(z.string().max(60)).max(20).default([]),
});
const changeFile = z.strictObject({
  generatedAt: z.iso.datetime(),
  mode: modeName.default("daily"),
  statesSearched: z.array(z.string()).default([]),
  delete: z.array(z.strictObject({ id, reason, quotes })).default([]),
  merge: z.array(z.strictObject({ keep: id, absorb: z.array(id).min(1).max(20), reason, quotes })).default([]),
  update: z.array(z.strictObject({
    id, reason, quotes,
    set: z.strictObject({
      title: candidate.shape.title, description: candidate.shape.description, date: dateFields.date,
      datePrecision: dateFields.datePrecision, dateRange: dateFields.dateRange.nullable(), dateEvidence: dateFields.dateEvidence,
      location, group: candidate.shape.group, casualties: candidate.shape.casualties.partial(), casualtyMeta,
      status, tags: z.array(z.string().max(60)).max(20),
    }).partial().default({}),
    addSources: z.array(source).max(20).default([]),
  })).default([]),
  add: z.array(z.strictObject({ candidate, quotes, distinctFrom: z.array(id).default([]), row: id.optional() })).default([]),
  reviews: z.array(z.strictObject({
    row: id, case: z.enum(Object.keys(CLOUD_CASES) as [CloudCase, ...CloudCase[]]), record: id.optional(),
    note: z.string().trim().min(20).max(500), quotes,
  })).default([]),
  leave: z.array(id).default([]),
  checked: z.array(id).max(CONFIRM_RECORDS).default([]),
});

type Quote = z.infer<typeof quotes>[number];
type Doc = Record<string, any>;

const arg = (name: string): string | undefined => {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
};
const normalized = (text: string) => text.toLowerCase().replace(/&#\d+;|&\w+;/g, " ").replace(/[^\p{L}\p{N}]/gu, "");
const writeJson = (file: string, value: unknown) => {
  fs.mkdirSync(path.dirname(path.resolve(file)), { recursive: true });
  fs.writeFileSync(file, JSON.stringify(value, null, 2));
};
const recordedAt = (doc: Doc): number => new Date(doc.dateRange?.end || doc.date).getTime();
const urlKeys = (sources: Array<{ url: string }> = []) => new Set(sources.map((item) => normalizeSourceUrl(item.url)));
const rowKeys = (row: Row) => urlKeys(rowUrls(row).map((url) => ({ url })));

type Page = { text: string | null; words: string; error: string };
const pages = new Map<string, Promise<Page>>();
function readPage(url: string): Promise<Page> {
  let page = pages.get(url);
  if (!page) {
    page = readArticle(url).then(
      ({ article, error }) => ({ text: article && normalized(article.text), words: normalizeForQuote(article?.text || ""), error }),
      (error) => ({ text: null, words: "", error: String(error) }),
    );
    pages.set(url, page);
  }
  return page;
}

/** What went wrong with each quote, so the run knows whether to resend it or correct it. */
async function quoteProblems(list: Quote[]): Promise<string> {
  const problems = new Set<string>();
  for (const { url, quote } of list) {
    const host = URL.canParse(url) ? new URL(url).hostname : url;
    const page = await readPage(url);
    if (page.text === null) problems.add(`could not open ${host} (${page.error})`);
    else if (!page.text.includes(normalized(quote))) problems.add(`the quote is not in the text of ${host}`);
  }
  return problems.size ? `: ${[...problems].join("; ")}` : "";
}

/** Normalized URLs, among the allowed ones, whose quote is really in the article. */
async function verifiedUrls(list: Quote[], allowed: Set<string>): Promise<Set<string>> {
  const found = new Set<string>();
  for (const item of list) {
    const key = normalizeSourceUrl(item.url);
    if (!allowed.has(key)) continue;
    const wanted = normalized(item.quote);
    if (wanted.length >= 25 && (await readPage(item.url)).text?.includes(wanted)) found.add(key);
  }
  return found;
}

/** The quotes that are really in their articles, with the article's words. */
async function provenQuotes(list: Quote[]) {
  const pagesRead = await Promise.all(list.map((item) => readPage(item.url)));
  return list.flatMap((item, index) => pagesRead[index].text?.includes(normalized(item.quote)) ? [{ ...item, page: pagesRead[index].words }] : []);
}

/** The mode a request asks for. Anything unreadable or unknown gets the narrowest. */
function requestedMode(file: string | undefined): Mode {
  try {
    if (!file || !fs.lstatSync(file).isFile()) return "daily";
    return modeName.catch("daily").parse(JSON.parse(fs.readFileSync(file, "utf8"))?.mode);
  } catch {
    return "daily";
  }
}

async function exportSnapshot(out: string, mode: Mode) {
  const { lookbackHours, addAgeDays, editAgeDays, rows } = MODES[mode];
  const since = new Date(Date.now() - editAgeDays * DAY);
  const recent = { $or: [{ date: { $gte: since } }, { "dateRange.end": { $gte: since } }] };
  const collection = Attack.collection;
  const sources = { "sources.url": 1, "sources.title": 1, "sources.publisher": 1 };
  const fields = { title: 1, description: 1, date: 1, datePrecision: 1, dateRange: 1, location: 1, group: 1, casualties: 1, status: 1, tags: 1, ...sources } as const;
  if (mode === "confirm") return exportConfirmation(out, fields);
  const active = await collection.find({ ...recent, _deleted: { $ne: true } }, { projection: fields }).sort({ date: -1 }).toArray();
  // Removed records are listed so the scan does not add them back. The branch is
  // public, so the audit fields (why and by whom) stay in the database.
  const removed = await collection.find({ ...recent, _deleted: true }, { projection: { title: 1, date: 1, location: 1, ...sources } }).toArray();
  const { reviews, reviewBacklog, recordIds } = await queuedRows(mode);
  const listed = new Set([...active, ...removed].map((doc) => String(doc._id)));
  // Records a queued row points at that fall outside the two lists above.
  const reviewRecords = await collection.find({ _id: { $in: recordIds.filter((value) => !listed.has(value)).map((value) => new mongoose.Types.ObjectId(value)) } }, {
    projection: { title: 1, date: 1, "location.state": 1, "location.lga": 1, "location.town": 1, casualties: 1, _deleted: 1, ...sources },
  }).toArray();
  writeJson(out, { exportedAt: new Date().toISOString(), mode, states: STATES, windowHours: lookbackHours, editableSince: since.toISOString(), limits: { ...capsFor(mode), maxAddAgeDays: addAgeDays, reviewRows: rows }, active, removed, reviews, reviewRecords, reviewBacklog });
  console.log(`Exported ${active.length} active and ${removed.length} removed records and ${reviews.length} queued rows to ${out}`);
}

/** A confirmation run gets a few whole records, its pairs, and one line on every other record. */
async function exportConfirmation(out: string, fields: Record<string, 1>) {
  const { records, waiting } = await recordsToConfirm(fields);
  const { reviews, reviewBacklog, recordIds } = await queuedRows("confirm");
  const reviewRecords = await Attack.collection.find({ _id: { $in: recordIds.map((value) => new mongoose.Types.ObjectId(value)) } }, { projection: { ...fields, _deleted: 1 } }).toArray();
  const all = await Attack.collection.find({ _deleted: { $ne: true } }, { projection: { title: 1, date: 1, location: 1, "casualties.killed": 1 } }).sort({ date: -1 }).toArray();
  const index = all.map((doc) => [String(doc._id), new Date(doc.date).toISOString().slice(0, 10), doc.location?.state, doc.location?.lga, doc.location?.town, doc.casualties?.killed ?? null, doc.title].join(" | "));
  writeJson(out, { exportedAt: new Date().toISOString(), mode: "confirm", limits: { ...capsFor("confirm"), delete: 0, add: 0 }, confirm: records, reviews, reviewRecords, reviewBacklog: { ...reviewBacklog, unconfirmed: waiting }, index });
  console.log(`Exported ${records.length} of ${waiting} records to confirm and ${reviews.length} pairs to ${out}`);
}

/** Runs the guarded merge tool for one entry, so a bad entry cannot block the rest. */
function runMergeTool(entry: Record<string, unknown>, artifacts: string, label: string): string | null {
  const pairsFile = path.join(artifacts, `${label}.json`);
  writeJson(pairsFile, [entry]);
  const run = spawnSync(process.execPath, [...process.execArgv, path.join(__dirname, "..", "merge-incidents.ts"),
    "--pairs", pairsFile, "--apply", "--artifacts", path.join(artifacts, label)], { encoding: "utf8", env: process.env });
  fs.writeFileSync(path.join(artifacts, `${label}.log`), `${run.stdout}\n${run.stderr}`);
  return run.status === 0 ? null : `merge tool failed: ${`${run.stderr}${run.stdout}`.trim().slice(-400)}`;
}

async function applyChanges(input: string, resultFile: string, artifacts: string, write: boolean) {
  // Parse everything before touching anything. A symlink could point the parser,
  // and so its error message, at something outside the change file.
  if (!fs.lstatSync(input).isFile()) throw new Error("the change file must be a regular file");
  let changes: z.infer<typeof changeFile>;
  try {
    changes = changeFile.parse(JSON.parse(fs.readFileSync(input, "utf8")));
  } catch (error) {
    const detail = error instanceof z.ZodError ? z.prettifyError(error) : "the change file is not valid JSON";
    writeJson(resultFile, { finishedAt: new Date().toISOString(), errors: 1, error: detail.slice(0, 2000) });
    throw new Error(`Rejected change file: ${detail}`);
  }
  fs.mkdirSync(artifacts, { recursive: true });
  const mode = changes.mode;
  const { lookbackHours, addAgeDays, editAgeDays, rows: rowCap } = MODES[mode];
  const caps = capsFor(mode);
  const editable = (doc: Doc) => recordedAt(doc) >= Date.now() - editAgeDays * DAY;
  const collection = Attack.collection;
  const oid = (value: string) => new mongoose.Types.ObjectId(value);
  const load = (value: string) => collection.findOne({ _id: oid(value) }) as Promise<Doc | null>;
  if (write) await assertActiveAttackDateIntegrity("Cloud scan preflight");

  const rowIds = [...new Set([...changes.reviews.map((e) => e.row), ...changes.add.flatMap((e) => e.row ?? []), ...changes.leave])];
  writeJson(path.join(artifacts, "reviews-before.json"), await snapshotRows(rowIds));
  const referenced = [...changes.delete.map((e) => e.id), ...changes.update.map((e) => e.id), ...changes.merge.flatMap((e) => [e.keep, ...e.absorb])];
  writeJson(path.join(artifacts, "before.json"), await collection.find({ _id: { $in: referenced.map(oid) } }).toArray());
  const activeBefore = await collection.countDocuments({ _deleted: { $ne: true } });

  const applied = { deleted: [] as string[], merged: [] as Array<{ keep: string; absorbed: string[] }>, updated: [] as string[], added: [] as Array<{ id: string; title: string }>, matched: [] as string[], closed: [] as Array<{ row: string; case: CloudCase; record?: string }>, left: [] as string[] };
  const skipped: Array<Record<string, unknown>> = [];
  let errors = 0;
  const skip = (op: string, subject: Record<string, unknown>, why: string) => skipped.push({ op, ...subject, reason: why });
  const attempt = async (op: string, subject: Record<string, unknown>, run: () => Promise<void>) => {
    try {
      await run();
    } catch (error) {
      errors++;
      console.error(`${op} failed:`, error);
      skip(op, subject, redact(`error: ${error instanceof Error ? error.message : String(error)}`).slice(0, 600));
    }
  };

  const finishRow = async (row: string, how: { status: "resolved" | "dismissed"; case: CloudCase; note: string; record?: string }) => {
    if (applied.closed.some((done) => done.row === row)) return skip("close", { row }, "already closed in this run");
    if (applied.closed.length >= caps.close) return skip("close", { row }, `over the ${caps.close} closures per run limit`);
    if (write && !(await closeRow(row, { ...how, by: ACTOR }))) return skip("close", { row }, "row is no longer pending");
    applied.closed.push({ row, case: how.case, record: how.record });
  };

  /**
   * Closes the row an add came from, once that add is in the database. `addedId`
   * is null when ingest matched the add to a record that was already there.
   */
  const closeFromAdd = async (rowId: string, incident: z.infer<typeof candidate>, addedId: string | null) => {
    const subject = { row: rowId };
    const row = await loadRow(rowId);
    const problem = rowProblem(row, mode) ?? (isStoredPair(row!) ? "a stored pair is closed by a merge or a distinct_events entry" : null);
    if (problem) return skip("close", subject, problem);
    const cited = rowKeys(row!);
    // An unreadable article cannot be a verified source, so its row goes by unreadCoverProblem.
    const citesRow = incident.sources.some((item) => cited.has(normalizeSourceUrl(item.url)));
    const cover = !citesRow && row!.kind === "fetch" ? unreadCoverProblem : coverProblem;
    if (!citesRow && row!.kind !== "fetch") return skip("close", subject, "the added record does not cite this row's article");
    let record: Doc | null = addedId ? await load(addedId) : null;
    if (!write) record = { ...incident, date: normalizeIncidentDate(incident)!.date };
    else if (addedId === null) {
      const matches = (await collection.find({ _deleted: { $ne: true }, "location.state": incident.location.state, "sources.url": { $in: incident.sources.map((item) => item.url) } }).toArray() as Doc[])
        .filter((doc) => !cover(row!, doc));
      if (matches.length !== 1) return skip("close", subject, "the add matched a stored record that could not be identified; send a reviews entry naming it");
      record = matches[0];
    }
    const mismatch = cover(row!, record);
    if (mismatch) return skip("close", subject, mismatch);
    const added = addedId !== null;
    await finishRow(rowId, {
      status: added ? "resolved" : "dismissed", case: added ? "promoted" : "same_event", record: record?._id ? String(record._id) : undefined,
      note: added ? "The cloud scan added this event after reading the article." : "The cloud scan's add matched a stored record.",
    });
  };

  for (const entry of changes.delete) {
    await attempt("delete", { id: entry.id }, async () => {
      if (mode === "confirm") return void skip("delete", { id: entry.id }, "a confirmation run does not remove records; report it instead");
      const doc = await load(entry.id);
      if (!doc) return void skip("delete", { id: entry.id }, "record not found");
      if (doc._deleted) return void skip("delete", { id: entry.id }, "already removed");
      if (!editable(doc)) return void skip("delete", { id: entry.id }, `older than the ${editAgeDays}-day edit window`);
      if (!(await verifiedUrls(entry.quotes, urlKeys(doc.sources))).size) return void skip("delete", { id: entry.id }, `no quote could be verified in the record's own sources${await quoteProblems(entry.quotes)}`);
      if (applied.deleted.length >= caps.delete) return void skip("delete", { id: entry.id }, `over the ${caps.delete} removals per run limit`);
      if (write) {
        await collection.updateOne({ _id: doc._id, _deleted: { $ne: true } }, { $set: { _deleted: true, _deletedReason: entry.reason, _deletedAt: new Date(), _deletedBy: ACTOR, updatedAt: new Date() } });
      }
      applied.deleted.push(entry.id);
    });
  }

  let absorbedCount = 0;
  for (const [index, entry] of changes.merge.entries()) {
    const subject = { keep: entry.keep, absorb: entry.absorb };
    await attempt("merge", subject, async () => {
      const keep = await load(entry.keep);
      const absorbed = await Promise.all(entry.absorb.map(load));
      if (!keep || keep._deleted || absorbed.some((doc) => !doc)) return void skip("merge", subject, "a record is missing or already removed");
      if (entry.absorb.includes(entry.keep)) return void skip("merge", subject, "a record cannot absorb itself");
      const pending = (absorbed as Doc[]).filter((doc) => !doc._deleted);
      if (!pending.length) return void skip("merge", subject, "already merged or removed");
      if (pending.length !== absorbed.length) return void skip("merge", subject, "a record to absorb was already removed");
      if (![keep, ...pending].every(editable)) return void skip("merge", subject, `older than the ${editAgeDays}-day edit window`);
      if (pending.some((doc) => doc.location.state !== keep.location.state || Math.abs(recordedAt(doc) - recordedAt(keep)) > 7 * DAY)) {
        return void skip("merge", subject, "records differ in state or are more than 7 days apart");
      }
      if (pending.some((doc) => !locationsCanAgree(keep.location || {}, doc.location || {}))) {
        return void skip("merge", subject, "the records name a different settlement or LGA; leave both");
      }
      for (const doc of pending) {
        if (!(await verifiedUrls(entry.quotes, urlKeys(doc.sources))).size) return void skip("merge", subject, `no quote could be verified in the sources of ${String(doc._id)}${await quoteProblems(entry.quotes)}`);
      }
      if (mode === "confirm") {
        const queued = await Promise.all(pending.map((doc) => isQueuedPair(entry.keep, String(doc._id))));
        if (queued.includes(false)) return void skip("merge", subject, "a confirmation run only merges a pair listed in reviews; report it instead");
        if (!(await verifiedUrls(entry.quotes, urlKeys(keep.sources))).size) return void skip("merge", subject, `no quote could be verified in the sources of ${entry.keep}${await quoteProblems(entry.quotes)}`);
      }
      if (absorbedCount + pending.length > caps.absorb) return void skip("merge", subject, `over the ${caps.absorb} absorbed records per run limit`);
      if (write) {
        const failure = runMergeTool({ keep: entry.keep, absorb: entry.absorb, reason: entry.reason }, artifacts, `merge-${index}`);
        if (failure) throw new Error(failure);
      }
      absorbedCount += pending.length;
      applied.merged.push({ keep: entry.keep, absorbed: entry.absorb });
    });
  }

  for (const [index, entry] of changes.update.entries()) {
    const subject = { id: entry.id };
    await attempt("update", subject, async () => {
      const doc = await load(entry.id);
      if (!doc || doc._deleted) return void skip("update", subject, "record is missing or removed");
      if (!editable(doc)) return void skip("update", subject, `older than the ${editAgeDays}-day edit window`);
      const allowed = urlKeys([...(doc.sources || []), ...entry.addSources]);
      const verified = await verifiedUrls(entry.quotes, allowed);
      const stored = urlKeys(doc.sources);
      const unproven = entry.addSources.filter((item) => !stored.has(normalizeSourceUrl(item.url)) && !verified.has(normalizeSourceUrl(item.url)));
      if (!verified.size || unproven.length) return void skip("update", subject, `quotes could not be verified in the cited sources${await quoteProblems(entry.quotes)}`);
      if (!Object.keys(entry.set).length && !entry.addSources.length) return void skip("update", subject, "nothing to change");
      if (mode === "confirm") {
        const problem = confirmUpdateProblem(doc, entry, await provenQuotes(entry.quotes));
        if (problem) return void skip("update", subject, problem);
      }
      if (applied.updated.length >= caps.update) return void skip("update", subject, `over the ${caps.update} updates per run limit`);
      // The merge tool writes raw documents, so validate the result here first.
      const next: Doc = {
        ...doc, ...entry.set,
        casualties: { ...doc.casualties, ...entry.set.casualties },
        sources: [...(doc.sources || []), ...entry.addSources],
        date: entry.set.date ? parseIncidentDate(entry.set.date, "update date") : doc.date,
      };
      await new Attack(next).validate();
      if (entry.set.date && next.date.getTime() > Date.now() + DAY) return void skip("update", subject, "event date is in the future");
      if (write) {
        const failure = runMergeTool({ keep: entry.id, absorb: [], reason: entry.reason, set: entry.set, addSources: entry.addSources }, artifacts, `update-${index}`);
        if (failure) throw new Error(failure);
      }
      applied.updated.push(entry.id);
    });
  }

  for (const entry of changes.add) {
    const item = entry.candidate;
    const subject = { title: item.title, ...(entry.row ? { row: entry.row } : {}) };
    await attempt("add", subject, async () => {
      if (mode === "confirm") return void skip("add", subject, "a confirmation run does not add records; report it instead");
      if (mode === "queue" && !entry.row) return void skip("add", subject, "a queue run only adds events that answer a queued row");
      const when = normalizeIncidentDate(item);
      if (!when) return void skip("add", subject, "no usable event date");
      if (when.interval.end.getTime() < Date.now() - addAgeDays * DAY) return void skip("add", subject, `event is older than ${addAgeDays} days`);
      if (when.interval.start.getTime() > Date.now() + DAY) return void skip("add", subject, "event date is in the future");
      const scope = screenIncidentCandidate(item);
      if (scope) return void skip("add", subject, `outside scope: ${scope}`);
      const verified = await verifiedUrls(entry.quotes, urlKeys(item.sources));
      const sources = item.sources.filter((s) => verified.has(normalizeSourceUrl(s.url)));
      if (!sources.length) return void skip("add", subject, `no quote could be verified in the candidate's sources${await quoteProblems(entry.quotes)}`);
      const incident = { ...item, sources };
      const hash = hashFor(incident);
      const nearby = await collection.find({ _deleted: true, "location.state": incident.location.state, date: { $gte: new Date(when.date.getTime() - DAY), $lte: new Date(when.date.getTime() + DAY) } }).toArray() as Doc[];
      const gone = (await collection.findOne({ hash, _deleted: true }))
        || nearby.find((doc) => !entry.distinctFrom.includes(String(doc._id)) && placesPlausiblySame(incident.location.town, doc.location?.town || ""));
      if (gone) return void skip("add", { ...subject, existingId: String(gone._id) }, "matches a removed record");
      await new Attack({ ...incident, date: when.date, datePrecision: when.datePrecision, dateRange: when.dateRange, hash }).validate();
      if (applied.added.length >= caps.add) return void skip("add", subject, `over the ${caps.add} additions per run limit`);
      if (!write) {
        applied.added.push({ id: "", title: item.title });
        if (entry.row) await closeFromAdd(entry.row, incident, "");
        return;
      }
      const outcome = await ingestSearchLedAttacks([incident], "ClaudeCloudScan", { distinctFrom: new Set(entry.distinctFrom) });
      if (outcome.errors) throw new Error("ingest failed, see the workflow log");
      if (outcome.reviewRequired.length) return void skip("add", { ...subject, existingId: outcome.reviewRequired[0].existingId }, `held: ${outcome.reviewRequired[0].reason}`);
      if (outcome.merged) {
        applied.matched.push(item.title);
        if (entry.row) await closeFromAdd(entry.row, incident, null);
        return;
      }
      const created = await collection.findOne({ hash });
      applied.added.push({ id: String(created?._id), title: item.title });
      if (entry.row) await closeFromAdd(entry.row, incident, String(created?._id));
    });
  }

  for (const entry of changes.reviews) {
    const subject = { row: entry.row };
    await attempt("close", subject, async () => {
      const row = await loadRow(entry.row);
      const problem = rowProblem(row, mode);
      if (problem) return void skip("close", subject, problem);
      const quoted = async (keys: Set<string>) => (await verifiedUrls(entry.quotes, keys)).size > 0;
      if (isStoredPair(row!)) {
        if (entry.case !== "distinct_events") return void skip("close", subject, "both records are live; merge them instead, which closes this row");
        const pair = await Promise.all([row!.sourceEvidence.existingId, row!.sourceEvidence.candidateId].map((value) => load(String(value))));
        if (pair.some((doc) => !doc || doc._deleted)) return void skip("close", subject, "a record of this stored pair is gone; the review sweep handles it");
        for (const doc of pair) {
          if (!(await quoted(urlKeys(doc!.sources)))) return void skip("close", subject, "a stored pair needs a quote from the sources of both records");
        }
        return finishRow(entry.row, { status: "dismissed", case: entry.case, note: entry.note });
      }
      if (entry.case === "not_incident") {
        if (mode !== "queue") return void skip("close", subject, "only a queue run may close a row as not an incident");
        if (row!.kind === "duplicate") return void skip("close", subject, "a duplicate row is closed against a record, not as no incident");
        if (!(await quoted(rowKeys(row!)))) return void skip("close", subject, `no quote could be verified in the row's own article${await quoteProblems(entry.quotes)}`);
        return finishRow(entry.row, { status: "dismissed", case: entry.case, note: entry.note });
      }
      // A lead is only closed against a live record that holds its event.
      const heldAgainst = String(row!.sourceEvidence?.existingId || "");
      const recordId = entry.record ?? (entry.case === "same_event" ? heldAgainst : "");
      if (!recordId) return void skip("close", subject, "name the record that holds this event; an event that is not recorded is added with \"row\", not closed");
      if (entry.case === "distinct_events" && recordId === heldAgainst) return void skip("close", subject, "the record the row was held against cannot hold the distinct event; add it with \"row\"");
      const record = await load(recordId);
      const ownQuote = await quoted(rowKeys(row!));
      const unread = !ownQuote && row!.kind === "fetch";
      const mismatch = (unread ? unreadCoverProblem : coverProblem)(row!, record);
      if (mismatch) return void skip("close", subject, mismatch);
      if (!ownQuote && !(unread && (await quoted(urlKeys(record!.sources))))) return void skip("close", subject, `no quote could be verified in the row's own article${await quoteProblems(entry.quotes)}`);
      await finishRow(entry.row, { status: "dismissed", case: entry.case, note: entry.note, record: recordId });
    });
  }

  for (const rowId of [...new Set(changes.leave)].slice(0, rowCap)) {
    await attempt("leave", { row: rowId }, async () => {
      if (!write || (await leaveRow(rowId, mode))) applied.left.push(rowId);
    });
  }

  // The server ran this after each of its scans. A queue run has now taken that over.
  const swept = write && mode === "queue" ? await sweepIncidentReviews() : undefined;

  const checked = write && mode === "confirm" ? await markChecked([...new Set([...changes.checked, ...applied.updated])]) : undefined;
  // Every run looks for new pairs, so one it just created is waiting for the next confirmation run.
  const pairsQueued = write ? await queueSuspectPairs() : undefined;

  const activeAfter = await collection.countDocuments({ _deleted: { $ne: true } });
  const touched = [...referenced, ...applied.added.map((e) => e.id).filter(Boolean)];
  writeJson(path.join(artifacts, "after.json"), await collection.find({ _id: { $in: touched.map(oid) } }).toArray());
  writeJson(path.join(artifacts, "reviews-after.json"), await snapshotRows(rowIds));

  if (write) {
    await assertActiveAttackDateIntegrity("Cloud scan postflight");
  }
  // These two search no states, so they are not scans and must not look like failed ones.
  if (write && mode !== "queue" && mode !== "confirm") {
    const searched = [...new Set(changes.statesSearched.filter((s) => STATES.includes(s)))];
    const complete = searched.length === STATES.length;
    await ScanRun.updateOne({ runId: `cloud:${changes.generatedAt}` }, { $set: {
      startedAt: new Date(changes.generatedAt), finishedAt: new Date(),
      coverageStatus: !complete ? "INCOMPLETE" : skipped.length ? "REVIEW_REQUIRED" : "COMPLETE",
      totalStates: STATES.length, completedStates: searched.length, failedStates: STATES.filter((s) => !searched.includes(s)),
      lookbackHours: lookbackHours, source: "claude-cloud",
      "counts.inserted": applied.added.length, "counts.merged": applied.matched.length + applied.merged.reduce((n, m) => n + m.absorbed.length, 0),
      "counts.ingestErrors": errors,
    } }, { upsert: true, runValidators: true });
  }

  writeJson(resultFile, { mode: write ? "apply" : "dry-run", scan: mode, finishedAt: new Date().toISOString(), activeBefore, activeAfter, errors, applied, skipped, ...(swept ? { swept } : {}), ...(checked === undefined ? {} : { checked }), pairsQueued });
  console.log(`${write ? "Applied" : "Dry run"}: ${applied.added.length} added, ${applied.updated.length} updated, ${applied.merged.length} merges, ${applied.deleted.length} removed, ${applied.matched.length} already recorded, ${applied.closed.length} rows closed, ${applied.left.length} left, ${skipped.length} skipped, ${errors} errors`);
  if (errors) process.exitCode = 1;
}

async function main() {
  const command = process.argv[2];
  const write = process.argv.includes("--apply");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI not set");
  for (let tries = 1; ; tries++) {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 20000 });
      break;
    } catch (error) {
      if (tries === 3) throw error;
      await new Promise((resolve) => setTimeout(resolve, tries * 2000));
    }
  }
  try {
    if (command === "export" && arg("out")) await exportSnapshot(arg("out")!, requestedMode(arg("request")));
    else if (command === "apply" && arg("input") && arg("result")) await applyChanges(arg("input")!, arg("result")!, arg("artifacts") || path.join("scratch", "cloud-scan"), write);
    else throw new Error("Usage: apply.ts export --out <file> [--request <file>] | apply --input <file> --result <file> [--artifacts <dir>] [--apply]");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
