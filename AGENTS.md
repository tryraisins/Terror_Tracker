# Terror Tracker: agent notes

Project-specific rules. Global working instructions still apply.

## What this app is

Next.js 16 App Router + MongoDB (Mongoose). `attacks` is the incident collection; `incident_reviews` is the review queue; `scan_runs` records each discovery attempt. Collection runs as claude.ai cloud scheduled tasks that follow `scripts/cloud-scan/INSTRUCTIONS.md` (daily, weekly and queue runs) and write only through `scripts/cloud-scan/apply.ts`. The older collector, `scripts/search-led-scan.ts`, needs DeepSeek credit; its server timers are off since 2026-12-24, and `.github/workflows/daily-scan.yml` is a manual escape hatch. There is no ORM, no migrations directory and no test framework.

## Incident identity

`Attack.hash` is a unique index over `title|date|state|lga|town` (`hashFor` in `src/lib/search-led-discovery.ts`). It is a first-line gate only.

Ingest then compares places through `src/lib/location-identity.ts`:

- `placesEquivalent` is strict and is the only rule allowed to merge without a model.
- `placesPlausiblySame` is tolerant and only decides whether a pair reaches the semantic check.
- Hong/Song, Kajuru/Kauru and Ibadan South East/West are deliberately rejected. Do not loosen these rules to make a merge happen; widen evidence instead.

Article URLs are never event identity. One article legitimately supports several records (roundups, multi-event stories). A shared URL is a signal to compare, not proof.

## Duplicate routine

Run this whenever the task touches ingestion, data quality, or an incident that looks duplicated. Do not wait to be asked.

1. **Find candidates.** Query active records in the same state within a few days and compare normalized `location.lga`/`location.town`. Also read the `incident_reviews` collection: `kind: "duplicate"`.
2. **Get evidence per pair.** Open the cited articles. Decide from the source text: event date, settlement, LGA, victim counts, named victims. Same place and date is not enough on its own.
3. **Merge or keep.** Merging needs the older/stable record kept and the other absorbed. Never merge when the sources describe different settlements or different victim sets, even if the LGA and date match.
4. **Act with the tools, not ad-hoc updates:**

```bash
npm run triage:reviews                         # dry run: deterministic queue sweep
npm run triage:reviews -- --apply
npm run adjudicate:duplicates                              # dry run: model decides held toll conflicts
npm run adjudicate:duplicates -- --apply
npm run merge:incidents -- --pairs <pairs.json>            # dry run
npm run merge:incidents -- --pairs <pairs.json> --apply
npx tsx scripts/promote-review-lead.ts --review <rowId>    # dry run
npx tsx scripts/promote-review-lead.ts --review <rowId> --apply
npm run dismiss:duplicates -- --decisions <decisions.json>   # dry run: close checked duplicate rows
npm run dismiss:duplicates -- --decisions <decisions.json> --apply
```

`adjudicate-duplicate-reviews` decides held toll conflicts. It only accepts a held lead: one stored candidate, no `candidateId`, and a candidate that is not the record itself, because a stored-pair review holds both records and taking `candidates[0]` there compares the record with itself. Its decision is grounded in claims, not in identity fields: it fetches the held article and up to three of the stored record's own source articles, extracts people, sites, times, tolls and distinctive phrases from each side (`src/lib/claim-linkage.ts`), and requires either a shared named person, or a shared specific site plus a shared time or matching toll. A shared site alone is the neighbourhood they already share; a shared toll alone is a count outlets copy. Without that link the row stays pending. Then, and only then, it asks the toll question, and the quoted sentence must be one sentence of the body, name the settlement, state one of the two tolls beside a victim noun, and share a distinctive detail from the record's own evidence. It never rewrites a casualty figure or an identity field, never dismisses, and both tolls plus the linkage evidence and the quote go into the disposition note and the artifact. Its invariants are proven by `scratch/probe-claim-linkage.ts`, `scratch/probe-quote-gate.ts` and `scratch/e2e-adjudicate.mjs`. It is currently out of the scan loop; run it by hand.

`dismiss-duplicate-reviews` is the only tool that closes a `kind: "duplicate"` row the semantic gate held, and only after you have read the articles. A decision is `{ case: same_event | distinct_events | promoted, note, rows | existing, record? }`; the note is stored as "<case label>: <note>", so the case is always on the row. It refuses a different state, a candidate more than three days from the record (`--allow-date-gap` is for a gap you have confirmed), a deleted record, a stored pair with a missing record, and any row no longer pending. It never edits an incident or a casualty figure. Do not update `incident_reviews` by hand. `persistIncidentReviews` collapses a held lead into an earlier row for the same article, record and event (`heldLeadAlreadyCovered`), so a dismissal is not undone by the next scan; its proof is `scratch/e2e-queue-guard.ts`.

`merge-incidents` writes a unique `run-<timestamp>` artifact directory with before/after snapshots and `summary.json`, merges sources by normalized URL, keeps the highest casualty figure and the evidence text that belongs to it, recomputes the survivor's hash when identity fields change, resolves stored-record pair reviews and retargets held candidates to the survivor, and validates hash uniqueness, active count and date integrity. It refuses a record that appears in two pair entries, and a rerun only skips records already merged into the same survivor. Put pair files and artifacts under `scratch/`, never in `audit-2026/` (tracked) or the repo root.

5. **Held leads are not automatically duplicates.** A queued candidate may be a separate event that was never inserted. If the source describes a different settlement, victim set or date, promote it with `promote-review-lead.ts` instead of dismissing it.
6. **Verify against the real surface.** Absorbed ids must return 404 from `/api/attacks/<id>`; survivors must return 200 with the merged sources. Check the rendered incident page.

## Confirmation run

The cloud scan's `confirm` mode (`scripts/cloud-scan/confirm.ts`) looks for later reports on stored records that are not `confirmed`, and settles the stored pairs `queueSuspectPairs` queues at the end of every applied run. It edits old records with nobody watching, so keep `confirmUpdateProblem` at least as strict as it is: the article names the place, the quote states the figure, and an official or agency states the confirmation. The finder only proposes a comparison; do not let it merge. Its proof is `scratch/e2e-cloud-scan/confirm.ts`.

## Review queue rules

`sweepIncidentReviews` runs at the end of every cloud queue run (and of a server scan, if one is run) and applies only deterministic dispositions: captured sources, stale references, exhausted retry budgets, and conclusive content rejections (no Nigerian state, no incident date, not an incident, scope rejection, fact-check). It never dismisses a non-retryable lead just because automation gave up, and it never closes an evidence-grounding failure; those stay pending as leads.

Duplicate rows get a second, separate pass. `adjudicate-duplicate-reviews` runs after a clean scan and may only resolve or dismiss `kind: "duplicate"` rows, only after re-verifying the identity fields itself and only when the model returns a decidable classification. It never touches `extraction`, `fetch` or `late_report` rows, so no evidence-grounding failure is closed by it. A row it leaves pending is a row that needs a person.

An article that yields more than one event is held to per-event evidence, because a quote from elsewhere in the same piece may belong to another attack. For those articles the date rescue and the toll rescue are off, the date and location quotes must each name that event's own settlement, a casualty quote that does not name it is dropped, and one sentence may not ground two events. Single-event articles keep both rescues. `scripts/audit-shared-source-records.ts` is the read-only audit for existing records that share a source URL; it lists records whose evidence does not name their own settlement and never edits anything.

The cloud queue run is the one automation that may close evidence-grounding, fetch and late-report rows, because it reads the article first. Each close needs a quote found again in the row's own article; for an unreadable article, a quote from the record's source plus a matching state and publication date. `not_incident` exists only there and never closes a duplicate row.

Late reports have a deterministic policy instead of a queue. A `late_report` row is an event the collector saw but would not ingest because it fell outside the scan window. If the event is inside `WIDEST_SCAN_WINDOW_HOURS` (336, the Sunday catch-up window), the sweep marks it retryable and due now so the next scan retries it through the same evidence and duplicate gates. If it is older, it is dismissed with a note saying it predates the widest window and belongs to historical backfill. A row with no parsed candidate has no event date and stays pending. Do not reintroduce manual handling for a late report: nothing about them needs judgement, only a window comparison.

If you dismiss a duplicate row, the disposition note must say which case it is: same event already recorded, distinct events, or promoted. Do not dismiss a row whose candidate looks like an unrecorded event. Extra absorption is not evidence: a source URL appearing on one record does not prove every event in that article was captured.

## Changing ingestion

- Every dedup change needs an end-to-end run through the real entry point (`ingestSearchLedAttacks` against a disposable database), not a unit test. Keep the script under `scratch/`.
- Include negative cases: a town-label variant must not merge, a casualty conflict must be held, and the same settlement name in a different LGA must stay separate.
- After changing the identity rules, re-check the active duplicate clusters before and after.

## Field conventions

- `location.precision` must agree with the fields. A settlement the report places the incident in is `exact`, or `surrounding_area` when the report says near it. A settlement named but placed within a wider area, or only an LGA, is `approximate_lga`, and the note must say which. State only is `approximate_state`.
- Open-ended reported minimums use `casualtyMeta.precision: "range"` with `max: null`; the UI renders `N+`.
- `_deleted` records keep their source history. When a survivor adopts the tombstone's identity, the tombstone hash is re-pointed and the original hash is recorded in `_deletedReason`. Soft-delete with a `_deletedReason` that names the surviving record.
- `status`: `confirmed` needs authoritative confirmation, `developing` for a single credible report or a moving toll, `unconfirmed` otherwise.

## Verification before calling work done

`npx tsc --noEmit`, focused ESLint, and `npm run build` (needs `JWT_SECRET`; use a disposable value). Then exercise the real path you changed. Update `HANDOFF.md` for anything another agent would need to continue.

<!-- BEGIN:nextjs-agent-rules -->

## This is NOT the Next.js you know

This version has breaking changes — APIs, conventions, and file structure may all differ from your training data. Read the relevant guide in `node_modules/next/dist/docs/` (resolved from this file's directory; in monorepos the `next` package may not be visible from the repo root) before writing any code. Heed deprecation notices.

This block is written and re-added by `next dev` — verify at `node_modules/next/dist/server/lib/generate-agent-files.js`. Removing it from a diff only re-creates the uncommitted change; committing it with your work keeps the tree clean.

<!-- END:nextjs-agent-rules -->
