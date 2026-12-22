/**
 * The only path by which the unattended Claude cloud scan reaches the database.
 * It runs in GitHub Actions (.github/workflows/cloud-scan.yml), which holds
 * MONGODB_URI; the cloud session never does.
 *
 *   npx tsx scripts/cloud-scan/apply.ts export --out snapshot.json
 *   npx tsx scripts/cloud-scan/apply.ts apply --input changes.json --result result.json [--apply]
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
import { placesPlausiblySame } from "../../src/lib/location-identity";
import { VALID_STATE_NAMES } from "../../src/lib/normalize-state";
import { fetchArticleText, hashFor, ingestSearchLedAttacks, normalizeSourceUrl } from "../../src/lib/search-led-discovery";

const ACTOR = "claude-cloud-scan";
const DAY = 86_400_000;
const LOOKBACK_HOURS = 96;
/** An event older than this is not "new", whatever the article says. */
const MAX_ADD_AGE_DAYS = 7;
/** Existing records older than this are out of the cloud scan's reach. */
const MAX_EDIT_AGE_DAYS = 14;
const CAPS = { delete: 10, absorb: 15, update: 40, add: 100 };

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
  add: z.array(z.strictObject({ candidate, quotes, distinctFrom: z.array(id).default([]) })).default([]),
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
/** The result file is committed to a public branch: keep database addresses out of it. */
const redact = (text: string) => text.replace(/mongodb(\+srv)?:\/\/\S+|\S+\.mongodb\.net\S*/g, "[database]");
const recordedAt = (doc: Doc): number => new Date(doc.dateRange?.end || doc.date).getTime();
const editable = (doc: Doc) => recordedAt(doc) >= Date.now() - MAX_EDIT_AGE_DAYS * DAY;
const urlKeys = (sources: Array<{ url: string }> = []) => new Set(sources.map((item) => normalizeSourceUrl(item.url)));

const pages = new Map<string, Promise<string | null>>();
function pageText(url: string): Promise<string | null> {
  let page = pages.get(url);
  if (!page) {
    page = fetchArticleText(url).then((article) => (article ? normalized(article.text) : null), () => null);
    pages.set(url, page);
  }
  return page;
}

/** Normalized URLs, among the allowed ones, whose quote is really in the article. */
async function verifiedUrls(list: Quote[], allowed: Set<string>): Promise<Set<string>> {
  const found = new Set<string>();
  for (const item of list) {
    const key = normalizeSourceUrl(item.url);
    if (!allowed.has(key)) continue;
    const wanted = normalized(item.quote);
    if (wanted.length >= 25 && (await pageText(item.url))?.includes(wanted)) found.add(key);
  }
  return found;
}

async function exportSnapshot(out: string) {
  const since = new Date(Date.now() - MAX_EDIT_AGE_DAYS * DAY);
  const recent = { $or: [{ date: { $gte: since } }, { "dateRange.end": { $gte: since } }] };
  const collection = Attack.collection;
  const sources = { "sources.url": 1, "sources.title": 1, "sources.publisher": 1 };
  const active = await collection.find({ ...recent, _deleted: { $ne: true } }, {
    projection: { title: 1, description: 1, date: 1, datePrecision: 1, dateRange: 1, location: 1, group: 1, casualties: 1, status: 1, tags: 1, ...sources },
  }).sort({ date: -1 }).toArray();
  // Removed records are listed so the scan does not add them back. The branch is
  // public, so the audit fields (why and by whom) stay in the database.
  const removed = await collection.find({ ...recent, _deleted: true }, { projection: { title: 1, date: 1, location: 1, ...sources } }).toArray();
  writeJson(out, { exportedAt: new Date().toISOString(), states: STATES, windowHours: LOOKBACK_HOURS, editableSince: since.toISOString(), limits: { ...CAPS, maxAddAgeDays: MAX_ADD_AGE_DAYS }, active, removed });
  console.log(`Exported ${active.length} active and ${removed.length} removed records to ${out}`);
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
  const collection = Attack.collection;
  const oid = (value: string) => new mongoose.Types.ObjectId(value);
  const load = (value: string) => collection.findOne({ _id: oid(value) }) as Promise<Doc | null>;
  if (write) await assertActiveAttackDateIntegrity("Cloud scan preflight");

  const referenced = [...changes.delete.map((e) => e.id), ...changes.update.map((e) => e.id), ...changes.merge.flatMap((e) => [e.keep, ...e.absorb])];
  writeJson(path.join(artifacts, "before.json"), await collection.find({ _id: { $in: referenced.map(oid) } }).toArray());
  const activeBefore = await collection.countDocuments({ _deleted: { $ne: true } });

  const applied = { deleted: [] as string[], merged: [] as Array<{ keep: string; absorbed: string[] }>, updated: [] as string[], added: [] as Array<{ id: string; title: string }>, matched: [] as string[] };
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

  for (const entry of changes.delete) {
    await attempt("delete", { id: entry.id }, async () => {
      const doc = await load(entry.id);
      if (!doc) return void skip("delete", { id: entry.id }, "record not found");
      if (doc._deleted) return void skip("delete", { id: entry.id }, "already removed");
      if (!editable(doc)) return void skip("delete", { id: entry.id }, `older than the ${MAX_EDIT_AGE_DAYS}-day edit window`);
      if (!(await verifiedUrls(entry.quotes, urlKeys(doc.sources))).size) return void skip("delete", { id: entry.id }, "no quote could be verified in the record's own sources");
      if (applied.deleted.length >= CAPS.delete) return void skip("delete", { id: entry.id }, `over the ${CAPS.delete} removals per run limit`);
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
      if (![keep, ...pending].every(editable)) return void skip("merge", subject, `older than the ${MAX_EDIT_AGE_DAYS}-day edit window`);
      if (pending.some((doc) => doc.location.state !== keep.location.state || Math.abs(recordedAt(doc) - recordedAt(keep)) > 7 * DAY)) {
        return void skip("merge", subject, "records differ in state or are more than 7 days apart");
      }
      for (const doc of pending) {
        if (!(await verifiedUrls(entry.quotes, urlKeys(doc.sources))).size) return void skip("merge", subject, `no quote could be verified in the sources of ${String(doc._id)}`);
      }
      if (absorbedCount + pending.length > CAPS.absorb) return void skip("merge", subject, `over the ${CAPS.absorb} absorbed records per run limit`);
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
      if (!editable(doc)) return void skip("update", subject, `older than the ${MAX_EDIT_AGE_DAYS}-day edit window`);
      const allowed = urlKeys([...(doc.sources || []), ...entry.addSources]);
      const verified = await verifiedUrls(entry.quotes, allowed);
      const stored = urlKeys(doc.sources);
      const unproven = entry.addSources.filter((item) => !stored.has(normalizeSourceUrl(item.url)) && !verified.has(normalizeSourceUrl(item.url)));
      if (!verified.size || unproven.length) return void skip("update", subject, "quotes could not be verified in the cited sources");
      if (!Object.keys(entry.set).length && !entry.addSources.length) return void skip("update", subject, "nothing to change");
      if (applied.updated.length >= CAPS.update) return void skip("update", subject, `over the ${CAPS.update} updates per run limit`);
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
    const subject = { title: item.title };
    await attempt("add", subject, async () => {
      const when = normalizeIncidentDate(item);
      if (!when) return void skip("add", subject, "no usable event date");
      if (when.interval.end.getTime() < Date.now() - MAX_ADD_AGE_DAYS * DAY) return void skip("add", subject, `event is older than ${MAX_ADD_AGE_DAYS} days`);
      if (when.interval.start.getTime() > Date.now() + DAY) return void skip("add", subject, "event date is in the future");
      const scope = screenIncidentCandidate(item);
      if (scope) return void skip("add", subject, `outside scope: ${scope}`);
      const verified = await verifiedUrls(entry.quotes, urlKeys(item.sources));
      const sources = item.sources.filter((s) => verified.has(normalizeSourceUrl(s.url)));
      if (!sources.length) return void skip("add", subject, "no quote could be verified in the candidate's sources");
      const incident = { ...item, sources };
      const hash = hashFor(incident);
      const nearby = await collection.find({ _deleted: true, "location.state": incident.location.state, date: { $gte: new Date(when.date.getTime() - DAY), $lte: new Date(when.date.getTime() + DAY) } }).toArray() as Doc[];
      const gone = (await collection.findOne({ hash, _deleted: true }))
        || nearby.find((doc) => !entry.distinctFrom.includes(String(doc._id)) && placesPlausiblySame(incident.location.town, doc.location?.town || ""));
      if (gone) return void skip("add", { ...subject, existingId: String(gone._id) }, "matches a removed record");
      await new Attack({ ...incident, date: when.date, datePrecision: when.datePrecision, dateRange: when.dateRange, hash }).validate();
      if (applied.added.length >= CAPS.add) return void skip("add", subject, `over the ${CAPS.add} additions per run limit`);
      if (!write) return void applied.added.push({ id: "", title: item.title });
      const outcome = await ingestSearchLedAttacks([incident], "ClaudeCloudScan", { distinctFrom: new Set(entry.distinctFrom) });
      if (outcome.errors) throw new Error("ingest failed, see the workflow log");
      if (outcome.reviewRequired.length) return void skip("add", { ...subject, existingId: outcome.reviewRequired[0].existingId }, `held: ${outcome.reviewRequired[0].reason}`);
      if (outcome.merged) return void applied.matched.push(item.title);
      const created = await collection.findOne({ hash });
      applied.added.push({ id: String(created?._id), title: item.title });
    });
  }

  const activeAfter = await collection.countDocuments({ _deleted: { $ne: true } });
  const touched = [...referenced, ...applied.added.map((e) => e.id).filter(Boolean)];
  writeJson(path.join(artifacts, "after.json"), await collection.find({ _id: { $in: touched.map(oid) } }).toArray());

  if (write) {
    await assertActiveAttackDateIntegrity("Cloud scan postflight");
    const searched = [...new Set(changes.statesSearched.filter((s) => STATES.includes(s)))];
    const complete = searched.length === STATES.length;
    await ScanRun.updateOne({ runId: `cloud:${changes.generatedAt}` }, { $set: {
      startedAt: new Date(changes.generatedAt), finishedAt: new Date(),
      coverageStatus: !complete ? "INCOMPLETE" : skipped.length ? "REVIEW_REQUIRED" : "COMPLETE",
      totalStates: STATES.length, completedStates: searched.length, failedStates: STATES.filter((s) => !searched.includes(s)),
      lookbackHours: LOOKBACK_HOURS, source: "claude-cloud",
      "counts.inserted": applied.added.length, "counts.merged": applied.matched.length + applied.merged.reduce((n, m) => n + m.absorbed.length, 0),
      "counts.ingestErrors": errors,
    } }, { upsert: true, runValidators: true });
  }

  writeJson(resultFile, { mode: write ? "apply" : "dry-run", finishedAt: new Date().toISOString(), activeBefore, activeAfter, errors, applied, skipped });
  console.log(`${write ? "Applied" : "Dry run"}: ${applied.added.length} added, ${applied.updated.length} updated, ${applied.merged.length} merges, ${applied.deleted.length} removed, ${applied.matched.length} already recorded, ${skipped.length} skipped, ${errors} errors`);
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
    if (command === "export" && arg("out")) await exportSnapshot(arg("out")!);
    else if (command === "apply" && arg("input") && arg("result")) await applyChanges(arg("input")!, arg("result")!, arg("artifacts") || path.join("scratch", "cloud-scan"), write);
    else throw new Error("Usage: apply.ts export --out <file> | apply --input <file> --result <file> [--artifacts <dir>] [--apply]");
  } finally {
    await mongoose.disconnect();
  }
}

main().catch((error) => {
  console.error(error instanceof Error ? error.message : error);
  process.exit(1);
});
