/**
 * Search-engine-led discovery + free (non-AI) ingestion.
 *
 * Replaces the Gemini/VertexAI discovery path with a free-first search strategy
 * that mirrors the whole-year backfill: DuckDuckGo/Bing HTML search for free,
 * Brave Search API only as a fallback, direct article fetch with a Jina reader
 * fallback for 403s, and regex extraction of the incident fields. Ingestion
 * uses a SHA-256 dedup guard with source-URL and normalized same-town/date checks. Optional
 * DeepSeek cleanup can confirm candidates when configured.
 */

import { blockedPage, blockedReaderText, readerLimited, readerSlot } from "./article-access";
import crypto from "crypto";
import Attack from "./models/Attack";
import { NewsDiscoveryProvider, NewsDiscoveryResult, searchNews } from "./news-discovery";
import {
  RawAttackData,
  dateEvidenceFromText,
  extractArticleParts,
  extractCasualtyAssessment,
  extractGroup,
  extractLocation,
  extractPublishedAt,
  extractState,
  hasSecurityIncidentSignal,
  sourceLedAdmissionRejection,
} from "./free-news";
import { screenIncidentCandidate } from "./incident-scope";
import { CasualtyMetadata, normalizeCasualtyFields } from "./incident-uncertainty";
import { isSuppressedSourceHost } from "./news-source-registry";
import { assessIncidentDuplicate, cleanAndConfirmIncident, isDeepSeekCleanupEnabled, isDeepSeekCleanupMisconfigured } from "./deepseek";
import { incidentDateIntervalsOverlap, incidentDateKey, normalizeIncidentDate } from "./incident-date";
import { discoverRegisteredFeedArticles, type DiscoveryFeedFailure } from "./discovery-feeds";
import { isUnknownPlace, lgaCompatible, normalizePlaceTokens, placesPlausiblySame, sameLga, sameSpecificLocation } from "./location-identity";
import { titlesShareEvent } from "./event-signals";

/** Stored on a lead whose model check never happened. The queue never spends or dismisses these on its own. */
export const MODEL_UNAVAILABLE_REASON = "Model check unavailable; held until the model can verify this report";

export type SearchLedReviewLead = {
  url: string;
  title: string;
  publisher: string;
  reason: string;
  retryable: boolean;
  articleText?: string;
  publishedAt?: string;
  state?: string;
  candidates?: RawAttackData[];
};

export type SearchLedJurisdictionReport = {
  state: string;
  status: "PASS" | "RECOVERED" | "DEGRADED" | "FAILED";
  errors: string[];
  retries: number;
  resultCount: number;
};

export interface SearchLedReport {
  windowStart: string;
  windowEnd: string;
  lookbackHours: number;
  queriesRun: number;
  urlsDiscovered: number;
  urlsFetched: number;
  fetchRetries: number;
  fetchFailures: Array<{ url: string; title: string; publisher: string; error: string; retryable: boolean }>;
  searchFailures: Array<{ state: string; provider: NewsDiscoveryProvider; status: string; reason: string }>;
  candidates: number;
  rejected: number;
  rejectionReasons: Record<string, number>;
  reviewLeads: SearchLedReviewLead[];
  jurisdictions: SearchLedJurisdictionReport[];
  feedFailures: DiscoveryFeedFailure[];
  feedUrlsDiscovered: number;
  errors: number;
  braveFallbackCalls: number;
  deepseekCalls: number;
  deepseekConfirmed: number;
  deepseekRejected: number;
  deepseekErrors: number;
  /** Errors where no answer came back (HTTP error, timeout, network, missing key). */
  deepseekUnreachable: number;
  /** Error count by cause, for example { "HTTP 402": 37 }. */
  deepseekFailures: Record<string, number>;
  deepseekReviewRequired: number;
}

export interface SearchLedIngestResult {
  inserted: number;
  merged: number;
  errors: number;
  reviewRequired: Array<{ url: string; candidateTitle: string; existingId: string; reason: string }>;
}

interface ArticleParts {
  title: string;
  description: string;
  lead: string;
  text: string;
}

type DiscoverySource = { url: string; title: string; publisher: string; publishedAt?: Date };

const FETCH_TIMEOUT_MS = Number(process.env.SOURCE_FETCH_TIMEOUT_MS || 8000);
const SEARCH_RESULTS_PER_QUERY = Number(process.env.SEARCH_RESULTS_PER_QUERY || 10);
const SEARCH_FRESHNESS = (process.env.SEARCH_FRESHNESS as "day" | "week" | "month" | undefined) || "week";
const SEARCH_PUBLICATION_MAX_AGE_HOURS = Math.max(1, Number(process.env.SEARCH_PUBLICATION_MAX_AGE_HOURS || 168));
const ARTICLE_FETCH_CONCURRENCY = Math.max(1, Math.min(8, Number(process.env.FREE_SOURCE_CONCURRENCY || 4)));
const STATE_SCAN_CONCURRENCY = Math.max(1, Number(process.env.STATE_SCAN_CONCURRENCY || 3));
const BRAVE_CALL_LIMIT = Number(process.env.BRAVE_SEARCH_MAX_CALLS_PER_RUN || 40);
const USER_AGENT = "NigeriaAttackTracker/1.0 (+search-led OSINT collector)";
// How far apart two reports of one place may be and still reach the semantic
// duplicate check. This equals the widest scan window (WIDEST_SCAN_WINDOW_HOURS
// in incident-review.ts, which imports this module, so it is repeated here).
// A report whose date was mis-read by days must still be compared with the
// record it duplicates; the deterministic merge keeps its one-day tolerance.
const SEMANTIC_DUPLICATE_WINDOW_MS = 336 * 3_600_000;

function createReport(lookbackHours: number, windowEnd = new Date()): SearchLedReport {
  const minMs = windowEnd.getTime() - lookbackHours * 3_600_000;
  return {
    windowStart: new Date(minMs).toISOString(),
    windowEnd: windowEnd.toISOString(),
    lookbackHours,
    queriesRun: 0,
    urlsDiscovered: 0,
    urlsFetched: 0,
    fetchRetries: 0,
    fetchFailures: [],
    searchFailures: [],
    candidates: 0,
    rejected: 0,
    rejectionReasons: {},
    reviewLeads: [],
    jurisdictions: [],
    feedFailures: [],
    feedUrlsDiscovered: 0,
    errors: 0,
    braveFallbackCalls: 0,
    deepseekCalls: 0,
    deepseekConfirmed: 0,
    deepseekRejected: 0,
    deepseekErrors: 0,
    deepseekUnreachable: 0,
    deepseekFailures: {},
    deepseekReviewRequired: 0,
  };
}

function addReviewLead(report: SearchLedReport, lead: SearchLedReviewLead): void {
  if (report.reviewLeads.length >= 1000) return;
  const key = `${normalizeSourceUrl(lead.url)}|${lead.reason}`;
  if (report.reviewLeads.some((item) => `${normalizeSourceUrl(item.url)}|${item.reason}` === key)) return;
  report.reviewLeads.push({
    ...lead,
    articleText: lead.articleText?.slice(0, 12_000),
    candidates: lead.candidates?.map((candidate) => ({ ...candidate })),
  });
}

function buildQuery(state: string): string {
  // Keep the query Nigeria-specific and include victim outcomes as well as
  // attacker/event terms so reports are not missed when headlines omit "attack".
  // Provider freshness filters publication time. A current-month keyword would
  // hide late reports and catch-up events spanning a calendar boundary.
  return `Nigeria "${state}" attack OR ambush OR kidnapping OR abduction OR killed OR injured`;
}

export function isPublishedWithinDiscoveryHorizon(
  publishedAt: Date,
  latestAllowedMs: number,
  maxAgeHours = SEARCH_PUBLICATION_MAX_AGE_HOURS,
): boolean {
  const publishedMs = publishedAt.getTime();
  return Number.isFinite(publishedMs) && publishedMs <= latestAllowedMs && publishedMs >= latestAllowedMs - maxAgeHours * 3_600_000;
}

export function isTransientArticleFetchStatus(status: number): boolean {
  return status === 408 || status === 425 || status === 429 || status >= 500;
}

export function hashFor(candidate: RawAttackData): string {
  const title = (candidate.title || "").trim().toLowerCase();
  const normalizedDate = normalizeIncidentDate(candidate);
  const dateStr = normalizedDate?.datePrecision === "date_range"
    ? incidentDateKey(candidate)
    : new Date(candidate.date).toISOString().slice(0, 10);
  const state = (candidate.location.state || "").trim().toLowerCase();
  const lga = (candidate.location.lga || "").trim().toLowerCase();
  const town = (candidate.location.town || "").trim().toLowerCase();
  return crypto.createHash("sha256").update(`${title}|${dateStr}|${state}|${lga}|${town}`).digest("hex");
}

export function normalizeSourceUrl(value: string): string {
  try {
    const url = new URL(value.trim());
    url.hash = "";
    url.hostname = url.hostname.toLowerCase().replace(/^www\./, "");
    for (const key of [...url.searchParams.keys()]) {
      if (/^(utm_.+|fbclid|gclid|mc_cid|mc_eid|ref|source)$/i.test(key)) url.searchParams.delete(key);
    }
    url.pathname = url.pathname.replace(/\/+$/, "") || "/";
    return url.toString().replace(/\/$/, "").toLowerCase();
  } catch {
    return value.trim().replace(/\/+$/, "").toLowerCase();
  }
}

function casualtiesCompatible(a: RawAttackData["casualties"], b: RawAttackData["casualties"]): boolean {
  return (["killed", "injured", "kidnapped", "displaced"] as const).every((field) =>
    a?.[field] == null || b?.[field] == null || a[field] === b[field],
  );
}

export function mergeSourceMetadata(
  existing: Array<{ url: string; title?: string; publisher?: string; publishedAt?: Date | string | null; toObject?: () => Record<string, unknown> }>,
  incoming: RawAttackData["sources"],
): { sources: Array<Record<string, unknown>>; changed: boolean } {
  const sources = (existing || []).map((source) =>
    typeof source.toObject === "function" ? source.toObject() : { ...source },
  );
  let changed = false;
  for (const source of incoming || []) {
    const key = normalizeSourceUrl(source.url);
    if (!key) continue;
    const match = sources.find((item) => normalizeSourceUrl(String(item.url || "")) === key);
    if (!match) {
      sources.push({
        url: source.url,
        title: source.title || "",
        publisher: source.publisher || "",
        publishedAt: source.publishedAt ? new Date(source.publishedAt) : null,
      });
      changed = true;
    } else if (!match.publishedAt && source.publishedAt) {
      match.publishedAt = new Date(source.publishedAt);
      changed = true;
    }
  }
  return { sources, changed };
}

function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, "\\$&");
}

async function discoverForQuery(
  query: string,
  state: string,
  providers: NewsDiscoveryProvider[],
  budget: { braveCalls: number },
  report: SearchLedReport,
): Promise<{ results: NewsDiscoveryResult[]; braveFallbackUsed: boolean; hadFailure: boolean; succeeded: boolean }> {
  let hadFailure = false;
  let succeeded = false;
  for (const provider of providers) {
    if (provider === "brave" && (!process.env.BRAVE_SEARCH_API_KEY || budget.braveCalls >= BRAVE_CALL_LIMIT)) continue;
    if (provider === "brave") budget.braveCalls++;
    const res = await searchNews(query, { providers: provider, maxResults: SEARCH_RESULTS_PER_QUERY, freshness: SEARCH_FRESHNESS });
    for (const receipt of res.receipts) {
      if (receipt.status === "PASS") succeeded = true;
      if (receipt.status === "FAIL" || receipt.status === "BLOCKED") {
        hadFailure = true;
        report.searchFailures.push({ state, provider: receipt.provider, status: receipt.status, reason: receipt.reason });
      }
    }
    if (res.results.length > 0) return { results: res.results, braveFallbackUsed: provider === "brave", hadFailure, succeeded };
  }
  return { results: [], braveFallbackUsed: false, hadFailure, succeeded };
}

function absorbResults(
  results: NewsDiscoveryResult[],
  seenUrls: Set<string>,
  report: SearchLedReport,
): DiscoverySource[] {
  const urls: DiscoverySource[] = [];
  for (const r of results) {
    const key = normalizeSourceUrl(r.url);
    if (!key || seenUrls.has(key)) continue;
    if (isSuppressedSourceHost(r.url)) continue;
    seenUrls.add(key);
    report.urlsDiscovered++;
    // Search engines that return a publication date (DeepSeek does) hand it to
    // extraction. Without it a weekday-only report ("on Sunday") has no anchor
    // and is dropped as "no explicit incident date", which was the single cause
    // of every miss in the recall sample.
    const searchDate = r.date ? new Date(r.date) : null;
    urls.push({
      url: r.url,
      title: r.title,
      publisher: r.publisher,
      publishedAt: searchDate && Number.isFinite(searchDate.getTime()) ? searchDate : undefined,
    });
  }
  return urls;
}

/** Fisher-Yates shuffle so the capped Brave fallback rotates across states. */
function shuffle<T>(items: T[]): T[] {
  const out = [...items];
  for (let i = out.length - 1; i > 0; i--) {
    const j = Math.floor(Math.random() * (i + 1));
    [out[i], out[j]] = [out[j], out[i]];
  }
  return out;
}

async function applyDeepSeekCleanup(
  candidate: RawAttackData,
  parts: ArticleParts,
  report: SearchLedReport,
): Promise<RawAttackData[] | null> {
  const source = candidate.sources[0];
  const reviewContext = {
    url: source?.url || "",
    title: candidate.title,
    publisher: source?.publisher || "",
    articleText: parts.text,
    publishedAt: source?.publishedAt,
    state: candidate.location.state,
    candidates: [candidate],
  };
  const multiEventSignal = /\b(?:separate attacks?|separate incidents?|another separate|in separate|across (?:several|multiple|two|three|four) (?:communities|villages|states|locations)|in different (?:communities|villages|locations|states))\b/i.test(`${parts.title}. ${parts.lead}. ${parts.text}`);
  if (!isDeepSeekCleanupEnabled() && !isDeepSeekCleanupMisconfigured()) {
    if (multiEventSignal) {
      report.deepseekReviewRequired++;
      addReviewLead(report, { ...reviewContext, reason: "Multiple incidents indicated but DeepSeek cleanup is disabled", retryable: true });
      return null;
    }
    return [candidate];
  }
  report.deepseekCalls++;
  const result = await cleanAndConfirmIncident(candidate, `${parts.title}. ${parts.lead}. ${parts.text}`);
  if (result.failure) {
    // The regex candidate alone admits road crashes, foreign news and old events,
    // so an unchecked report is held, never inserted.
    report.deepseekErrors++;
    if (result.failure.unreachable) report.deepseekUnreachable++;
    report.deepseekFailures[result.failure.status] = (report.deepseekFailures[result.failure.status] || 0) + 1;
    report.deepseekReviewRequired++;
    addReviewLead(report, { ...reviewContext, reason: MODEL_UNAVAILABLE_REASON, retryable: true });
    return [];
  }
  if (result.reviewRequired) {
    report.deepseekReviewRequired++;
    addReviewLead(report, { ...reviewContext, reason: result.reason, retryable: true });
    return null;
  }
  const incidents = result.incidents || (result.incident ? [result.incident] : []);
  if (!result.confirmed || incidents.length === 0) {
    report.deepseekRejected++;
    addReviewLead(report, {
      ...reviewContext,
      reason: `DeepSeek ${result.classification || "rejection"}: ${result.reason}`,
      retryable: false,
    });
    if (process.env.SEARCH_LED_DEBUG === "true") console.log(`[search-led] deepseek rejected (${result.reason}): ${candidate.title}`);
    return null;
  }
  if (multiEventSignal && incidents.length < 2) {
    report.deepseekReviewRequired++;
    addReviewLead(report, { ...reviewContext, reason: "Article signals separate incidents but DeepSeek returned a single event", retryable: true });
    return null;
  }
  report.deepseekConfirmed++;
  return incidents;
}

async function fetchAndExtract(
  urls: DiscoverySource[],
  report: SearchLedReport,
  minMs: number,
  maxMs: number,
  publicationMaxAgeHours = report.lookbackHours,
  historical = false,
): Promise<RawAttackData[]> {
  const found: RawAttackData[] = [];
  for (let j = 0; j < urls.length; j += ARTICLE_FETCH_CONCURRENCY) {
    const chunk = urls.slice(j, j + ARTICLE_FETCH_CONCURRENCY);
    await Promise.all(
      chunk.map(async (u) => {
        const article = await fetchArticleHtml(u.url);
        report.fetchRetries += article.retries;
        if (!article.html) {
          report.errors++;
          const failure = { url: u.url, title: u.title, publisher: u.publisher, error: article.error, retryable: true };
          report.fetchFailures.push(failure);
          addReviewLead(report, { ...failure, reason: `Article fetch failed: ${article.error}` });
          return;
        }
        report.urlsFetched++;
        const parts = article.viaJina ? partsFromMarkdown(u.title, article.html) : extractArticleParts(article.html, u.title);
        const publishedAt = (article.viaJina ? readerPublishedAt(article.html) : extractPublishedAt(article.html)) || u.publishedAt || null;
        const candidate = buildCandidate(parts, u.url, u.publisher, publishedAt, maxMs, publicationMaxAgeHours, (reason) => {
          report.rejected++;
          report.rejectionReasons[reason] = (report.rejectionReasons[reason] || 0) + 1;
          if (isReviewableRejection(reason) && report.reviewLeads.length < 1000) {
            addReviewLead(report, {
              url: u.url,
              title: parts.title || u.title,
              publisher: u.publisher,
              reason,
              retryable: /publication date|relative incident date|no explicit incident date|no Nigerian state/i.test(reason),
              articleText: parts.text,
              publishedAt: publishedAt?.toISOString(),
              state: extractState(parts.lead) || undefined,
            });
          }
        });
        if (!candidate) {
          return;
        }
        const final = await applyDeepSeekCleanup(candidate, parts, report);
        if (final) {
          for (const incident of final) {
            const normalized = normalizeIncidentDate(incident);
            if (!normalized) {
              report.rejected++;
              addReviewLead(report, {
                url: u.url, title: incident.title, publisher: u.publisher,
                reason: "Incident has ambiguous or invalid date evidence", retryable: false,
                articleText: parts.text, publishedAt: publishedAt?.toISOString(),
                state: incident.location.state, candidates: [incident],
              });
              continue;
            }
            // A backfill asks for a historical event on purpose. The identity
            // gates still decide admission; only the now-relative window check
            // is skipped, and the caller bounds the event date itself.
            const inWindow = historical || incidentDateIntervalsOverlap(normalized, {
              interval: { start: new Date(minMs), end: new Date(maxMs) },
            });
            if (!inWindow) {
              report.rejected++;
              const lateReport = normalized.interval.end.getTime() < minMs;
              const reason = lateReport
                ? `Recent publication reports a supported event date outside the ${report.lookbackHours}-hour event window; retained as a late-report review lead`
                : "Supported event date is after the active scan window; retained for review";
              report.rejectionReasons[reason] = (report.rejectionReasons[reason] || 0) + 1;
              addReviewLead(report, {
                url: u.url, title: incident.title, publisher: u.publisher, reason, retryable: false,
                articleText: parts.text, publishedAt: publishedAt?.toISOString(),
                state: incident.location.state, candidates: [incident],
              });
              continue;
            }
            found.push(incident);
            report.candidates++;
          }
        } else {
          report.rejected++;
          const reason = "DeepSeek rejected or could not confirm candidate";
          report.rejectionReasons[reason] = (report.rejectionReasons[reason] || 0) + 1;
        }
      }),
    );
  }
  return found;
}

function isReviewableRejection(reason: string): boolean {
  return /no reliable publication date|relative incident date requires|no explicit incident date|no Nigerian state|original incident date/i.test(reason);
}

async function fetchWithRetry(url: string, timeoutMs: number, attempts = 2): Promise<{ response: Response | null; retries: number; error: string | null }> {
  let retries = 0;
  let lastError: string | null = null;
  for (let attempt = 0; attempt < attempts; attempt++) {
    try {
      const response = await fetch(url, {
        redirect: "follow",
        signal: AbortSignal.timeout(timeoutMs),
        headers: { "user-agent": USER_AGENT },
      });
      if (!isTransientArticleFetchStatus(response.status) || attempt === attempts - 1) {
        return {
          response,
          retries,
          error: response.ok ? null : `HTTP ${response.status}`,
        };
      }
      lastError = `HTTP ${response.status}`;
    } catch (error) {
      lastError = error instanceof Error ? error.message : String(error);
      if (attempt === attempts - 1) return { response: null, retries, error: lastError };
    }
    retries++;
    await new Promise((resolve) => setTimeout(resolve, 250 * retries));
  }
  return { response: null, retries, error: lastError || "request failed" };
}

/**
 * Fetch one article and return its readable BODY text.
 *
 * Exported for tools that need source evidence rather than a parsed record. It
 * reuses the collector's fetch path, including the Jina reader fallback. The title
 * and meta description are deliberately excluded: they are part of the identity
 * hash, so a quote from them would only repeat the reason the pair matched.
 * Newlines are preserved so a caller can split sentences and paragraphs.
 */
export async function fetchArticleText(
  url: string,
  fallbackTitle = "",
): Promise<{ text: string; title: string; viaJina: boolean } | null> {
  return (await readArticle(url, fallbackTitle)).article;
}

/** `fetchArticleText`, with the reason when the article could not be read. */
export async function readArticle(
  url: string,
  fallbackTitle = "",
): Promise<{ article: { text: string; title: string; viaJina: boolean } | null; error: string }> {
  let page = await fetchArticleHtml(url);
  let body = page.html ? readableBody(page.html, page.viaJina, fallbackTitle) : "";
  if (page.html && !page.viaJina && body.length < 200) {
    page = await fetchThroughReader(url, "no article text found on the page");
    body = page.html ? readableBody(page.html, true, fallbackTitle) : "";
  }
  if (body.length < 200) return { article: null, error: page.error || "too little article text" };
  return { article: { text: body.slice(0, 20000), title: fallbackTitle, viaJina: page.viaJina }, error: "" };
}

function readableBody(html: string, viaJina: boolean, fallbackTitle: string): string {
  if (!viaJina) return extractArticleParts(html, fallbackTitle).body.trim();
  // The reader prefixes metadata lines and flattens whitespace, which destroys
  // sentence boundaries. Strip the header block and keep the line structure.
  return html
    .split("\n")
    .filter((line) => !/^\s*(?:Title|URL Source|Final URL|Published Time|Markdown Content|Warning):/i.test(line))
    .join("\n")
    .replace(/^[#>*\-\s]+/gm, "")
    .replace(/[*_`]/g, "")
    .trim();
}

type FetchedArticle = { html: string | null; viaJina: boolean; retries: number; error: string };

async function fetchArticleHtml(url: string): Promise<FetchedArticle> {
  const direct = await fetchWithRetry(url, FETCH_TIMEOUT_MS);
  if (direct.response?.ok && (direct.response.headers.get("content-type") || "").includes("text/html")) {
    try {
      const html = await direct.response.text();
      const blocked = blockedPage(html, direct.response.headers);
      if (html.length > 200 && !blocked) {
        return { html, viaJina: false, retries: direct.retries, error: "" };
      }
      direct.error = blocked || "publisher returned too little content";
    } catch (error) {
      direct.error = error instanceof Error ? error.message : String(error);
    }
  } else if (direct.response?.headers.get("cf-mitigated") === "challenge") {
    direct.error = `bot check (HTTP ${direct.response.status})`;
  }
  const directError = direct.error || (direct.response ? `non-HTML content type ${direct.response.headers.get("content-type") || "unknown"}` : "direct request failed");
  return fetchThroughReader(url, directError, direct.retries);
}

async function fetchThroughReader(url: string, directError: string, directRetries = 0): Promise<FetchedArticle> {
  let retries = directRetries;
  let readerError = "";
  // A refusal for rate is waited out twice; anything else gets the usual retry.
  for (let attempt = 0; attempt < 3; attempt++) {
    await readerSlot();
    const reader = await fetchWithRetry(`https://r.jina.ai/${url}`, 20000, 1);
    if (reader.response?.status === 429) {
      readerLimited(reader.response);
      readerError = "rate limit reached";
      retries++;
      continue;
    }
    if (reader.response?.ok) {
      try {
        const text = await reader.response.text();
        const blocked = blockedReaderText(text);
        if (text.length > 200 && !blocked) return { html: text, viaJina: true, retries, error: "" };
        readerError = blocked || `reader returned too little content (${reader.response.status})`;
        break;
      } catch (error) {
        readerError = error instanceof Error ? error.message : String(error);
      }
    } else {
      readerError = reader.error || "reader request failed";
      if (reader.response && !isTransientArticleFetchStatus(reader.response.status)) break;
    }
    if (attempt > 0) break;
    retries++;
  }
  return { html: null, viaJina: false, retries, error: `publisher: ${directError}; reader: ${readerError}` };
}

function partsFromMarkdown(title: string, text: string): ArticleParts {
  const cleaned = text.replace(/\s+/g, " ").trim();
  return { title, description: "", lead: cleaned.slice(0, 6000), text: cleaned };
}

/** The Jina reader prefixes its markdown output with a "Published Time:" line. */
function readerPublishedAt(text: string): Date | null {
  const match = text.match(/Published Time:\s*([^\n]+)/i) || text.match(/published_time["']?\s*[:=]\s*["']?([^"'\n]+)/i);
  if (!match?.[1]) return null;
  const parsed = new Date(match[1].trim());
  return Number.isNaN(parsed.getTime()) ? null : parsed;
}

function buildCandidate(
  parts: ArticleParts,
  url: string,
  publisher: string,
  publishedAt: Date | null,
  maxMs: number,
  publicationMaxAgeHours: number,
  onReject: (reason: string) => void,
): RawAttackData | null {
  const { title, description, lead, text } = parts;
  const debug = process.env.SEARCH_LED_DEBUG === "true";
  const reject = (reason: string) => {
    onReject(reason);
    if (debug) console.log(`[search-led] reject (${reason}): ${title}`);
    return null;
  };
  const admissionRejection = sourceLedAdmissionRejection(title, lead);
  if (admissionRejection) return reject(admissionRejection);
  if (!hasSecurityIncidentSignal(lead)) return reject("no security-incident signal");

  // A source publication can predate an incident report or include a late
  // update. Bound its age to the search horizon, then use the reported event
  // date for admission. Explicit event dates remain usable without publish
  // metadata; relative dates still require a reliable publication timestamp.
  if (publishedAt && !isPublishedWithinDiscoveryHorizon(publishedAt, maxMs, publicationMaxAgeHours)) {
    return reject("published outside the configured discovery horizon");
  }

  const group = extractGroup(lead);
  const scopeRejection = screenIncidentCandidate({ title, description: lead, group });
  if (scopeRejection) return reject(scopeRejection);
  const state = extractState(lead);
  if (!state) return reject("no Nigerian state");

  const incidentDate = dateEvidenceFromText(lead, publishedAt);
  if (!incidentDate) {
    return reject(publishedAt && /\b(?:today|yesterday)\b/i.test(lead)
      ? "no explicit incident date"
      : !publishedAt && /\b(?:today|yesterday)\b/i.test(lead)
        ? "relative incident date requires a reliable publication date"
        : "no explicit incident date");
  }

  const location = extractLocation(title, lead, state);
  const narrative = `${title}. ${lead}`;
  const casualtyMeta: CasualtyMetadata = {
    killed: extractCasualtyAssessment(narrative, "kill(?:ed|s|ing)?|slay|slain|murder(?:ed|s|ing)?|shot\\s+dead"),
    injured: extractCasualtyAssessment(narrative, "injur(?:ed|es|ing|y|ies)?|wound(?:ed|s|ing)?"),
    kidnapped: extractCasualtyAssessment(narrative, "kidnap(?:ped|s|ping)?|abduct(?:ed|s|ing|ion|ions)?|hostage"),
    displaced: extractCasualtyAssessment(narrative, "displace(?:d|s|ing)?|forced\\s+to\\s+flee"),
  };
  const normalized = normalizeCasualtyFields({}, casualtyMeta);

  const tags = ["search-led", group.toLowerCase().replace(/\W+/g, "-")];
  if (location.precision && location.precision !== "exact") tags.push("approximate-location");
  const openEndedToll = Object.values(casualtyMeta).some(
    (m) => m?.precision === "estimate" || m?.precision === "range" || m?.precision === "unknown",
  );
  if (Object.values(casualtyMeta).some((m) => m?.precision === "estimate" || m?.precision === "range")) tags.push("casualty-uncertainty");
  // A toll the outlet states as a minimum or an approximation is still moving, so the
  // record starts at "developing" rather than "unconfirmed". The DeepSeek path applies
  // the same rule after it rebuilds the counts.
  const status = openEndedToll || location.precision !== "exact" ? "developing" : "unconfirmed";

  return {
    title,
    description: (description || lead || text).slice(0, 5000),
    date: incidentDate.date.toISOString(),
    datePrecision: incidentDate.datePrecision,
    dateRange: incidentDate.dateRange ? {
      start: incidentDate.dateRange.start.toISOString(),
      end: incidentDate.dateRange.end.toISOString(),
    } : undefined,
    dateEvidence: incidentDate.evidence,
    location,
    group,
    casualties: normalized.casualties,
    casualtyMeta: normalized.casualtyMeta,
    sources: [{ url, title, publisher, publishedAt: publishedAt?.toISOString() }],
    civilianCasualties: true,
    status: incidentDate.datePrecision === "exact_day" ? status : "developing",
    tags: incidentDate.datePrecision === "exact_day" ? tags : [...tags, "date-uncertainty"],
  };
}

/**
 * Discover candidate incidents across the given states within the trailing
 * `lookbackHours` window (default 168). Returns candidates plus a report; no
 * database writes happen here.
 */
export async function collectSearchLedIncidents(
  states: string[],
  lookbackHours = 168,
): Promise<{ attacks: RawAttackData[]; report: SearchLedReport }> {
  if (!Number.isFinite(lookbackHours) || lookbackHours < 1 || lookbackHours > 336) {
    throw new Error("lookbackHours must be between 1 and 336");
  }
  const windowEnd = new Date();
  const minMs = windowEnd.getTime() - lookbackHours * 3_600_000;
  const maxMs = windowEnd.getTime() + 2 * 3_600_000;
  const report = createReport(lookbackHours, windowEnd);
  const attacks: RawAttackData[] = [];
  const budget = { braveCalls: 0 };
  const seenUrls = new Set<string>();
  // Shuffle so the capped Brave fallback rotates across states rather than
  // starving the tail of the list.
  const uniqueStates = shuffle([...new Set(states.map((s) => s.trim()).filter(Boolean))]);
  const stateConcurrency = Math.max(1, Math.min(STATE_SCAN_CONCURRENCY, uniqueStates.length || 1));

  for (let i = 0; i < uniqueStates.length; i += stateConcurrency) {
    const batch = uniqueStates.slice(i, i + stateConcurrency);
    console.log(`[Scheduled Discovery] Scanning batch ${Math.floor(i / stateConcurrency) + 1}/${Math.ceil(uniqueStates.length / stateConcurrency)}: ${batch.join(", ")}`);
    const batchResults = await Promise.all(
      batch.map(async (state) => {
        report.queriesRun++;
        const query = buildQuery(state);
        let retries = 0;
        let fallback: Awaited<ReturnType<typeof discoverForQuery>> | null = null;

        // Primary lane: DuckDuckGo, Google News and DeepSeek Search. None shares
        // Brave's monthly quota, and DeepSeek is pay-per-call with no cliff. One
        // lane failing is recorded in searchFailures but only counts as a failed
        // primary lane when every lane fails.
        const freeLanes = [await discoverForQuery(query, state, ["duckduckgo"], budget, report)];
        if (process.env.NEWS_DISCOVERY_ENABLE_GOOGLE_NEWS !== "false") {
          freeLanes.push(await discoverForQuery(query, state, ["googlenews"], budget, report));
        }
        if (process.env.DEEPSEEK_API_KEY && process.env.NEWS_DISCOVERY_ENABLE_DEEPSEEK_SEARCH !== "false") {
          freeLanes.push(await discoverForQuery(query, state, ["deepseek"], budget, report));
        }
        const free = {
          succeeded: freeLanes.some((lane) => lane.succeeded),
          hadFailure: freeLanes.every((lane) => lane.hadFailure),
        };
        let found = await fetchAndExtract(
          freeLanes.flatMap((lane) => absorbResults(lane.results, seenUrls, report)),
          report, minMs, maxMs,
        );

        // Retry only states where the primary lane failed or produced no
        // admissible direct-source candidate. Brave is preferred when budgeted;
        // Bing remains the no-key provider fallback.
        if (free.hadFailure || found.length === 0) {
          retries++;
          const fallbackProviders: NewsDiscoveryProvider[] = process.env.BRAVE_SEARCH_API_KEY
            ? ["brave", "bing"]
            : ["bing"];
          fallback = await discoverForQuery(query, state, fallbackProviders, budget, report);
          if (fallback.braveFallbackUsed) report.braveFallbackCalls++;
          found = [...found, ...await fetchAndExtract(absorbResults(fallback.results, seenUrls, report), report, minMs, maxMs)];
        }
        const errors = report.searchFailures
          .filter((failure) => failure.state === state)
          .map((failure) => `${failure.provider}: ${failure.reason}`);
        const status: SearchLedJurisdictionReport["status"] = !free.succeeded
          ? (fallback?.succeeded ? "RECOVERED" : "FAILED")
          : fallback && !fallback.succeeded && fallback.hadFailure
            ? "DEGRADED"
            : "PASS";
        report.jurisdictions.push({
          state,
          status,
          errors,
          retries,
          resultCount: found.length,
        });
        return found;
      }),
    );
    attacks.push(...batchResults.flat());
  }

  // Registered publisher feeds supplement search recall. Every item still
  // passes the same direct-article, date, scope and DeepSeek gates above.
  const feedDiscovery = process.env.SEARCH_LED_FEEDS_ENABLED === "false"
    ? { articles: [], failures: [], feedsChecked: 0 }
    : await discoverRegisteredFeedArticles(lookbackHours, windowEnd);
  report.feedFailures.push(...feedDiscovery.failures);
  const feedSources = feedDiscovery.articles.filter((article) => {
    const key = normalizeSourceUrl(article.url);
    if (!key || seenUrls.has(key) || isSuppressedSourceHost(article.url)) return false;
    seenUrls.add(key);
    report.urlsDiscovered++;
    report.feedUrlsDiscovered++;
    return true;
  });
  const feedAttacks = await fetchAndExtract(feedSources, report, minMs, maxMs);
  attacks.push(...feedAttacks);
  for (const attack of feedAttacks) {
    const jurisdiction = report.jurisdictions.find((item) => item.state.toLowerCase() === attack.location.state.toLowerCase());
    if (jurisdiction) jurisdiction.resultCount++;
  }
  report.jurisdictions.sort((a, b) => a.state.localeCompare(b.state));

  return { attacks, report };
}

/** Re-run one queued URL through the normal guarded extraction path. */
export async function reextractSearchLedSource(
  source: { url: string; title: string; publisher: string; publishedAt?: string },
  lookbackHours = 336,
  reachHours = lookbackHours,
  options: { historical?: boolean } = {},
): Promise<{ attacks: RawAttackData[]; report: SearchLedReport }> {
  if (!Number.isFinite(lookbackHours) || lookbackHours < 1 || lookbackHours > 336) {
    throw new Error("lookbackHours must be between 1 and 336");
  }
  // The 336-hour scan window guards discovery, and it stays the default here. A backfill
  // re-reads the article that already produced a record, so it may reach further back:
  // the event is admitted history, not a new discovery. The article still has to support
  // the date, place and toll it is read for.
  if (!Number.isFinite(reachHours) || reachHours < 1) {
    throw new Error("reachHours must be a positive number");
  }
  const windowEnd = new Date();
  const minMs = windowEnd.getTime() - reachHours * 3_600_000;
  const maxMs = windowEnd.getTime() + 2 * 3_600_000;
  const report = createReport(reachHours, windowEnd);
  report.urlsDiscovered = 1;
  const publishedAt = source.publishedAt ? new Date(source.publishedAt) : null;
  const attacks = await fetchAndExtract([{
    url: source.url,
    title: source.title,
    publisher: source.publisher,
    publishedAt: publishedAt && Number.isFinite(publishedAt.getTime()) ? publishedAt : undefined,
  }], report, minMs, maxMs, reachHours, options.historical === true);
  const states = new Set([
    ...attacks.map((attack) => attack.location.state),
    ...report.reviewLeads.map((lead) => lead.state).filter((state): state is string => Boolean(state)),
  ]);
  report.jurisdictions = [...states].map((state) => ({
    state,
    status: attacks.some((attack) => attack.location.state === state) ? "PASS" : "DEGRADED",
    errors: report.fetchFailures.map((failure) => failure.error),
    retries: report.fetchRetries,
    resultCount: attacks.filter((attack) => attack.location.state === state).length,
  }));
  return { attacks, report };
}

/**
 * Free (non-AI) ingestion: SHA-256 hash + source-URL + location/date dedup,
 * mirroring the whole-year backfill apply scripts. Never calls Gemini.
 */
export async function ingestSearchLedAttacks(
  candidates: RawAttackData[],
  label = "SearchLed",
  // Stored records the caller has read and found to be a different event. They
  // no longer hold a candidate back, including an undated record and one in
  // another state citing the same article. A same-day report of the same town
  // is still held.
  { distinctFrom = new Set<string>() }: { distinctFrom?: ReadonlySet<string> } = {},
): Promise<SearchLedIngestResult> {
  let inserted = 0;
  let merged = 0;
  let errors = 0;
  const reviewRequired: SearchLedIngestResult["reviewRequired"] = [];
  const configuredAssessmentLimit = Number(process.env.DEEPSEEK_DUPLICATE_MAX_PAIRS || 30);
  const assessmentLimit = Number.isFinite(configuredAssessmentLimit) ? Math.max(0, Math.min(100, Math.floor(configuredAssessmentLimit))) : 30;
  let assessments = 0;

  for (const candidate of candidates) {
    try {
      const candidateDate = normalizeIncidentDate(candidate);
      if (!candidateDate) {
        reviewRequired.push({
          url: candidate.sources?.[0]?.url || "",
          candidateTitle: candidate.title,
          existingId: "",
          reason: "Candidate has invalid or ambiguous event-date evidence; held for review.",
        });
        continue;
      }
      const hash = hashFor(candidate);
      const date = candidateDate.date;
      const town = (candidate.location.town || "").trim();
      const lga = (candidate.location.lga || "Unknown").trim();
      const hasSpecificTown = town !== "" && !/^(?:unknown|multiple|various|unspecified|n\/?a)$/i.test(town);
      const candidateUrls = [...new Set((candidate.sources || []).map((source) => normalizeSourceUrl(source.url)).filter(Boolean))];
      const duplicateFilters: Record<string, unknown>[] = [
        { hash },
      ];
      const existing = await Attack.findOne({
        _deleted: { $ne: true },
        $or: duplicateFilters,
      });

      if (existing) {
        if (existing.datePrecision === "unknown") {
          reviewRequired.push({ url: candidate.sources?.[0]?.url || "", candidateTitle: candidate.title, existingId: String(existing._id), reason: "Existing incident has no established event date; its storage anchor cannot prove identity." });
          continue;
        }
        if (!casualtiesCompatible(candidate.casualties, existing.casualties)) {
          reviewRequired.push({
            url: candidate.sources?.[0]?.url || "",
            candidateTitle: candidate.title,
            existingId: String(existing._id),
            reason: "Incident identity matches an existing record, but casualty values conflict; held for review instead of merging.",
          });
          continue;
        }
        const sourceMerge = mergeSourceMetadata(existing.sources || [], candidate.sources || []);
        if (sourceMerge.changed) {
          await Attack.findByIdAndUpdate(existing._id, {
            $set: { sources: sourceMerge.sources, updatedAt: new Date() },
          });
        }
        merged++;
        continue;
      }

      // An article URL alone is not an event key: roundups and multi-event
      // stories may legitimately support several records. Compare all records
      // with the same normalized state/LGA/town in the one-day window so that
      // independent reports with town aliases (for example, "Babban Saura PW"
      // and "Babban Saura") are not inserted as separate incidents.
      const dateWindowStart = new Date(candidateDate.interval.start.getTime() - SEMANTIC_DUPLICATE_WINDOW_MS);
      const dateWindowEnd = new Date(candidateDate.interval.end.getTime() + SEMANTIC_DUPLICATE_WINDOW_MS);
      const possibleMatches = await Attack.find({
        _deleted: { $ne: true },
        $or: [
          { datePrecision: "unknown" },
          // Retrieve nearby dates across state lines too, so normalized URL
          // variants can be compared before a border-road lead is inserted.
          { date: { $gte: dateWindowStart, $lte: dateWindowEnd } },
          { "dateRange.start": { $lte: dateWindowEnd }, "dateRange.end": { $gte: dateWindowStart } },
          ...(candidateUrls.length ? [{ "sources.url": { $in: (candidate.sources || []).map((source) => source.url) } }] : []),
          {
            "location.state": { $regex: `^${escapeRegExp(candidate.location.state)}$`, $options: "i" },
            $or: [
              { date: { $gte: dateWindowStart, $lte: dateWindowEnd } },
              { "dateRange.start": { $lte: dateWindowEnd }, "dateRange.end": { $gte: dateWindowStart } },
              { datePrecision: "unknown" },
            ],
          },
        ],
      }).lean();

      // An unknown-date record has no comparable interval. Hold a plausible
      // same-place lead for human review instead of treating its storage date
      // as evidence or silently inserting a possible duplicate.
      const unknownDateMatch = possibleMatches.find((record) => {
        if (distinctFrom.has(String(record._id))) return false;
        const sameState = normalizePlaceTokens(record.location?.state || "").join(" ") === normalizePlaceTokens(candidate.location.state).join(" ");
        const sameSource = (record.sources || []).some((source) => candidateUrls.includes(normalizeSourceUrl(source.url)));
        const samePlace = hasSpecificTown && lgaCompatible(record.location?.lga || "", lga) && placesPlausiblySame(town, record.location?.town || "");
        return record.datePrecision === "unknown" && (sameSource || (sameState && samePlace));
      });
      if (unknownDateMatch) {
        reviewRequired.push({ url: candidate.sources?.[0]?.url || "", candidateTitle: candidate.title, existingId: String(unknownDateMatch._id), reason: "A plausible existing incident has no established event date; event identity requires source review." });
        continue;
      }

      // A border road can be described under either state. A shared source is
      // only a reason to hold the lead, never proof that its events are equal.
      const crossStateSourceMatch = possibleMatches.find((record) => {
        if (distinctFrom.has(String(record._id))) return false;
        const sameState = normalizePlaceTokens(record.location?.state || "").join(" ") === normalizePlaceTokens(candidate.location.state).join(" ");
        const sameSource = (record.sources || []).some((source) => candidateUrls.includes(normalizeSourceUrl(source.url)));
        const recordDate = normalizeIncidentDate(record);
        return !sameState && sameSource && !!recordDate && incidentDateIntervalsOverlap(candidateDate, recordDate, SEMANTIC_DUPLICATE_WINDOW_MS);
      });
      if (crossStateSourceMatch) {
        reviewRequired.push({ url: candidate.sources?.[0]?.url || "", candidateTitle: candidate.title, existingId: String(crossStateSourceMatch._id), reason: "A date-compatible incident in another state cites the same source; the separate events must be compared before insertion." });
        continue;
      }

      const nearbyEventMatches = possibleMatches.filter((record) => {
        const sameState = normalizePlaceTokens(record.location?.state || "").join(" ") === normalizePlaceTokens(candidate.location.state).join(" ");
        // Spelling variants of the same LGA ("Kauran Namoda" / "Kaura Namoda")
        // must not defeat the deterministic merge. This gate merges without a
        // model, so it stays on strict equivalence; the semantic gate below
        // takes the looser comparisons.
        const lgaMatches = sameLga(record.location?.lga || "", lga);
        const sameTown = hasSpecificTown && sameSpecificLocation(town, record.location?.town || "");
        const recordDate = normalizeIncidentDate(record);
        if (distinctFrom.has(String(record._id)) && incidentDateKey(record) !== incidentDateKey(candidate)) return false;
        return Boolean(recordDate && sameState && lgaMatches && sameTown && incidentDateIntervalsOverlap(candidateDate, recordDate, 24 * 60 * 60 * 1000));
      });

      const sameDayDuplicate = nearbyEventMatches.find((record) =>
        incidentDateKey(record) === incidentDateKey(candidate) && casualtiesCompatible(candidate.casualties, record.casualties),
      );
      if (sameDayDuplicate) {
        const sourceMerge = mergeSourceMetadata(sameDayDuplicate.sources || [], candidate.sources || []);
        if (sourceMerge.changed) {
          await Attack.findByIdAndUpdate(sameDayDuplicate._id, {
            $set: { sources: sourceMerge.sources, updatedAt: new Date() },
          });
        }
        merged++;
        continue;
      }

      if (nearbyEventMatches.length) {
        const possibleMatch = nearbyEventMatches[0];
        const dateDiffers = incidentDateKey(possibleMatch) !== incidentDateKey(candidate);
        reviewRequired.push({
          url: candidate.sources?.[0]?.url || "",
          candidateTitle: candidate.title,
          existingId: String(possibleMatch._id),
          reason: dateDiffers
            ? "Location matches an incident on an overlapping or adjacent date interval; held for event-date review instead of inserting a possible duplicate."
            : "Location and event date match an existing incident, but casualty values conflict; held instead of inserting a possible duplicate.",
        });
        continue;
      }

      const lgaConflictWorthComparing = (record: (typeof possibleMatches)[number]): boolean => {
        // Tolerant on purpose, like the gate below: this only decides whether the
        // model is asked, and an LGA disagreement is still held, never merged.
        // "Ibara GRA, Abeokuta" against "Abeokuta" is the same city.
        if (hasSpecificTown && placesPlausiblySame(town, record.location?.town || "")) return true;
        return (record.sources || []).some((source) => candidateUrls.includes(normalizeSourceUrl(source.url)));
      };

      // A city-level label or a multi-community report can refer to an already
      // recorded neighbourhood. Compare event evidence before inserting it.
      const semanticMatches = possibleMatches.filter((record) => {
        const recordDate = normalizeIncidentDate(record);
        const sameState = normalizePlaceTokens(record.location?.state || "").join(" ") === normalizePlaceTokens(candidate.location.state).join(" ");
        // Tolerant on purpose: a spelling variant or a more specific label
        // ("Edda" against "Afikpo South") must reach the semantic check rather
        // than being skipped before the model is asked.
        const compatibleLga = lgaCompatible(record.location?.lga || "", lga);
        // A specific town that is plausibly the same place may sit days apart
        // (a news-day date mistaken for the event date). Such a pair reaches the
        // model, and a "same_event" verdict across days is still only held.
        const sameTownLabel = hasSpecificTown && placesPlausiblySame(town, record.location?.town || "");
        // A report that names only the LGA cannot disagree with one that names a
        // settlement inside it, and the two often differ in date by a news day.
        // The wide window is spent only when the headlines also share an event
        // (no model call is made for an unrelated pair), and a same-event verdict
        // across days is still only held.
        const oneSideLgaOnly = compatibleLga && hasSpecificTown !== !isUnknownPlace(record.location?.town || "");
        const widenWindow = sameTownLabel || (oneSideLgaOnly && titlesShareEvent(candidate.title, record.title || ""));
        const tolerance = widenWindow ? SEMANTIC_DUPLICATE_WINDOW_MS : 24 * 60 * 60 * 1000;
        if (recordDate && sameState && compatibleLga && incidentDateIntervalsOverlap(candidateDate, recordDate, tolerance)) return true;
        // The LGA is often the model's guess for a city that spans several
        // ("Abeokuta" placed in Abeokuta North by one report, South by another).
        // Incompatible LGAs stay apart by rule, but the same named settlement or
        // a shared article on the same day is evidence enough to ask the model.
        return Boolean(recordDate && sameState && lgaConflictWorthComparing(record)
          && incidentDateIntervalsOverlap(candidateDate, recordDate, 24 * 60 * 60 * 1000));
      });
      let semanticMerged = false;
      let semanticHeld = false;
      for (const record of semanticMatches) {
        if (distinctFrom.has(String(record._id))) continue;
        const assessment = assessments < assessmentLimit
          ? await assessIncidentDuplicate(candidate, record)
          : { classification: "review_required", reason: "Pre-insert semantic duplicate assessment budget exhausted" };
        assessments++;
        if (assessment.classification === "distinct_events") continue;
        // A model verdict never overrides the LGA rule on its own: a pair that
        // reached the model only through the wider evidence is held, so the
        // queue drain decides it from the articles' claims.
        const lgaAgrees = lgaCompatible(record.location?.lga || "", lga);
        if (lgaAgrees && assessment.classification === "same_event" && incidentDateKey(record) === incidentDateKey(candidate) && casualtiesCompatible(candidate.casualties, record.casualties)) {
          const sourceMerge = mergeSourceMetadata(record.sources || [], candidate.sources || []);
          if (sourceMerge.changed) await Attack.findByIdAndUpdate(record._id, { $set: { sources: sourceMerge.sources, updatedAt: new Date() } });
          merged++;
          semanticMerged = true;
          break;
        }
        reviewRequired.push({ url: candidate.sources?.[0]?.url || "", candidateTitle: candidate.title, existingId: String(record._id),
          reason: `Nearby event identity requires review before insertion: ${assessment.reason}` });
        semanticHeld = true;
        break;
      }
      if (semanticMerged || semanticHeld) continue;

      await Attack.create({
        title: candidate.title,
        description: candidate.description,
        date,
        datePrecision: candidateDate.datePrecision,
        dateEvidence: candidate.dateEvidence?.slice(0, 1000) || "",
        dateRange: candidateDate.dateRange ? {
          start: candidateDate.dateRange.start,
          end: candidateDate.dateRange.end,
        } : undefined,
        location: {
          state: candidate.location.state,
          lga: candidate.location.lga || "Unknown",
          town: candidate.location.town || "Unknown",
          precision: candidate.location.precision || "exact",
          notes: candidate.location.notes || "",
        },
        group: candidate.group,
        casualties: candidate.casualties,
        casualtyMeta: candidate.casualtyMeta,
        sources: (candidate.sources || []).map((s) => ({
          url: s.url,
          title: s.title || "",
          publisher: s.publisher || "",
          publishedAt: s.publishedAt ? new Date(s.publishedAt) : null,
        })),
        status: candidate.status || "unconfirmed",
        tags: candidate.tags || [],
        hash,
        _deleted: false,
      });
      inserted++;
    } catch (error) {
      errors++;
      console.error(`[${label}] error ingesting candidate:`, error);
    }
  }

  return { inserted, merged, errors, reviewRequired };
}
