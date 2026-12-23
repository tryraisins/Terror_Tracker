/**
 * Plain, direct sentences for the public incident page. Every sentence is built from the
 * record's own fields; nothing is inferred from the title or the article. Unknown, zero,
 * not-reported and absent figures stay distinct, as incident-view's displayValue defines them.
 */
import type { CasualtyCountMetadata, CasualtyField } from "./incident-uncertainty";
import { casualtyRepresentativeValue } from "./incident-uncertainty";
import { incidentDateIsUncertain, type IncidentRecord } from "./incident-view";

const MONTHS = ["January", "February", "March", "April", "May", "June", "July", "August", "September", "October", "November", "December"];
const WEEKDAYS = ["Sunday", "Monday", "Tuesday", "Wednesday", "Thursday", "Friday", "Saturday"];
const WORDS = ["one", "two", "three", "four", "five", "six", "seven", "eight", "nine"];

const cap = (text: string) => text.charAt(0).toUpperCase() + text.slice(1);
const known = (value?: string | null) => (value && value.trim() && value.trim().toLowerCase() !== "unknown" ? value.trim() : "");
const fmt = (value: number) => value.toLocaleString("en-NG");
/** Newsroom style inside a sentence: one to nine as words, 10 and up as numerals. */
export const sayNumber = (value: number) => (Number.isInteger(value) && value >= 1 && value <= 9 ? WORDS[value - 1] : fmt(value));
export const listJoin = (items: string[], word = "and") => (items.length > 1 ? `${items.slice(0, -1).join(", ")} ${word} ${items[items.length - 1]}` : items[0] ?? "");

// ---------------------------------------------------------------- figures

export type ImpactKey = CasualtyField;
export const IMPACTS: { key: ImpactKey; label: string; verb: string; tone: "killed" | "abducted" | "injured" | "displaced" }[] = [
  { key: "killed", label: "Killed", verb: "killed", tone: "killed" },
  { key: "kidnapped", label: "Abducted", verb: "abducted", tone: "abducted" },
  { key: "injured", label: "Injured", verb: "injured", tone: "injured" },
  { key: "displaced", label: "Displaced", verb: "displaced", tone: "displaced" },
];

export type Figure =
  | { kind: "value"; big: string; words: string; single: boolean; quote: string | null }
  | { kind: "zero" }
  | { kind: "missing" };

/** One impact as the page shows it: a number with its words, a reported zero, or no figure. */
export function impactFigure(value: number | null | undefined, meta?: CasualtyCountMetadata): Figure {
  const quote = meta?.sourceText?.trim() || null;
  // The collector also stores 0 for a figure no report mentions, so a zero is only
  // a reported zero when a source quote backs it.
  const zero: Figure = { kind: quote ? "zero" : "missing" };
  if (meta?.precision === "range") {
    const min = meta.min ?? value ?? meta.estimate ?? null;
    const max = meta.max ?? (meta.max === null ? null : value ?? meta.estimate ?? null);
    if (min == null && max == null) return { kind: "missing" };
    if (min != null && max == null) return { kind: "value", big: `${fmt(min)}+`, words: `at least ${sayNumber(min)}`, single: false, quote };
    if (min == null && max != null) return { kind: "value", big: `Up to ${fmt(max)}`, words: `up to ${sayNumber(max)}`, single: false, quote };
    if (min != null && max != null && min !== max) return { kind: "value", big: `${fmt(min)}–${fmt(max)}`, words: `between ${sayNumber(min)} and ${sayNumber(max)}`, single: false, quote };
    const only = (min ?? max) as number;
    return only === 0 ? zero : { kind: "value", big: fmt(only), words: sayNumber(only), single: only === 1, quote };
  }
  if (meta?.precision === "not_reported") return zero;
  const representative = casualtyRepresentativeValue(value, meta);
  if (meta?.precision === "estimate" && representative != null) return { kind: "value", big: `About ${fmt(representative)}`, words: `about ${sayNumber(representative)}`, single: false, quote };
  if (representative == null) return { kind: "missing" };
  if (representative === 0) return zero;
  return { kind: "value", big: fmt(representative), words: sayNumber(representative), single: representative === 1, quote };
}

export function recordFigures(record: Pick<IncidentRecord, "casualties" | "casualtyMeta">) {
  return IMPACTS.map((impact) => ({ ...impact, figure: impactFigure(record.casualties?.[impact.key], record.casualtyMeta?.[impact.key]) }));
}

/** "At least 14 people were killed and four were injured." */
export function tollSentence(record: Pick<IncidentRecord, "casualties" | "casualtyMeta">) {
  const reported = recordFigures(record).filter((item) => item.figure.kind === "value");
  if (!reported.length) return "The reports do not give a toll yet.";
  const phrases = reported.map((item, index) => {
    const figure = item.figure as Extract<Figure, { kind: "value" }>;
    if (index === 0) return `${figure.words} ${figure.single ? "person was" : "people were"} ${item.verb}`;
    return `${figure.words} ${figure.single ? "was" : "were"} ${item.verb}`;
  });
  return `${cap(listJoin(phrases))}.`;
}

/** "No figure in the reports for abducted and displaced." Empty when every impact has a figure. */
export function missingSentence(record: Pick<IncidentRecord, "casualties" | "casualtyMeta">) {
  const figures = recordFigures(record);
  const missing = figures.filter((item) => item.figure.kind === "missing").map((item) => item.label.toLowerCase());
  const zero = figures.filter((item) => item.figure.kind === "zero").map((item) => item.verb);
  const out: string[] = [];
  if (missing.length) out.push(`No figure in the reports for ${listJoin(missing)}.`);
  if (zero.length) out.push(`The reports say no one was ${listJoin(zero, "or")}.`);
  return out.join(" ");
}

// ---------------------------------------------------------------- attackers

const GENERIC = new Set(["gunmen", "bandits", "cultists", "herdsmen", "herders", "terrorists", "kidnappers", "hoodlums", "vigilantes", "robbers", "thugs", "militia", "militias", "group", "groups", "network", "attackers", "assailants", "men", "persons", "youths", "mob", "insurgents", "jihadists", "gangs", "gang"]);
const LOWER_FIRST = new Set([...GENERIC, "armed", "political", "rival", "organised", "organized", "suspected", "unidentified", "unknown"]);
/** Lower-case the descriptive words ("Armed Group" → "armed group"), keep names ("Fulani", "ISWAP"). */
const lowerLead = (phrase: string) => phrase.split(/\s+/).map((word) => (LOWER_FIRST.has(word.toLowerCase()) ? word.toLowerCase() : word)).join(" ");
const withArticle = (phrase: string) => (/\b(group|network|mob|gang)$/i.test(phrase) ? `${/^[aeiou]/i.test(phrase) ? "an" : "a"} ${phrase}` : phrase);

export interface Attacker {
  /** The subject of the lead sentence: "Boko Haram", "Gunmen", "Suspected bandits". */
  subject: string;
  /** The "Who" sentence. */
  who: string;
}

export function describeAttacker(group?: string | null): Attacker {
  const raw = (group || "").trim();
  if (!raw || /^(unknown|unidentified)$/i.test(raw)) return { subject: "Attackers", who: "The reports do not say who carried out the attack." };
  const unnamed = raw.match(/^(?:unknown|unidentified)\s+(.+)$/i);
  if (unnamed) {
    const phrase = lowerLead(unnamed[1]);
    return { subject: cap(withArticle(phrase)), who: `The reports do not name a group. They describe the attackers as ${withArticle(phrase)}.` };
  }
  if (/^suspected\s+/i.test(raw)) {
    const phrase = lowerLead(raw);
    return { subject: cap(phrase), who: `The reports say the attackers were ${phrase}. No group is named or verified.` };
  }
  const lastWord = raw.split(/[\s/]+/).pop()?.toLowerCase() ?? "";
  if (GENERIC.has(lastWord)) {
    const phrase = lowerLead(raw);
    return { subject: cap(withArticle(phrase)), who: `The reports describe the attackers as ${withArticle(phrase)}. They do not name a group.` };
  }
  return { subject: raw, who: `The reports blame ${raw}. NATracker has not verified who carried out the attack.` };
}

// ---------------------------------------------------------------- place and date

type Location = IncidentRecord["location"];
export function placeParts(location: Location) {
  const town = known(location.town);
  const lgaRaw = known(location.lga).replace(/\s+lga$/i, "");
  const lga = lgaRaw && lgaRaw.toLowerCase() !== town.toLowerCase() ? lgaRaw : "";
  const state = location.state === "FCT" || /federal capital/i.test(location.state || "") ? "the FCT" : `${location.state} State`;
  return { town, lga, state, stateOnly: !town && !lga };
}

/** "Mbalwaha in Hong LGA, Adamawa State" */
export function placePhrase(location: Location) {
  const { town, lga, state } = placeParts(location);
  if (town && lga) return `${town} in ${lga} LGA, ${state}`;
  if (town) return `${town}, ${state}`;
  if (lga) return `${lga} LGA, ${state}`;
  return state;
}

export function whereSentence(location: Location) {
  const { town, lga, state, stateOnly } = placeParts(location);
  if (stateOnly) return `Somewhere in ${state}. The reports do not name the town or LGA.`;
  const precision = location.precision || "exact";
  const lead = precision === "surrounding_area" ? "Near " : precision === "approximate_lga" || precision === "unknown" ? "Somewhere around " : "";
  const base = `${lead}${town || `${lga} LGA`}${town && lga ? `, ${lga} LGA` : ""}, ${state}.`;
  if (precision === "approximate_lga" && town) return `${base} The reports place it in the wider area, not the exact settlement.`;
  return town && !lga ? `${base} The reports do not name the LGA.` : base;
}

const calendarDay = (iso: string) => new Date(`${iso.slice(0, 10)}T12:00:00Z`);
export function dayText(iso?: string | null, weekday = true) {
  if (!iso) return "";
  const date = calendarDay(iso);
  if (Number.isNaN(date.valueOf())) return "";
  return `${weekday ? `${WEEKDAYS[date.getUTCDay()]} ` : ""}${date.getUTCDate()} ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`;
}

type DateFields = Pick<IncidentRecord, "date" | "datePrecision" | "dateRange" | "tags">;
/** "on Tuesday 8 December 2026", "in December 2026", "between …", or "" when not established. */
export function datePhrase(record: DateFields) {
  if (incidentDateIsUncertain(record)) return "";
  if (record.datePrecision === "month_only") { const date = calendarDay(record.dateRange?.start || record.date); return `in ${MONTHS[date.getUTCMonth()]} ${date.getUTCFullYear()}`; }
  if (record.datePrecision === "date_range") {
    const start = dayText(record.dateRange?.start, false), end = dayText(record.dateRange?.end, false);
    return start && end ? `between ${start} and ${end}` : "";
  }
  return `on ${dayText(record.date)}`;
}

export function whenSentence(record: DateFields) {
  const phrase = datePhrase(record);
  if (!phrase) return "The reports do not establish the date.";
  if (record.datePrecision === "month_only") return `${cap(phrase.replace(/^in /, ""))}. The reports give the month, not the day.`;
  if (record.datePrecision === "date_range") return `${cap(phrase)}. The reports give a range, not one day.`;
  return `${dayText(record.date)}.`;
}

/** The plain account at the top of the page. */
export function leadSentence(record: Pick<IncidentRecord, "group" | "location" | "date" | "datePrecision" | "dateRange" | "tags" | "casualties" | "casualtyMeta">) {
  const { subject } = describeAttacker(record.group);
  const place = placeParts(record.location);
  const verb = place.stateOnly ? `struck in ${place.state}` : `attacked ${placePhrase(record.location)}`;
  const when = datePhrase(record);
  const opening = when ? `${subject} ${verb}${verb.includes(",") ? "," : ""} ${when}.` : `${subject} ${verb}. The date is not established.`;
  return `${opening} ${tollSentence(record)}`;
}

/** Location evidence without the collector's internal prefix. */
export const locationQuote = (notes?: string | null) => (notes || "").replace(/^event location supported by source text:\s*/i, "").trim();

// ---------------------------------------------------------------- status

export const STATUS_COPY = {
  confirmed: { label: "Confirmed", tone: "ok", text: "Officials or several independent outlets confirm the attack." },
  developing: { label: "Developing", tone: "warn", text: "Credible reports, but the toll or details may still change." },
  unconfirmed: { label: "Not yet confirmed", tone: "neutral", text: "Reported, but not yet confirmed. Details may be wrong or incomplete." },
} as const;

// ---------------------------------------------------------------- sources

type Source = IncidentRecord["sources"][number];
/** Same article, different address (www, AMP, trailing slash, tracking query) counts once. */
export function sourceKey(url: string) {
  try {
    const parsed = new URL(url);
    const path = parsed.pathname.replace(/\/amp(\/|$)/i, "/").replace(/\/amp\.html$/i, ".html").replace(/\/+$/, "");
    return `${parsed.hostname.replace(/^(www|amp|m)\./i, "")}${path}`.toLowerCase();
  } catch {
    return url.trim().toLowerCase();
  }
}

/** Distinct reports, earliest first; undated reports go last. Display only, never written back. */
export function distinctSources(sources: Source[] = []) {
  const seen = new Map<string, Source>();
  for (const source of sources) {
    const key = sourceKey(source.url);
    const previous = seen.get(key);
    if (!previous || (!previous.publishedAt && source.publishedAt)) seen.set(key, source);
  }
  return [...seen.values()].sort((a, b) => (a.publishedAt && b.publishedAt ? a.publishedAt.localeCompare(b.publishedAt) : a.publishedAt ? -1 : b.publishedAt ? 1 : 0));
}

export const publisherInitials = (publisher?: string | null) => {
  const words = (publisher || "").replace(/^the\s+/i, "").replace(/\.(com|ng|org|net)$/i, "").split(/[\s.]+/).filter(Boolean);
  return (words.slice(0, 2).map((word) => word[0]).join("") || "?").toUpperCase();
};
