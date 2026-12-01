/**
 * Close pending duplicate review rows after a person has checked the evidence.
 *
 * Nothing else dismisses `kind: "duplicate"` rows that fell to the semantic gate:
 * `triage-incident-reviews` is deterministic and `adjudicate-duplicate-reviews`
 * only takes held toll conflicts at strict place equality. This tool does the one
 * job and refuses to do more. It never edits an incident, never changes a
 * casualty figure, and never touches a row that is no longer pending.
 *
 *   npx tsx scripts/dismiss-duplicate-reviews.ts --decisions scratch/<run>/decisions.json            # dry run
 *   npx tsx scripts/dismiss-duplicate-reviews.ts --decisions scratch/<run>/decisions.json --apply
 *   npx tsx scripts/dismiss-duplicate-reviews.ts --existing <recordId> --case same_event --note "..."   # one cluster
 *   npx tsx scripts/dismiss-duplicate-reviews.ts --rows <id,id> --case distinct_events --note "..."
 *
 * A decision is { case, note, rows?: string[], existing?: string, record?: string }.
 *   rows      review row ids, or
 *   existing  every pending duplicate row held against that record
 *   record    the record that covers the event (same_event, promoted). Defaults to
 *             the row's own held-against record. Must be active.
 *   case      same_event | distinct_events | promoted
 *
 * The disposition note is stored as "<case label>: <note>", so a dismissed row
 * always says which case it is (same event already recorded, distinct events, or
 * promoted). A same_event decision is refused for a row whose candidate is in
 * another state than the record, or more than three days from it, unless
 * --allow-date-gap is passed: a different state is never a duplicate, and a
 * wider gap is an event-date question a person should confirm.
 *
 * Artifacts go to scratch/dismiss-duplicates/run-<timestamp>/ (never into tracked
 * folders): before.json (every touched row as it was) and summary.json.
 */

import dotenv from "dotenv";
import mongoose from "mongoose";
import fs from "node:fs/promises";
import path from "node:path";
import IncidentReview from "../src/lib/models/IncidentReview";
import Attack from "../src/lib/models/Attack";

dotenv.config({ path: ".env.local" });

const CASES = {
  same_event: "Same event already recorded",
  distinct_events: "Distinct events",
  promoted: "Promoted",
} as const;
type Case = keyof typeof CASES;

type Decision = { case: Case; note: string; rows?: string[]; existing?: string; record?: string };
type Outcome = { id: string; status: "dismiss" | "skip"; case?: Case; reason?: string; record?: string; title?: string };

const REVIEWED_BY = "dismiss-duplicate-reviews";
const MAX_DATE_GAP_MS = 3 * 86_400_000;

function arg(name: string): string | undefined {
  const index = process.argv.indexOf(`--${name}`);
  return index >= 0 ? process.argv[index + 1] : undefined;
}

function toObjectId(value: string): mongoose.Types.ObjectId | null {
  return mongoose.Types.ObjectId.isValid(value) && String(new mongoose.Types.ObjectId(value)) === value.toLowerCase() ? new mongoose.Types.ObjectId(value) : null;
}

async function loadDecisions(): Promise<Decision[]> {
  const file = arg("decisions");
  if (file) {
    const parsed = JSON.parse(await fs.readFile(file, "utf8")) as Decision[];
    if (!Array.isArray(parsed) || parsed.length === 0) throw new Error("Decisions file is empty");
    return parsed;
  }
  const kind = arg("case") as Case | undefined;
  const note = arg("note");
  const rows = arg("rows")?.split(",").map((value) => value.trim()).filter(Boolean);
  const existing = arg("existing");
  if (!kind || !note || (!rows?.length && !existing)) {
    console.error("Usage: dismiss-duplicate-reviews.ts (--decisions <file> | --case <case> --note <text> (--rows <ids> | --existing <recordId>) [--record <id>]) [--apply] [--allow-date-gap] [--out <dir>]");
    process.exit(1);
  }
  return [{ case: kind, note, rows, existing, record: arg("record") }];
}

function validateDecision(decision: Decision, index: number): void {
  const label = `decision ${index + 1}`;
  if (!(decision.case in CASES)) throw new Error(`${label}: case must be one of ${Object.keys(CASES).join(", ")}`);
  if (typeof decision.note !== "string" || decision.note.trim().length < 20) throw new Error(`${label}: the note must say why, in at least 20 characters`);
  if (!decision.rows?.length && !decision.existing) throw new Error(`${label}: give rows or existing`);
  for (const id of [...(decision.rows || []), decision.existing, decision.record].filter((value): value is string => Boolean(value))) {
    if (!toObjectId(id)) throw new Error(`${label}: "${id}" is not an ObjectId`);
  }
  if (decision.case === "promoted" && !decision.record) throw new Error(`${label}: a promoted decision must name the record the lead became`);
}

async function main() {
  const apply = process.argv.includes("--apply");
  const allowDateGap = process.argv.includes("--allow-date-gap");
  if (!process.env.MONGODB_URI) throw new Error("MONGODB_URI not set");
  const decisions = await loadDecisions();
  decisions.forEach(validateDecision);
  // The Atlas SRV lookup times out now and then; a retry costs seconds, an aborted bulk run costs a rerun.
  for (let attempt = 1; ; attempt++) {
    try {
      await mongoose.connect(process.env.MONGODB_URI, { serverSelectionTimeoutMS: 15000, bufferCommands: false });
      break;
    } catch (error) {
      if (attempt === 3) throw error;
      console.warn(`Database connection unavailable; retrying (${attempt}/3).`);
      await new Promise((resolve) => setTimeout(resolve, attempt * 1500));
    }
  }
  console.log(`Mode: ${apply ? "APPLY" : "DRY RUN"}`);

  const rowsCol = IncidentReview.collection;
  const projection = { "sourceEvidence.existingId": 1, "sourceEvidence.candidateId": 1, candidates: 1, kind: 1, status: 1, title: 1, reason: 1, state: 1, dispositionNote: 1, sourceUrl: 1 };

  // Resolve every decision to concrete row ids first, so each row is read once.
  const wanted = new Map<string, Decision>();
  const conflicts: Outcome[] = [];
  for (const decision of decisions) {
    const ids = new Set<string>((decision.rows || []).map((value) => value.toLowerCase()));
    if (decision.existing) {
      const held = await rowsCol.find({ kind: "duplicate", status: "pending", "sourceEvidence.existingId": decision.existing }, { projection: { _id: 1 } }).toArray();
      held.forEach((row) => ids.add(String(row._id)));
    }
    for (const id of ids) {
      if (wanted.has(id)) conflicts.push({ id, status: "skip", reason: "named by more than one decision; the first decision wins" });
      else wanted.set(id, decision);
    }
  }
  const rows = await rowsCol.find({ _id: { $in: [...wanted.keys()].map((id) => new mongoose.Types.ObjectId(id)) } }, { projection }).toArray();
  const rowById = new Map(rows.map((row) => [String(row._id), row]));

  // Every record the checks need, in one read.
  const recordIds = new Set<string>();
  for (const [id, decision] of wanted) {
    const row = rowById.get(id);
    const evidence = (row?.sourceEvidence || {}) as { existingId?: string; candidateId?: string };
    [decision.record, evidence.existingId, evidence.candidateId].forEach((value) => value && recordIds.add(String(value)));
  }
  const records = await Attack.collection.find({ _id: { $in: [...recordIds].map((id) => new mongoose.Types.ObjectId(id)) } }, { projection: { _deleted: 1, date: 1, "location.state": 1, title: 1 } }).toArray();
  const recordById = new Map(records.map((record) => [String(record._id), record]));

  const outcomes: Outcome[] = [...conflicts];
  for (const [id, decision] of wanted) {
    const row = rowById.get(id);
    if (!row) { outcomes.push({ id, status: "skip", reason: "row not found" }); continue; }
    if (row.kind !== "duplicate" || row.status !== "pending") { outcomes.push({ id, status: "skip", reason: `not a pending duplicate row (${row.kind}/${row.status})`, title: row.title }); continue; }
    const evidence = (row.sourceEvidence || {}) as { existingId?: string; candidateId?: string };
    const recordId = decision.record || evidence.existingId || "";
    const record = recordId ? recordById.get(recordId) : undefined;

    if (decision.case !== "distinct_events") {
      if (!recordId) { outcomes.push({ id, status: "skip", reason: "no record to point at; pass record", title: row.title }); continue; }
      if (!record || record._deleted) { outcomes.push({ id, status: "skip", reason: `record ${recordId} is missing or deleted`, title: row.title }); continue; }
    }
    // A stored pair is only decidable while both records are live; a sweep closes stale ones.
    if (evidence.candidateId) {
      const other = recordById.get(evidence.candidateId);
      const first = evidence.existingId ? recordById.get(evidence.existingId) : undefined;
      if (!other || other._deleted || !first || first._deleted) { outcomes.push({ id, status: "skip", reason: "a record of this stored pair is gone; the review sweep handles it", title: row.title }); continue; }
    }
    if (decision.case === "same_event" && record) {
      const candidate = (row.candidates as Array<{ date?: unknown; location?: { state?: string } }> | null)?.[0];
      const candidateState = (candidate?.location?.state || row.state || "").toLowerCase();
      if (candidateState && record.location?.state && candidateState !== String(record.location.state).toLowerCase()) {
        outcomes.push({ id, status: "skip", reason: `candidate is in ${candidateState}, record in ${record.location.state}; a different state is not a duplicate`, title: row.title });
        continue;
      }
      const gap = Math.abs(new Date(candidate?.date as string).getTime() - new Date(record.date).getTime());
      if (!allowDateGap && Number.isFinite(gap) && gap > MAX_DATE_GAP_MS) {
        outcomes.push({ id, status: "skip", reason: `candidate date is ${(gap / 86_400_000).toFixed(1)} days from the record; confirm the event date and pass --allow-date-gap`, title: row.title });
        continue;
      }
    }
    outcomes.push({ id, status: "dismiss", case: decision.case, record: recordId || undefined, title: row.title });
  }

  const toDismiss = outcomes.filter((outcome) => outcome.status === "dismiss");
  const skipped = outcomes.filter((outcome) => outcome.status === "skip");
  const byCase: Record<string, number> = {};
  toDismiss.forEach((outcome) => { byCase[outcome.case!] = (byCase[outcome.case!] || 0) + 1; });
  console.log(`To dismiss: ${toDismiss.length} ${JSON.stringify(byCase)}; skipped: ${skipped.length}`);
  skipped.forEach((outcome) => console.log(`  skip ${outcome.id}: ${outcome.reason}`));

  let dismissed = 0;
  let runDir: string | null = null;
  if (apply && toDismiss.length) {
    runDir = path.resolve(arg("out") || path.join("scratch", "dismiss-duplicates", `run-${new Date().toISOString().replace(/[:.]/g, "-")}`));
    await fs.mkdir(runDir, { recursive: true });
    await fs.writeFile(path.join(runDir, "before.json"), JSON.stringify(toDismiss.map((outcome) => rowById.get(outcome.id)), null, 1), "utf8");
    const now = new Date();
    const result = await rowsCol.bulkWrite(toDismiss.map((outcome) => {
      const decision = wanted.get(outcome.id)!;
      const target = outcome.record ? ` [record ${outcome.record}]` : "";
      return {
        // The status filter makes the write a compare-and-set: a row someone decided meanwhile is left alone.
        updateOne: {
          filter: { _id: new mongoose.Types.ObjectId(outcome.id), kind: "duplicate", status: "pending" },
          update: { $set: { status: "dismissed", reviewedAt: now, reviewedBy: REVIEWED_BY, updatedAt: now,
            dispositionNote: `${CASES[decision.case]}: ${decision.note.trim()}${target}`.slice(0, 2000) } },
        },
      };
    }));
    dismissed = result.modifiedCount;
    console.log(`Dismissed ${dismissed}/${toDismiss.length}. Artifacts: ${runDir}`);
  } else if (!apply) {
    console.log("Dry run: nothing was written. Re-run with --apply.");
  }
  if (runDir) await fs.writeFile(path.join(runDir, "summary.json"), JSON.stringify({ apply, dismissed, byCase, skipped, decisions: decisions.length }, null, 1), "utf8");

  const pending = await rowsCol.countDocuments({ kind: "duplicate", status: "pending" });
  console.log(`Pending duplicate rows now: ${pending}`);
  await mongoose.disconnect();
}

main().catch(async (error) => {
  console.error(error);
  await mongoose.disconnect().catch(() => undefined);
  process.exit(1);
});
