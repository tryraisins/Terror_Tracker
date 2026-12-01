/**
 * Cheap, model-free signals that two reports may describe one event.
 *
 * These only decide whether a pair is worth a duplicate-model call. They never
 * merge anything: the strict place rule and the model verdict still do that.
 */

// Words every attack headline carries. Sharing them says nothing about whether
// two headlines describe the same event.
const GENERIC_TITLE_WORDS = new Set([
  "the", "and", "for", "with", "from", "after", "over", "into", "near", "amid", "says", "said", "state", "area", "local",
  "government", "lga", "community", "village", "town", "attack", "attacks", "attacked", "kill", "kills", "killed", "killing",
  "gunmen", "bandits", "armed", "men", "suspected", "fresh", "another", "several", "some", "people", "persons", "residents",
  "nigeria", "nigerian", "police", "report", "reports", "reportedly", "alleged", "allegedly", "injure", "injuring", "injured",
]);

function titleTokens(title: string): Set<string> {
  return new Set(
    String(title || "")
      .toLowerCase()
      .replace(/(?<=[a-z0-9])['’‘`](?=[a-z0-9])/g, "")
      .replace(/[^a-z0-9\s]/g, " ")
      .split(/\s+/)
      .filter((token) => token.length >= 3 && !GENERIC_TITLE_WORDS.has(token)),
  );
}

/**
 * True when two headlines share enough distinctive words to plausibly describe
 * the same event: at least three shared words and at least 40% of the shorter
 * headline. "Political thugs attack APC campaign rally in Shinkafi" and "Armed
 * political thugs attack APC campaign rally in Shinkafi LGA" qualify; two
 * unrelated "Gunmen kill two in <place>" headlines do not.
 */
export function titlesShareEvent(a: string, b: string): boolean {
  const left = titleTokens(a);
  const right = titleTokens(b);
  if (!left.size || !right.size) return false;
  let shared = 0;
  for (const token of left) if (right.has(token)) shared++;
  return shared >= 3 && shared / Math.min(left.size, right.size) >= 0.4;
}

/** Lower-cased host and path without protocol, www, query, fragment or trailing slash. */
export function articleKey(url: string | null | undefined): string {
  const raw = String(url || "").trim();
  if (!raw) return "";
  try {
    const parsed = new URL(raw);
    return `${parsed.hostname.replace(/^www\./, "")}${parsed.pathname.replace(/\/+$/, "")}`.toLowerCase();
  } catch {
    return raw.toLowerCase().replace(/^https?:\/\/(www\.)?/, "").replace(/[?#].*$/, "").replace(/\/+$/, "");
  }
}

/** How many articles both reports cite. A signal to compare, never proof: roundups cite one article for several events. */
export function sharedArticleCount(
  a: Array<{ url?: string | null }> | undefined,
  b: Array<{ url?: string | null }> | undefined,
): number {
  const left = new Set((a || []).map((source) => articleKey(source.url)).filter(Boolean));
  const right = new Set((b || []).map((source) => articleKey(source.url)).filter(Boolean));
  let shared = 0;
  for (const key of left) if (right.has(key)) shared++;
  return shared;
}
