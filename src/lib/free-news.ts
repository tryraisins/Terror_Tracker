import crypto from "crypto";
import Attack from "./models/Attack";
import SourceArticle from "./models/SourceArticle";
import SourceHealth from "./models/SourceHealth";
import {
  type CasualtyCountMetadata,
  type CasualtyMetadata,
  type LocationPrecision,
  normalizeCasualtyFields,
} from "./incident-uncertainty";
import { normalizeStateName, VALID_STATE_NAMES } from "./normalize-state";
import { screenIncidentCandidate } from "./incident-scope";
import { assertActiveAttackDateIntegrity, parseIncidentDate } from "./attack-data-integrity";
import { ARTICLE_CONTAINER, articleParagraphs, decodeHtml } from "./article-body";
import { getVerifiedNewsFeeds, type RegisteredNewsFeed } from "./news-source-registry";
import type { IncidentDatePrecision } from "./incident-date";

export interface RawAttackData {
  title: string;
  description: string;
  /** Incident/event date. Article publication time belongs to the source entry. */
  date: string;
  datePrecision?: IncidentDatePrecision;
  dateRange?: { start: string | null; end: string | null };
  /** Source excerpt supporting date/dateRange. Kept on review candidates; storage may omit it. */
  dateEvidence?: string;
  location: { state: string; lga: string; town: string; precision?: LocationPrecision; notes?: string };
  group: string;
  casualties: { killed: number | null; injured: number | null; kidnapped: number | null; displaced: number | null };
  casualtyMeta?: CasualtyMetadata;
  sources: { url: string; title: string; publisher: string; publishedAt?: string }[];
  civilianCasualties: boolean;
  status: "confirmed" | "unconfirmed" | "developing";
  tags: string[];
}

type FeedItem = { title: string; url: string; publishedAt: Date };
export type FreeCollectionResult = {
  inspected: number;
  published: number;
  merged: number;
  references: number;
  rejected: number;
  errors: number;
  sourcesChecked: number;
  sourcesSkipped: number;
  sourceFailures: number;
  disabled: boolean;
};

const MAX_ARTICLE_AGE_HOURS = Number(process.env.FREE_SOURCE_MAX_ARTICLE_AGE_HOURS || 48);
const MAX_INCIDENT_AGE_DAYS = Number(process.env.FREE_SOURCE_MAX_INCIDENT_AGE_DAYS || 2);
const FETCH_TIMEOUT_MS = Number(process.env.SOURCE_FETCH_TIMEOUT_MS || 8000);
const MAX_ITEMS_PER_FEED = Number(process.env.FREE_SOURCE_MAX_ITEMS_PER_FEED || 12);
const FREE_SOURCE_INGEST_ENABLED = process.env.FREE_SOURCE_INGEST_ENABLED === "true";
const configuredConcurrency = Number(process.env.FREE_SOURCE_CONCURRENCY || 4);
const FEED_CONCURRENCY = Number.isFinite(configuredConcurrency)
  ? Math.max(1, Math.min(Math.floor(configuredConcurrency), getVerifiedNewsFeeds().length))
  : 4;

const STATES = [...VALID_STATE_NAMES];
const STATE_TERMS = [...STATES, "Abuja", "Federal Capital Territory"].sort((a, b) => b.length - a.length);
const STATE_PATTERN = new RegExp(`\\b(${STATE_TERMS.map(escapeRegex).join("|")})(\\s+State)?\\b`, "gi");
const AMBIGUOUS_STATE_NAMES = new Set(["Cross River", "Delta", "Niger", "Plateau", "Rivers"]);
const SECURITY_INCIDENT_PATTERN = /\b(attack(?:ed|s|ing)?|ambush(?:ed|es)?|kidnap(?:ped|s|ping)?|abduct(?:ed|s|ing)?|raid(?:ed|s|ing)?|shoot(?:ing|s|ers?|out)?|gunmen|bandits?|insurgents?|terrorists?|militants?|boko\s+haram|iswap|ied|clash(?:es|ed)?|massacre[ds]?|herdsmen|cultists?)\b/i;
const NON_SECURITY_DISASTER_PATTERN = /\b(floods?|landslides?|earthquakes?|storms?|typhoons?|hurricanes?|crash(?:es)?|accidents?|stampedes?|building collapses?|fire outbreaks?|disease outbreaks?|cholera)\b/i;
const RETROSPECTIVE_PATTERN = /\b(anniversary|years? ago|in (?:19|20)\d{2}|remember(?:ing)?|recall(?:ed|ing)?|previously|historic(?:al)?|at the time|had been)\b/i;
const NIGERIAN_LOCATION_CONTEXT_PATTERN = /\b(Nigeria|Nigerian|State|Police Command|LGA|Local Government Area|Local Govt\.?|Council Area|governor|residents?)\b/i;
const ROUNDUP_HEADLINE_PATTERN = /\b(?:nigerian newspapers?|10 things? you need to know|top stories|morning headlines?|daily briefing|news roundup|latest news)\b/i;
const DENIAL_HEADLINE_PATTERN = /\b(?:dismiss(?:es|ed)?|den(?:y|ies|ied)|refut(?:e|es|ed)|debunk(?:s|ed)?|dispel(?:s|led)?|fact[- ]?check(?:ed|s)?|no such|baseless|unfounded|hoax)\b/i;
const DIRECT_EVENT_HEADLINE_PATTERN = /\b(?:attack(?:ed|s|ing)?|ambush(?:ed|es|ing)?|raid(?:ed|s|ing)?|shoot(?:ing|s|ers?|out)?|shot|kill(?:ed|s|ing)?|kidnap(?:ped|ping)?|abduct(?:ed|ing|ion|ions)?|bomb(?:ed|ing)?|explod(?:ed|ing)|clash(?:ed|es|ing)?|massacre[ds]?|hostage|captive)\b/i;
const VICTIM_OUTCOME_HEADLINE_PATTERN = /\b(?:killed|injured|wounded)\b[\s\S]{0,70}\b(?:civilian|villager|resident|farmer|soldier|troop|police|officer|people|victim|worshipper|student|child|driver|commuter)\b|\b(?:civilian|villager|resident|farmer|soldier|troop|police|officer|people|victim|worshipper|student|child|driver|commuter)\b[\s\S]{0,70}\b(?:killed|injured|wounded)\b/i;
const SECURITY_OPERATION_HEADLINE_PATTERN = /^\s*(?:troops?|army|soldiers?|police|military|joint\s+task\s+force|jtf|operation\s+[A-Z]+)\b[\s\S]{0,120}\b(?:raid(?:ed|s|ing)?|ambush(?:ed|es|ing)?|overpower(?:ed|s|ing)?|kill(?:ed|s|ing)?|neutraliz(?:e|ed|es|ing)|recover(?:ed|s|ing)?|arrest(?:ed|s|ing)?|rescue(?:d|s|ing)?)\b/i;
const HOSTILE_ATTACK_ON_SECURITY_HEADLINE_PATTERN = /\b(?:bandits?|terrorists?|gunmen|insurgents?|militants?)\b[\s\S]{0,80}\b(?:attack(?:ed|s|ing)?|ambush(?:ed|es|ing)?|bomb(?:ed|s|ing)?|shoot(?:ing|s|ers?|out)?|target(?:ed|s|ing)?)\b[\s\S]{0,80}\b(?:troops?|soldiers?|army|police|officers?|convoy|base|barracks?|station)\b/i;
const ABSOLUTE_DATE_PATTERN = /\b(?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:st|nd|rd|th)?(?:,)?\s+20\d{2}\b|\b\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:,)?\s+20\d{2}\b/i;

function escapeRegex(value: string): string { return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"); }
function field(xml: string, tag: string): string { return decodeHtml(xml.match(new RegExp(`<${tag}(?:\\s[^>]*)?>([\\s\\S]*?)<\\/${tag}>`, "i"))?.[1] || ""); }

function parseFeed(xml: string): FeedItem[] {
  const blocks = xml.match(/<(?:item|entry)\b[\s\S]*?<\/(?:item|entry)>/gi) || [];
  return blocks.map(block => {
    const href = block.match(/<link[^>]+href=["']([^"']+)["']/i)?.[1];
    const url = href || field(block, "link") || field(block, "guid");
    return { title: field(block, "title"), url: url.trim(), publishedAt: new Date(field(block, "pubDate") || field(block, "published") || field(block, "updated")) };
  }).filter(item => item.title && /^https?:\/\//i.test(item.url) && !Number.isNaN(item.publishedAt.getTime()));
}

function meta(html: string, name: string): string {
  const escaped = escapeRegex(name);
  const direct = new RegExp(`<meta[^>]+(?:property|name)=["']${escaped}["'][^>]+content=["']([^"']+)["'][^>]*>`, "i");
  const reversed = new RegExp(`<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["']${escaped}["'][^>]*>`, "i");
  return decodeHtml(html.match(direct)?.[1] || html.match(reversed)?.[1] || "");
}
/**
 * Every description the page declares, from every tag: two SEO plugins can each
 * write a set, and only one of them may carry the article's real opening.
 */
function descriptionsOf(html: string): string[] {
  return (html.match(/<meta\b[^>]*>/gi) || [])
    .filter((tag) => /(?:property|name)=["'](?:og:|twitter:)?description["']/i.test(tag))
    .map((tag) => decodeHtml(tag.match(/\bcontent=(["'])([\s\S]*?)\1/i)?.[2] || ""))
    .filter(Boolean);
}
function articleText(paragraphs: string[]): string { return paragraphs.join(" ").slice(0, 8000); }
function articleLead(paragraphs: string[]): string { return paragraphs.slice(0, 4).join(" ").slice(0, 2800); }

export function extractArticleParts(html: string, fallbackTitle: string): { title: string; description: string; lead: string; text: string; body: string } {
  const title = meta(html, "og:title") || fallbackTitle;
  const description = meta(html, "description") || meta(html, "og:description");
  const paragraphs = articleParagraphs(html, title, descriptionsOf(html));
  const lead = `${title}. ${description}. ${articleLead(paragraphs)}`.slice(0, 6000);
  // Body paragraphs only: the title and description are part of the identity hash,
  // so anything that quotes them would be quoting the match back at itself.
  // A named article element holds the article only, so a long one is kept whole.
  const body = ARTICLE_CONTAINER.test(html) ? paragraphs.join(" ").slice(0, 20000) : articleText(paragraphs);
  const text = `${lead}. ${body}`;
  return { title, description, lead, text, body };
}

/**
 * Extract the article's real publication date from common meta surfaces. The
 * search-led collector needs this because relative date language ("yesterday")
 * must be anchored to when the article was published, never to "now".
 */
export function extractPublishedAt(html: string): Date | null {
  const patterns = [
    /<meta[^>]+(?:property|name)=["'](?:article:published_time|og:published_time|published_time|pubdate|publish-date|date)["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+(?:property|name)=["'](?:article:published_time|og:published_time|published_time|pubdate|publish-date|date)["']/i,
    /<meta[^>]+itemprop=["']datePublished["'][^>]+content=["']([^"']+)["']/i,
    /<meta[^>]+content=["']([^"']+)["'][^>]+itemprop=["']datePublished["']/i,
    /["']datePublished["']\s*:\s*["']([^"']+)["']/i,
    /<time[^>]+itemprop=["']datePublished["'][^>]+datetime=["']([^"']+)["']/i,
    /<time[^>]+datetime=["']([^"']+)["'][^>]+itemprop=["']datePublished["']/i,
    /<time[^>]+class=["'][^"']*(?:publish|posted|entry-date)[^"']*["'][^>]+datetime=["']([^"']+)["']/i,
    /<(?:article|div)[^>]+data-(?:published|publish-date|date-published)=["']([^"']+)["']/i,
  ];
  for (const pattern of patterns) {
    const match = html.match(pattern);
    if (!match?.[1]) continue;
    const parsed = new Date(decodeHtml(match[1]));
    if (!Number.isNaN(parsed.getTime())) return parsed;
  }
  return null;
}

export function sourceLedAdmissionRejection(title: string, lead: string): string | null {
  if (ROUNDUP_HEADLINE_PATTERN.test(title)) return "roundup or newspaper-summary headline, not a specific incident";

  // A denial, dismissal or fact-check headline ("Police dismiss church attack
  // claims") is not itself an original qualifying incident.
  if (DENIAL_HEADLINE_PATTERN.test(title)) return "denial, dismissal or fact-check headline, not an original incident";

  const hasEventHeadline = DIRECT_EVENT_HEADLINE_PATTERN.test(title) || VICTIM_OUTCOME_HEADLINE_PATTERN.test(title);
  if (!hasEventHeadline) return "headline is not specific to an original armed/security incident";

  // A rescue/release headline is follow-up evidence unless its lead supplies
  // the original event date. Otherwise the feed publication date would create
  // a false new incident.
  if (/\b(?:rescue|rescued|release|released|freed|recovered|recovery)\b/i.test(title) && !ABSOLUTE_DATE_PATTERN.test(lead)) {
    return "rescue or release headline does not identify the original incident date";
  }

  // A security-force operation is not itself a public incident. Keep it out
  // unless the headline describes hostile harm to security personnel, or the
  // rescue branch above has established that this is tied to an original event.
  if (SECURITY_OPERATION_HEADLINE_PATTERN.test(title) &&
      !VICTIM_OUTCOME_HEADLINE_PATTERN.test(title) &&
      !HOSTILE_ATTACK_ON_SECURITY_HEADLINE_PATTERN.test(title)) {
    return "security-force operation or operational result without a qualifying victim attack";
  }

  return null;
}

export function isFreeSourceIngestionEnabled(): boolean {
  return FREE_SOURCE_INGEST_ENABLED;
}

export type ExtractedIncidentDate = {
  date: Date;
  datePrecision: "exact_day" | "date_range";
  dateRange?: { start: Date; end: Date };
  evidence: string;
  /** Set when the range comes from a briefing that covers "the past N hours" up to a named release day. */
  basis?: "briefing_window";
};

const MONTH_INDEX: Record<string, number> = {
  january: 0, february: 1, march: 2, april: 3, may: 4, june: 5,
  july: 6, august: 7, september: 8, october: 9, november: 10, december: 11,
};
const WEEKDAY_INDEX: Record<string, number> = {
  sunday: 0, monday: 1, tuesday: 2, wednesday: 3, thursday: 4, friday: 5, saturday: 6,
};

function lagosPublicationDay(publishedAt: Date): Date {
  const lagosDate = new Date(publishedAt.getTime() + 60 * 60 * 1000);
  return new Date(Date.UTC(lagosDate.getUTCFullYear(), lagosDate.getUTCMonth(), lagosDate.getUTCDate()));
}

function recentWeekday(name: string, publishedAt: Date, forcePreviousWeek = false): Date {
  const publicationDay = lagosPublicationDay(publishedAt);
  let offset = (publicationDay.getUTCDay() - WEEKDAY_INDEX[name.toLowerCase()] + 7) % 7;
  if (forcePreviousWeek && offset === 0) offset = 7;
  return new Date(publicationDay.getTime() - offset * 86_400_000);
}

function validUtcDate(year: number, month: number, day: number): Date | null {
  const value = new Date(Date.UTC(year, month, day));
  return value.getUTCFullYear() === year && value.getUTCMonth() === month && value.getUTCDate() === day ? value : null;
}

// A political or institutional body reacting to an attack ("The Senate Wednesday
// called for...", "at plenary on Wednesday") dates its own sitting, not the
// attack. One word of slack allows "Governor Yahaya on Monday"; two would catch
// "governor survives ambush on Friday". A possessive ("governor's convoy") is a
// victim, not a reacting body.
const REACTION_ACTOR_BEFORE = /\b(?:senate|house of representatives|house of assembly|state assembly|national assembly|reps|plenary|governor)\b(?!['’]s)(?:\s+[\w.'’-]+)?\s+(?:on\s+)?$/i;
const DATE_INTRODUCER_BEFORE = /(?:\b(?:on|of|since|until|dated|from|by|the)|\b(?:monday|tuesday|wednesday|thursday|friday|saturday|sunday),?)\s*$/i;

function followsReactionActor(text: string, index: number): boolean {
  const before = text.slice(Math.max(0, index - 80), index);
  const boundary = Math.max(before.lastIndexOf(". "), before.lastIndexOf("! "), before.lastIndexOf("? "));
  const clause = boundary >= 0 ? before.slice(boundary + 2) : before;
  return REACTION_ACTOR_BEFORE.test(`${clause.trimEnd()} `);
}

/**
 * A full date that equals the publication day and is not introduced by "on",
 * "of", a weekday or similar is the page's own dateline ("... community..
 * October 28, 2026 Taiye Odewale"), not an event date.
 */
function looksLikeDateline(text: string, matchIndex: number, matched: string, parsed: Date | null, publicationDay: Date | null): boolean {
  if (!parsed || !publicationDay || parsed.getTime() !== publicationDay.getTime()) return false;
  if (/^on\s/i.test(matched)) return false;
  return !DATE_INTRODUCER_BEFORE.test(text.slice(Math.max(0, matchIndex - 24), matchIndex));
}

/**
 * Extract an exact event day or bounded event period. Relative expressions are
 * accepted only when a reliable source publication timestamp is available.
 */
export function dateEvidenceFromText(text: string, publishedAt: Date | null = null): ExtractedIncidentDate | null {
  return scanEventDate(text, publishedAt).result;
}

/**
 * True when the text carries date cues but every one of them was refused as a
 * dateline or as the sitting of a reacting body. Used to stop a model-quoted
 * "date evidence" from smuggling such a date back in.
 */
export function hasOnlyNonEventDates(text: string, publishedAt: Date | null = null): boolean {
  const scan = scanEventDate(text, publishedAt);
  return scan.result === null && scan.skippedNonEvent;
}

const BRIEFING_WINDOW_PATTERN = /\b(?:in|within|over|during)\s+the\s+(?:past|last|preceding)\s+(?:(\d{1,3}|one|two|three|four|five|six|seven|twenty[- ]four|forty[- ]eight|seventy[- ]two)\s+(hours?|days?)|(week))\b/gi;
const BRIEFING_WINDOW_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7,
  "twenty-four": 24, "twenty four": 24, "forty-eight": 48, "forty eight": 48, "seventy-two": 72, "seventy two": 72,
};
// The release has to be stated as a release: a window sentence with no reporting
// word ("tension has risen in the past 72 hours") is not a briefing period.
const BRIEFING_CUE_PATTERN = /\b(?:said|says|disclosed|revealed|confirmed|stated|announced|released|briefing|statement|update|press\s+conference|told)\b/i;
const BRIEFING_MAX_DAYS = 7;

function sentenceBounds(text: string): Array<{ start: number; end: number }> {
  const bounds: Array<{ start: number; end: number }> = [];
  let start = 0;
  for (const match of text.matchAll(/[.!?]+(?:\s+|$)/g)) {
    const end = (match.index ?? 0) + match[0].length;
    bounds.push({ start, end });
    start = end;
  }
  if (start < text.length) bounds.push({ start, end: text.length });
  return bounds;
}

/**
 * A police or official briefing often lists incidents "in the past 72 hours" and
 * gives no day for any of them. The only honest date is the period the briefing
 * covers: from the release day minus that period to the release day. The release
 * day must be named next to the window (same, previous or next sentence) and be the
 * only day named there, so a page dateline or the publication date is never used
 * as the anchor. Windows longer than a week are not briefings and are refused.
 */
export function briefingWindowFromText(text: string, publishedAt: Date | null): ExtractedIncidentDate | null {
  const publicationDay = publishedAt && !Number.isNaN(publishedAt.getTime()) ? lagosPublicationDay(publishedAt) : null;
  const sentences = sentenceBounds(text);
  const monthName = "January|February|March|April|May|June|July|August|September|October|November|December";
  for (const window of text.matchAll(BRIEFING_WINDOW_PATTERN)) {
    const windowStart = window.index ?? 0;
    const windowEnd = windowStart + window[0].length;
    const amountToken = (window[1] || "").toLowerCase();
    const amount = window[3] ? 1 : /^\d+$/.test(amountToken) ? Number(amountToken) : BRIEFING_WINDOW_WORDS[amountToken];
    if (!amount) continue;
    const unit = window[3] ? "week" : (window[2] || "").toLowerCase();
    const days = unit === "week" ? 7 : unit.startsWith("hour") ? Math.ceil(amount / 24) : amount;
    if (days < 1 || days > BRIEFING_MAX_DAYS) continue;

    const sentenceIndex = sentences.findIndex((sentence) => windowStart >= sentence.start && windowStart < sentence.end);
    if (sentenceIndex < 0) continue;
    const regionStart = sentences[Math.max(0, sentenceIndex - 1)].start;
    const regionEnd = sentences[Math.min(sentences.length - 1, sentenceIndex + 1)].end;
    const region = text.slice(regionStart, regionEnd);
    if (!BRIEFING_CUE_PATTERN.test(region)) continue;

    const releaseDays: Array<{ day: Date; start: number; end: number }> = [];
    let unresolved = false;
    for (const found of region.matchAll(new RegExp(`\\b((?:${monthName})\\s+(\\d{1,2})(?:st|nd|rd|th)?,?\\s+(20\\d{2})|(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthName}),?\\s+(20\\d{2}))\\b`, "gi"))) {
      const month = found[0].match(new RegExp(monthName, "i"))?.[0] || "";
      const day = validUtcDate(Number(found[3] || found[6]), MONTH_INDEX[month.toLowerCase()], Number(found[2] || found[4]));
      if (!day) { unresolved = true; continue; }
      releaseDays.push({ day, start: regionStart + (found.index ?? 0), end: regionStart + (found.index ?? 0) + found[0].length });
    }
    for (const found of region.matchAll(/\b(last|next)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
      if (!publishedAt || Number.isNaN(publishedAt.getTime()) || (found[1] || "").toLowerCase() === "next") { unresolved = true; continue; }
      const day = recentWeekday(found[2], publishedAt, (found[1] || "").toLowerCase() === "last");
      releaseDays.push({ day, start: regionStart + (found.index ?? 0), end: regionStart + (found.index ?? 0) + found[0].length });
    }
    const distinct = new Set(releaseDays.map((entry) => entry.day.getTime()));
    if (unresolved || distinct.size !== 1) continue;
    const release = releaseDays[0].day;
    if (publicationDay && release > publicationDay) continue;
    const start = new Date(release.getTime() - days * 86_400_000);
    const spanStart = Math.min(windowStart, ...releaseDays.map((entry) => entry.start));
    const spanEnd = Math.max(windowEnd, ...releaseDays.map((entry) => entry.end));
    return {
      date: start,
      datePrecision: "date_range",
      dateRange: { start, end: release },
      evidence: text.slice(spanStart, spanEnd).trim(),
      basis: "briefing_window",
    };
  }
  return null;
}

function scanEventDate(text: string, publishedAt: Date | null): { result: ExtractedIncidentDate | null; skippedNonEvent: boolean } {
  let skippedNonEvent = false;
  const result = scanEventDateInner(text, publishedAt, () => { skippedNonEvent = true; });
  return { result, skippedNonEvent };
}

function scanEventDateInner(text: string, publishedAt: Date | null, markSkipped: () => void): ExtractedIncidentDate | null {
  const monthName = "January|February|March|April|May|June|July|August|September|October|November|December";
  const datePart = `(?:(?:${monthName})\\s+\\d{1,2}(?:st|nd|rd|th)?(?:,?\\s+20\\d{2})?|\\d{1,2}(?:st|nd|rd|th)?\\s+(?:${monthName})(?:,?\\s+20\\d{2})?)`;
  const range = text.match(new RegExp(`\\b(?:between|from|during)\\s+(${datePart})\\s*(?:-|–|—|to|through|until|and)\\s*(${datePart})\\b`, "i"))
    || text.match(new RegExp(`\\b(${datePart})\\s*(?:-|–|—|to|through|until)\\s*(${datePart})\\b`, "i"));
  if (range) {
    const explicitYears = [...range[0].matchAll(/20\d{2}/g)].map((match) => Number(match[0]));
    const anchorYear = explicitYears.at(-1) ?? (publishedAt && !Number.isNaN(publishedAt.getTime()) ? lagosPublicationDay(publishedAt).getUTCFullYear() : null);
    if (anchorYear) {
      const parsePart = (value: string) => {
        const monthFirst = value.match(new RegExp(`(${monthName})\\s+(\\d{1,2})(?:st|nd|rd|th)?(?:,?\\s+(20\\d{2}))?`, "i"));
        const dayFirst = value.match(new RegExp(`(\\d{1,2})(?:st|nd|rd|th)?\\s+(${monthName})(?:,?\\s+(20\\d{2}))?`, "i"));
        const month = monthFirst?.[1] || dayFirst?.[2];
        const day = Number(monthFirst?.[2] || dayFirst?.[1]);
        const year = Number(monthFirst?.[3] || dayFirst?.[3] || anchorYear);
        return month ? validUtcDate(year, MONTH_INDEX[month.toLowerCase()], day) : null;
      };
      let start = parsePart(range[1]);
      const end = parsePart(range[2]);
      if (start && end && start > end && !/20\d{2}/.test(range[1])) {
        start = validUtcDate(end.getUTCFullYear() - 1, start.getUTCMonth(), start.getUTCDate());
      }
      const publicationDay = publishedAt && !Number.isNaN(publishedAt.getTime()) ? lagosPublicationDay(publishedAt) : null;
      if (start && end && start <= end && (!publicationDay || end <= publicationDay)) {
        return { date: start, datePrecision: "date_range", dateRange: { start, end }, evidence: range[0] };
      }
    }
    return null;
  }

  const weekdayRange = text.match(/\b(?:overnight|between|from)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+night)?\s+(?:into|through|to|until|and)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i)
    || text.match(/\b(monday|tuesday|wednesday|thursday|friday|saturday|sunday)(?:\s+night)?\s+(?:into|through|to|until)\s+(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/i);
  if (weekdayRange && publishedAt && !Number.isNaN(publishedAt.getTime()) && hasSecurityIncidentSignal(text)) {
    const end = recentWeekday(weekdayRange[2], publishedAt);
    let start = recentWeekday(weekdayRange[1], publishedAt);
    if (start > end) start = new Date(start.getTime() - 7 * 86_400_000);
    if ((end.getTime() - start.getTime()) / 86_400_000 <= 2) {
      return { date: start, datePrecision: "date_range", dateRange: { start, end }, evidence: weekdayRange[0] };
    }
    return null;
  }

  // Ahead of single days: in a briefing, the only named day is usually the release
  // ("police said on Monday"), which is the end of the period, not the event day.
  if (hasSecurityIncidentSignal(text)) {
    const briefing = briefingWindowFromText(text, publishedAt);
    if (briefing) return briefing;
  }

  const publicationDay = publishedAt && !Number.isNaN(publishedAt.getTime()) ? lagosPublicationDay(publishedAt) : null;
  const parseAbsolute = (value: string): Date | null => {
    const cleaned = value.replace(/(\d)(?:st|nd|rd|th)\b/i, "$1");
    const pieces = cleaned.match(new RegExp(`^(?:(${monthName})\\s+(\\d{1,2}),?\\s+(20\\d{2})|(\\d{1,2})\\s+(${monthName}),?\\s+(20\\d{2}))$`, "i"));
    const month = pieces ? (pieces[1] || pieces[5]) : "";
    const day = pieces ? Number(pieces[2] || pieces[4]) : NaN;
    const year = pieces ? Number(pieces[3] || pieces[6]) : NaN;
    return month ? validUtcDate(year, MONTH_INDEX[month.toLowerCase()], day) : null;
  };
  let absolute: RegExpMatchArray | null = null;
  let absoluteParsed: Date | null = null;
  for (const found of text.matchAll(/\b(?:on\s+)?((?:January|February|March|April|May|June|July|August|September|October|November|December)\s+\d{1,2}(?:st|nd|rd|th)?(?:,)?\s+(?:20)\d{2}|\d{1,2}\s+(?:January|February|March|April|May|June|July|August|September|October|November|December)(?:,)?\s+(?:20)\d{2})\b/gi)) {
    const index = found.index ?? 0;
    const parsed = parseAbsolute(found[1]);
    if (followsReactionActor(text, index + found[0].length - found[1].length) || looksLikeDateline(text, index, found[0], parsed, publicationDay)) {
      markSkipped();
      continue;
    }
    absolute = found;
    absoluteParsed = parsed;
    break;
  }
  if (absolute) {
    if (absoluteParsed && (!publicationDay || absoluteParsed <= publicationDay)) return { date: absoluteParsed, datePrecision: "exact_day", evidence: absolute[0] };
    return null;
  }
  let relative: RegExpMatchArray | null = null;
  for (const found of text.matchAll(/\b(today|yesterday)\b/gi)) {
    if (followsReactionActor(text, found.index ?? 0)) { markSkipped(); continue; }
    relative = found;
    break;
  }
  if (relative && publishedAt && !Number.isNaN(publishedAt.getTime()) && hasSecurityIncidentSignal(text)) {
    const lagosDate = lagosPublicationDay(publishedAt);
    const dayOffset = relative[1].toLowerCase() === "yesterday" ? 1 : 0;
    const date = new Date(Date.UTC(lagosDate.getUTCFullYear(), lagosDate.getUTCMonth(), lagosDate.getUTCDate() - dayOffset));
    return { date, datePrecision: "exact_day", evidence: relative[0] };
  }
  let weekday: RegExpMatchArray | null = null;
  for (const found of text.matchAll(/\b(last|this|next)?\s*(monday|tuesday|wednesday|thursday|friday|saturday|sunday)\b/gi)) {
    if (followsReactionActor(text, (found.index ?? 0) + found[0].length - found[2].length)) { markSkipped(); continue; }
    weekday = found;
    break;
  }
  if (weekday && publishedAt && !Number.isNaN(publishedAt.getTime()) && hasSecurityIncidentSignal(text)) {
    const qualifier = (weekday[1] || "").toLowerCase();
    if (qualifier === "next") return null;
    const date = recentWeekday(weekday[2], publishedAt, qualifier === "last");
    const publicationDay = lagosPublicationDay(publishedAt);
    const daysSinceMonday = (publicationDay.getUTCDay() + 6) % 7;
    const currentWeekStart = new Date(publicationDay.getTime() - daysSinceMonday * 86_400_000);
    if (qualifier === "this" && date < currentWeekStart) return null;
    return { date, datePrecision: "exact_day", evidence: weekday[0] };
  }
  return null;
}

export function dateFromText(text: string, publishedAt: Date | null = null): Date | null {
  return dateEvidenceFromText(text, publishedAt)?.date || null;
}
export function hasSecurityIncidentSignal(text: string): boolean {
  if (!SECURITY_INCIDENT_PATTERN.test(text)) return false;
  return !NON_SECURITY_DISASTER_PATTERN.test(text) || /\b(attack|ambush|kidnap|abduct|raid|shoot|gunmen|bandits?|insurgents?|terrorists?|militants?|boko\s+haram|iswap|ied|clash|massacre|herdsmen|cultists?)\b/i.test(text);
}

export function extractState(text: string): string | null {
  for (const match of text.matchAll(STATE_PATTERN)) {
    const raw = match[1];
    const normalized = /abuja|federal capital/i.test(raw) ? "FCT" : normalizeStateName(raw);
    if (!STATES.includes(normalized as (typeof STATES)[number])) continue;
    if (isSupportedStateMention(text, match.index ?? 0, raw, Boolean(match[2]), normalized)) {
      return normalized;
    }
  }
  return null;
}

function isSupportedStateMention(text: string, index: number, raw: string, hasStateSuffix: boolean, normalized: string): boolean {
  if (normalized === "FCT" || hasStateSuffix || !AMBIGUOUS_STATE_NAMES.has(normalized)) return true;
  if (raw !== normalized) return false;
  const context = text.slice(Math.max(0, index - 80), index + raw.length + 80);
  return NIGERIAN_LOCATION_CONTEXT_PATTERN.test(context);
}
function extractTown(title: string, state: string): string | null {
  const location = title.match(/\b(?:in|at|near)\s+([A-Z][A-Za-z'’-]{2,}(?:\s+[A-Z][A-Za-z'’-]{2,}){0,2})(?:,|\s+in)?/);
  const town = location?.[1]?.trim();
  if (!town || new RegExp(`^${escapeRegex(state)}$`, "i").test(town)) return null;
  if (/\b(?:attacks?|ambush|clash|gunmen|bandits?|fresh|recent|multiple|separate|another|communal|reprisal|suspected|hoodlums?)\b/i.test(town)) return null;
  return /^(nigeria|community|village|state)$/i.test(town) ? null : town;
}
export function extractGroup(text: string): string { if (/boko\s+haram/i.test(text)) return "Boko Haram"; if (/\biswap\b/i.test(text)) return "ISWAP"; if (/\bipob|\besn\b/i.test(text)) return "IPOB/ESN"; if (/\bbandits?\b/i.test(text)) return "Bandits"; if (/\bherdsmen\b/i.test(text)) return "Herdsmen"; if (/\bcultists?\b/i.test(text)) return "Cultists"; return "Unknown Gunmen"; }
function hashFor(attack: RawAttackData): string {
  const day = new Date(attack.date).toISOString().slice(0, 10);
  const town = attack.location.town?.toLowerCase() || "";
  const lga = attack.location.lga?.toLowerCase() || "";
  const fallback = attack.title.toLowerCase().replace(/[^a-z0-9\s]/g, " ").split(/\s+/).filter(token => token.length > 3).slice(0, 6).join("-");
  const locationKey = town && town !== "unknown" ? town : lga && lga !== "unknown" ? lga : fallback || "unknown-location";
  return crypto.createHash("sha256").update(`${day}|${attack.location.state.toLowerCase()}|${attack.location.precision || "exact"}|${locationKey}|${attack.group.toLowerCase()}`).digest("hex");
}

function extractLga(text: string): string | null {
  const match = text.match(/\b([A-Z][A-Za-z'’-]{2,}(?:\s+[A-Z][A-Za-z'’-]{2,}){0,2})\s+(?:Local Government Area|LGA|Local Govt\.?|Council Area)\b/);
  const lga = match?.[1]?.trim();
  return !lga || /^(the|a|an|in|of)$/i.test(lga) ? null : lga;
}

export function extractLocation(title: string, text: string, state: string): RawAttackData["location"] {
  const town = extractTown(title, state);
  const lga = extractLga(text);
  if (town) {
    const near = /\bnear\b/i.test(title);
    return {
      state,
      lga: lga || "Unknown",
      town,
      precision: near ? "surrounding_area" : "exact",
      notes: near ? "Source describes the incident as near the named place." : "",
    };
  }
  if (lga) {
    return {
      state,
      lga,
      town: "Unknown",
      precision: "approximate_lga",
      notes: "Source identifies the LGA but not the precise settlement.",
    };
  }
  return {
    state,
    lga: "Unknown",
    town: "Unknown",
    precision: "approximate_state",
    notes: "Source identifies the state but not the LGA or town.",
  };
}

const NUMBER_WORDS: Record<string, number> = {
  one: 1, two: 2, three: 3, four: 4, five: 5, six: 6, seven: 7, eight: 8, nine: 9, ten: 10,
  eleven: 11, twelve: 12, thirteen: 13, fourteen: 14, fifteen: 15, sixteen: 16, seventeen: 17, eighteen: 18, nineteen: 19, twenty: 20,
  thirty: 30, forty: 40, fifty: 50,
};
const NUMBER_WORD_PATTERN = Object.keys(NUMBER_WORDS).join("|");
const COUNT_PATTERN = `(?:\\d{1,4}|${NUMBER_WORD_PATTERN})`;
const SINGULAR_VICTIM_ROLES = "(?:village\\s+head|traditional\\s+ruler|monarch|king|chief|security\\s+commander|commander|pastor|priest|reverend|officer|soldier|policeman|driver|trader|farmer|youth|woman|child|boy|girl|father|mother|son|daughter)";

function parseCountToken(token: string): number | null {
  if (!token) return null;
  const lower = token.trim().toLowerCase();
  if (NUMBER_WORDS[lower] !== undefined) return NUMBER_WORDS[lower];
  const num = Number(lower);
  return Number.isFinite(num) && num >= 0 ? num : null;
}

export function extractCasualtyAssessment(text: string, terms: string): CasualtyCountMetadata {
  const people = "(?:people|persons|villagers|residents|farmers|soldiers|police officers?|civilians?|students?|children|worshippers?|victims?|others|passengers?|travell?ers?|commuters?)?";
  const AUXILIARY = "(?:(?:have|has)\\s+(?:(?:reportedly|allegedly|also)\\s+)?been\\s+|(?:were|was|are|is)\\s+(?:(?:reportedly|allegedly|also)\\s+)?)*";
  const APPOSITIVE = "(?:,\\s*including\\s+[^,]+,)?";
  const ADVERB = "(?:reportedly|allegedly|confirmed|feared)?\\s*";

  // Pattern: "<count> kidnap victims" or "kidnap/abduction of <count>"
  if (/kidnap|abduct/i.test(terms)) {
    const kidnapVictims = text.match(new RegExp(`\\b(${COUNT_PATTERN})\\s+(?:kidnap|abducted?|abduction)\\s+victims?\\b`, "i"));
    if (kidnapVictims) {
      const value = parseCountToken(kidnapVictims[1]);
      if (value != null) {
        return { precision: "exact", min: value, max: value, estimate: value, sourceText: kidnapVictims[0] };
      }
    }
    const abductionOf = text.match(new RegExp(`\\b(?:abduction|kidnap(?:ping)?)\\s+of\\s+(${COUNT_PATTERN})\\b`, "i"));
    if (abductionOf) {
      const value = parseCountToken(abductionOf[1]);
      if (value != null) {
        return { precision: "exact", min: value, max: value, estimate: value, sourceText: abductionOf[0] };
      }
    }
  }

  // Pattern: "<count> <people> were <terms>"
  const counted = text.match(new RegExp(`\\b(?:(about|around|approximately|over|more\\s+than|at\\s+least|nearly)\\s+)?(${COUNT_PATTERN})\\s+${people}\\s*${APPOSITIVE}\\s*${AUXILIARY}\\s*${ADVERB}(?:${terms})\\b`, "i"));
  if (counted) {
    const value = parseCountToken(counted[2]);
    if (value != null) {
      const qualifier = counted[1]?.replace(/\s+/g, " ").toLowerCase();
      if (qualifier) {
        // An open-ended minimum ("at least 20", "more than 20") keeps the written
        // figure as the floor and no ceiling, so the UI shows 20+. Raising it, or
        // reporting a midpoint, states a number the outlet never committed to.
        if (/^(?:over|more than|at least)$/.test(qualifier)) {
          return { precision: "range", min: value, max: null, estimate: value, sourceText: counted[0] };
        }
        const min = Math.max(0, Math.floor(value * 0.9));
        const max = /nearly/.test(qualifier) ? value : Math.ceil(value * 1.1);
        return { precision: "estimate", min, max, estimate: value, sourceText: counted[0] };
      }
      return { precision: "exact", min: value, max: value, estimate: value, sourceText: counted[0] };
    }
  }

  // Pattern: "<terms> <count> <people>"
  const verbFirst = text.match(new RegExp(`\\b(?:${terms})\\s+(?:(about|around|approximately|over|more\\s+than|at\\s+least|nearly)\\s+)?(${COUNT_PATTERN})\\s+${people}`, "i"));
  if (verbFirst) {
    const value = parseCountToken(verbFirst[2]);
    if (value != null) {
      const qualifier = verbFirst[1]?.replace(/\s+/g, " ").toLowerCase();
      if (qualifier) {
        if (/^(?:over|more than|at least)$/.test(qualifier)) {
          return { precision: "range", min: value, max: null, estimate: value, sourceText: verbFirst[0] };
        }
        const min = Math.max(0, Math.floor(value * 0.9));
        const max = /nearly/.test(qualifier) ? value : Math.ceil(value * 1.1);
        return { precision: "estimate", min, max, estimate: value, sourceText: verbFirst[0] };
      }
      return { precision: "exact", min: value, max: value, estimate: value, sourceText: verbFirst[0] };
    }
  }

  // Pattern: singular victim role (count = 1), e.g. "abduct village head", "kill security commander", "killed a local security commander"
  const ADJECTIVES = "(?:local|prominent|female|male|community|district)?\\s*";
  const singularPost = text.match(new RegExp(`\\b(?:${terms})\\s+(?:a|an|the|one)?\\s*${ADJECTIVES}(${SINGULAR_VICTIM_ROLES})\\b`, "i"));
  if (singularPost) {
    return { precision: "exact", min: 1, max: 1, estimate: 1, sourceText: singularPost[0] };
  }
  const singularPre = text.match(new RegExp(`\\b(?:a|an|the|one)\\s*${ADJECTIVES}(${SINGULAR_VICTIM_ROLES})\\s+${AUXILIARY}\\s*${ADVERB}(?:${terms})\\b`, "i"));
  if (singularPre) {
    return { precision: "exact", min: 1, max: 1, estimate: 1, sourceText: singularPre[0] };
  }

  // Pattern: range "<count> to <count> <people> were <terms>"
  const range = text.match(new RegExp(`\\b(${COUNT_PATTERN})\\s*(?:-|to)\\s*(${COUNT_PATTERN})\\s+${people}\\s*${APPOSITIVE}\\s*${AUXILIARY}\\s*${ADVERB}(?:${terms})\\b`, "i"));
  if (range) {
    const first = parseCountToken(range[1]);
    const second = parseCountToken(range[2]);
    if (first != null && second != null) {
      return { precision: "range", min: Math.min(first, second), max: Math.max(first, second), estimate: Math.round((first + second) / 2), sourceText: range[0] };
    }
  }

  const vague = text.match(new RegExp(`\\b(hundreds|dozens|scores)\\s+of\\s+${people}\\s*(?:were\\s+)?(?:${terms})\\b`, "i"));
  if (vague) {
    const word = vague[1].toLowerCase();
    const estimate = word === "hundreds" ? 200 : word === "scores" ? 40 : 24;
    return { precision: "estimate", min: word === "hundreds" ? 100 : word === "scores" ? 20 : 12, max: null, estimate, sourceText: vague[0] };
  }

  if (new RegExp(`\\b(?:no|zero|none|without(?:\\s+any)?)\\s+${people}\\s*(?:were\\s+)?(?:${terms})\\b`, "i").test(text)) {
    return { precision: "not_reported", min: 0, max: 0, estimate: 0 };
  }

  const impactWasReportedWithoutFigure = new RegExp(`\\b(?:${terms})\\b`, "i").test(text) || /\b(?:casualties?|victims?)\s+(?:were\s+)?(?:unknown|unclear|not known|unconfirmed)\b/i.test(text);
  return impactWasReportedWithoutFigure ? { precision: "unknown" } : { precision: "not_reported", min: 0, max: 0, estimate: 0 };
}

async function record(item: FeedItem, publisher: string, outcome: "published" | "merged" | "reference" | "rejected", reason: string, incidentDate?: Date | null, attackId?: unknown): Promise<void> {
  await SourceArticle.updateOne({ url: item.url }, { $setOnInsert: { url: item.url, publisher, title: item.title, publishedAt: item.publishedAt, outcome, reason, incidentDate: incidentDate || null, attackId: attackId || null } }, { upsert: true });
}
async function addAsReference(item: FeedItem, publisher: string, state: string, incidentDate: Date, group: string): Promise<boolean> {
  // Never attach an old article to a generic "Unknown Gunmen" record: the
  // date/state combination alone is not strong enough evidence of identity.
  if (group === "Unknown Gunmen") return false;
  const start = new Date(incidentDate); start.setUTCDate(start.getUTCDate() - 1);
  const end = new Date(incidentDate); end.setUTCDate(end.getUTCDate() + 1);
  const matches = await Attack.find({ _deleted: { $ne: true }, "location.state": state, group, date: { $gte: start, $lte: end } }).limit(2);
  if (matches.length !== 1) return false;
  if (!matches[0].sources.some((source: { url: string }) => source.url.replace(/\/$/, "") === item.url.replace(/\/$/, ""))) await Attack.findByIdAndUpdate(matches[0]._id, { $push: { sources: { url: item.url, title: item.title, publisher } } });
  await record(item, publisher, "reference", "Recent article referenced an already-recorded older incident.", incidentDate, matches[0]._id);
  return true;
}

async function processItem(item: FeedItem, publisher: string): Promise<"published" | "merged" | "reference" | "rejected"> {
  if (await SourceArticle.exists({ url: item.url })) return "rejected";
  const articleAgeHours = (Date.now() - item.publishedAt.getTime()) / 3_600_000;
  if (articleAgeHours < -2 || articleAgeHours > MAX_ARTICLE_AGE_HOURS) { await record(item, publisher, "rejected", "Article publication time is outside the fresh-source window."); return "rejected"; }
  const response = await fetch(item.url, { redirect: "follow", signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { "user-agent": "NigeriaAttackTracker/1.0 (+source-led OSINT collector)" } });
  if (!response.ok || !response.headers.get("content-type")?.includes("text/html")) { await record(item, publisher, "rejected", "Article could not be fetched as HTML."); return "rejected"; }
  const html = await response.text();
  const title = meta(html, "og:title") || item.title;
  const description = meta(html, "description") || meta(html, "og:description");
  const paragraphs = articleParagraphs(html, title, descriptionsOf(html));
  const lead = `${title}. ${description}. ${articleLead(paragraphs)}`.slice(0, 6000);
  const text = `${lead}. ${articleText(paragraphs)}`;
  const headlineRejection = sourceLedAdmissionRejection(title, lead);
  if (headlineRejection) { await record(item, publisher, "rejected", `Source-led admission gate: ${headlineRejection}.`); return "rejected"; }
  if (!hasSecurityIncidentSignal(lead)) { await record(item, publisher, "rejected", "No armed/security-incident language in the article headline and lead."); return "rejected"; }
  const scopeRejection = screenIncidentCandidate({ title, description: lead, group: extractGroup(lead) });
  if (scopeRejection) { await record(item, publisher, "rejected", `Non-incident scope gate: ${scopeRejection}.`); return "rejected"; }
  const state = extractState(lead); const incidentDateEvidence = dateEvidenceFromText(lead, item.publishedAt); const group = extractGroup(lead);
  if (!state || !incidentDateEvidence) { await record(item, publisher, "rejected", "Missing an explicit incident date or Nigerian state; publication date is never used as the incident date.", incidentDateEvidence?.date); return "rejected"; }
  const validatedIncidentDate = parseIncidentDate(incidentDateEvidence.date, `Free Collector: ${title}`);
  const incidentLatestDate = incidentDateEvidence.dateRange?.end || validatedIncidentDate;
  const incidentAgeDays = (Date.now() - incidentLatestDate.getTime()) / 86_400_000;
  if (incidentAgeDays > MAX_INCIDENT_AGE_DAYS || incidentAgeDays < -1 || RETROSPECTIVE_PATTERN.test(text)) {
    if (incidentDateEvidence.datePrecision === "exact_day" && !await addAsReference(item, publisher, state, validatedIncidentDate, group)) await record(item, publisher, "reference", "Retrospective or older incident: evidence only, never a new incident.", validatedIncidentDate);
    else if (incidentDateEvidence.datePrecision !== "exact_day") await record(item, publisher, "reference", "Older incident has a bounded date range and requires review before linking.", validatedIncidentDate);
    return "reference";
  }
  const location = extractLocation(title, lead, state);
  const casualtyMeta: CasualtyMetadata = {
    killed: extractCasualtyAssessment(lead, "kill(?:ed|s|ing)?|slay|slain|murder(?:ed|s|ing)?|shot\\s+dead"),
    injured: extractCasualtyAssessment(lead, "injur(?:ed|es|ing|y|ies)?|wound(?:ed|s|ing)?"),
    kidnapped: extractCasualtyAssessment(lead, "kidnap(?:ped|s|ping)?|abduct(?:ed|s|ing|ion|ions)?|hostage"),
    displaced: extractCasualtyAssessment(lead, "displace(?:d|s|ing)?|forced\\s+to\\s+flee"),
  };
  const normalizedImpact = normalizeCasualtyFields({}, casualtyMeta);
  const tags = ["source-led", group.toLowerCase().replace(/\W+/g, "-")];
  if (location.precision && location.precision !== "exact") tags.push("approximate-location");
  if (Object.values(casualtyMeta).some((meta) => meta?.precision === "estimate" || meta?.precision === "range")) tags.push("casualty-uncertainty");
  const attack: RawAttackData = { title, description: (description || articleLead(paragraphs) || articleText(paragraphs)).slice(0, 5000), date: validatedIncidentDate.toISOString(), datePrecision: incidentDateEvidence.datePrecision, dateRange: incidentDateEvidence.dateRange ? { start: incidentDateEvidence.dateRange.start.toISOString(), end: incidentDateEvidence.dateRange.end.toISOString() } : undefined, dateEvidence: incidentDateEvidence.evidence, location, group, casualties: normalizedImpact.casualties, casualtyMeta: normalizedImpact.casualtyMeta, civilianCasualties: true, sources: [{ url: item.url, title, publisher, publishedAt: item.publishedAt.toISOString() }], status: incidentDateEvidence.datePrecision !== "exact_day" || Object.values(casualtyMeta).some((meta) => meta?.precision === "range" || meta?.precision === "unknown") || location.precision !== "exact" ? "developing" : "unconfirmed", tags: incidentDateEvidence.datePrecision === "exact_day" ? tags : [...tags, "date-uncertainty"] };
  const hash = hashFor(attack); const existing = await Attack.findOne({ hash });
  if (existing) {
    const existingSource = existing.sources.find((source: { url: string; publishedAt?: Date | null }) => source.url.replace(/\/$/, "") === item.url.replace(/\/$/, ""));
    if (!existingSource) {
      await Attack.findByIdAndUpdate(existing._id, { $push: { sources: attack.sources[0] } });
    } else if (!existingSource.publishedAt) {
      await Attack.findOneAndUpdate(
        { _id: existing._id, "sources.url": existingSource.url },
        { $set: { "sources.$.publishedAt": item.publishedAt, updatedAt: new Date() } },
      );
    }
    await record(item, publisher, "merged", "Same incident fingerprint from another trusted source.", validatedIncidentDate, existing._id);
    return "merged";
  }
  const saved = await Attack.create({
    ...attack,
    hash,
    date: validatedIncidentDate,
    dateRange: attack.dateRange?.start && attack.dateRange?.end
      ? { start: new Date(attack.dateRange.start), end: new Date(attack.dateRange.end) }
      : undefined,
  }); await record(item, publisher, "published", "Recent incident date, state or LGA/location evidence, event language, and fresh source all passed.", validatedIncidentDate, saved._id); return "published";
}

export async function collectFreeIncidents(): Promise<FreeCollectionResult> {
  const result: FreeCollectionResult = {
    inspected: 0,
    published: 0,
    merged: 0,
    references: 0,
    rejected: 0,
    errors: 0,
    sourcesChecked: 0,
    sourcesSkipped: 0,
    sourceFailures: 0,
    disabled: false,
  };

  if (!FREE_SOURCE_INGEST_ENABLED) {
    console.warn("[Free Collector] Paused: set FREE_SOURCE_INGEST_ENABLED=true only after the source-led gate has been reviewed.");
    return { ...result, disabled: true };
  }

  await assertActiveAttackDateIntegrity("Free Collector preflight");

  const feeds = getVerifiedNewsFeeds();
  const healthRows = await SourceHealth.find({ feedUrl: { $in: feeds.map((feed) => feed.url) } }).lean();
  const pausedUrls = new Set(healthRows.filter((row) => row.status === "PAUSED").map((row) => row.feedUrl));
  const eligibleFeeds = feeds.filter((feed) => !pausedUrls.has(feed.url));
  result.sourcesSkipped = feeds.length - eligibleFeeds.length;

  // Keep source checks bounded and do not retry a failed feed in this run.
  // Persistent failures are recorded in SourceHealth and excluded next time.
  const discovered: Array<Array<{ item: FeedItem; publisher: string }>> = [];
  for (let index = 0; index < eligibleFeeds.length; index += FEED_CONCURRENCY) {
    const batch = eligibleFeeds.slice(index, index + FEED_CONCURRENCY);
    const batchResults = await Promise.all(batch.map(async (feed: RegisteredNewsFeed) => {
      result.sourcesChecked++;
      const checkedAt = new Date();
      let responseStatus: number | null = null;
      try {
        const response = await fetch(feed.url, { signal: AbortSignal.timeout(FETCH_TIMEOUT_MS), headers: { "user-agent": "NigeriaAttackTracker/1.0 (+source-led OSINT collector)" } });
        responseStatus = response.status;
        if (!response.ok) throw new Error(`Feed returned ${response.status}`);
        const items = parseFeed(await response.text())
          .slice(0, MAX_ITEMS_PER_FEED)
          .map((item) => ({ item, publisher: feed.publisher }));
        await SourceHealth.updateOne(
          { feedUrl: feed.url },
          { $set: { publisher: feed.publisher, host: feed.host, status: "PASS", lastHttpStatus: response.status, lastCheckedAt: checkedAt, pausedAt: null, lastReason: "DIRECT_FEED_ACCESS_OK", consecutiveFailures: 0 } },
          { upsert: true },
        );
        return items;
      } catch (error) {
        result.errors++;
        result.sourceFailures++;
        const reason = error instanceof Error ? error.message : "FEED_FETCH_FAILED";
        await SourceHealth.updateOne(
          { feedUrl: feed.url },
          { $set: { publisher: feed.publisher, host: feed.host, status: "PAUSED", lastHttpStatus: responseStatus, lastCheckedAt: checkedAt, pausedAt: checkedAt, lastReason: reason, consecutiveFailures: 1 } },
          { upsert: true },
        );
        console.error(`[Free Collector] Paused feed ${feed.publisher}:`, reason);
        return [] as Array<{ item: FeedItem; publisher: string }>;
      }
    }));
    discovered.push(...batchResults);
  }

  const seenUrls = new Set<string>();
  const articles = discovered.flat().filter(({ item }) => {
    const url = item.url.replace(/\/$/, "");
    if (seenUrls.has(url)) return false;
    seenUrls.add(url);
    return true;
  });

  for (let index = 0; index < articles.length; index += FEED_CONCURRENCY) {
    await Promise.all(articles.slice(index, index + FEED_CONCURRENCY).map(async ({ item, publisher }) => {
      if (await SourceArticle.exists({ url: item.url })) return;
      result.inspected++;
      try {
        const outcome = await processItem(item, publisher);
        if (outcome === "published") result.published++;
        else if (outcome === "merged") result.merged++;
        else if (outcome === "reference") result.references++;
        else result.rejected++;
      } catch (error) {
        result.errors++;
        console.error(`[Free Collector] Failed article ${item.url}:`, error);
      }
    }));
  }
  await assertActiveAttackDateIntegrity("Free Collector postflight");
  return result;
}
