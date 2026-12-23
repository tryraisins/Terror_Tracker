/**
 * Which text of a publisher page is the article. Quotes are verified against this,
 * so it must hold the lead and must not take in navigation, related stories or
 * footers to do it.
 *
 * The rule is still "the first 18 paragraphs of 40+ characters", with two repairs:
 *
 * - Related headlines above the page's <h1> are not the article. Where they used up
 *   paragraph slots, the freed slots go only to the element that holds most of the
 *   article's paragraphs, and each of those ends where a browser would end it, so
 *   an unclosed <p> cannot run on into the next widget.
 * - Some publishers set the lead as a heading or a bare div. Such a block is added
 *   only when one of the page's own descriptions opens with it.
 */

const MAX_PARAGRAPHS = 18;
const MIN_PARAGRAPH_LENGTH = 40;
const MIN_LEAD_LENGTH = 60;

const INLINE_TAGS = new Set("a abbr acronym b bdi bdo big cite code data del dfn em font i ins kbd mark q s samp small span strike strong sub sup time tt u var".split(" "));
const VOID_TAGS = new Set("area base br col embed hr img input link meta source track wbr".split(" "));
const BLOCK_TAGS = "address|article|aside|blockquote|div|dl|figure|footer|h[1-6]|header|main|nav|ol|p|section|table|ul";
const CLOSES_PARAGRAPH = new RegExp(`^(?:${BLOCK_TAGS})$`);
/** A <p> up to its close or the next block element, whichever comes first. */
const CLOSED_PARAGRAPH = new RegExp(`<p\\b[^>]*>([\\s\\S]*?)(?=<\\/p\\b|<(?:${BLOCK_TAGS})\\b|$)`, "gi");

type Block = { at: number; tag: string; inParagraph: boolean; text: string };

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&lt;": "<", "&gt;": ">" };

export function decodeHtml(value: string): string {
  // One pass: decoding "&amp;" first would turn "&amp;lt;b&amp;gt;" into a tag and strip the text.
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&(?:amp|quot|#39|apos|lt|gt);/gi, (entity) => ENTITIES[entity.toLowerCase()]).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

const bare = (value: string) => value.toLowerCase().replace(/&#?\w+;/g, " ").replace(/[^\p{L}\p{N}]/gu, "");
const words = (value: string) => new Set(value.toLowerCase().replace(/&#?\w+;/g, " ").match(/[\p{L}\p{N}]{3,}/gu) || []);

function opensWith(descriptions: string[], text: string): boolean {
  const found = bare(text);
  return descriptions.some((description) => {
    const wanted = bare(description.replace(/(?:\[?(?:\.{3}|…|&hellip;|&#8230;)\]?)\s*$/, ""));
    const length = Math.min(50, wanted.length, found.length);
    return length >= 40 && wanted.slice(0, length) === found.slice(0, length);
  });
}

function paragraphsIn(source: string, pattern: RegExp): Array<{ at: number; end: number; text: string }> {
  return [...source.matchAll(pattern)]
    .map((match) => ({ at: match.index, end: match.index + match[0].length, text: decodeHtml(match[1]) }))
    .filter((paragraph) => paragraph.text.length >= MIN_PARAGRAPH_LENGTH);
}

/** Offset of the <h1> that carries the article's title, or null when the page has none. */
function headlineOffset(markup: string, title: string): number | null {
  const titleWords = words(title);
  let best: { at: number; score: number } | null = null;
  for (const match of markup.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)) {
    const headingWords = words(decodeHtml(match[1]));
    const shared = [...headingWords].filter((word) => titleWords.has(word)).length;
    const score = shared / Math.max(1, Math.min(headingWords.size, titleWords.size));
    if (score >= 0.5 && (!best || score > best.score)) best = { at: match.index, score };
  }
  return best ? best.at : null;
}

/** Walk the tags once: each text block, and the element each <p> sits in. */
function walk(markup: string): { blocks: Block[]; parentOfParagraph: Map<number, number> } {
  const blocks: Block[] = [];
  const parentOfParagraph = new Map<number, number>();
  const stack: Array<{ tag: string; at: number }> = [];
  let textStart = 0;
  for (const match of markup.matchAll(/<(\/?)([a-zA-Z][\w:-]*)\b[^>]*>/g)) {
    const [token, closing] = match;
    const tag = match[2].toLowerCase();
    if (INLINE_TAGS.has(tag)) continue;
    const text = decodeHtml(markup.slice(textStart, match.index));
    if (text) {
      blocks.push({ at: textStart, tag: stack.at(-1)?.tag || "", inParagraph: stack.some((open) => open.tag === "p"), text });
    }
    textStart = match.index + token.length;
    if (closing) {
      const open = stack.findLastIndex((entry) => entry.tag === tag);
      if (open >= 0) stack.length = open;
      continue;
    }
    if (VOID_TAGS.has(tag) || token.endsWith("/>")) continue;
    if ((stack.at(-1)?.tag === "p" && CLOSES_PARAGRAPH.test(tag)) || (tag === "li" && stack.at(-1)?.tag === "li")) stack.pop();
    if (tag === "p") parentOfParagraph.set(match.index, stack.at(-1)?.at ?? -1);
    stack.push({ tag, at: match.index });
  }
  return { blocks, parentOfParagraph };
}

/** The article's paragraphs in page order, lead included. */
export function articleParagraphs(html: string, title: string, descriptions: string[]): string[] {
  const all = paragraphsIn(html, /<p\b[^>]*>([\s\S]*?)<\/p>/gi);
  // Same length as the page, so offsets found here apply to `all`.
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, (skipped) => " ".repeat(skipped.length));
  const headline = headlineOffset(markup, title);
  let selected = all.slice(0, MAX_PARAGRAPHS);
  if (headline === null) return selected.map((paragraph) => paragraph.text);

  const { blocks, parentOfParagraph } = walk(markup);
  const above = all.filter((paragraph) => paragraph.at < headline);
  const below = paragraphsIn(markup, CLOSED_PARAGRAPH).filter((paragraph) => paragraph.at > headline);
  if (above.length && below.length && !above.some((paragraph) => opensWith(descriptions, paragraph.text))) {
    const counts = new Map<number, number>();
    for (const paragraph of below) {
      const parent = parentOfParagraph.get(paragraph.at) ?? -1;
      counts.set(parent, (counts.get(parent) || 0) + 1);
    }
    const container = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    const kept = selected.filter((paragraph) => paragraph.at > headline);
    const from = kept.at(-1)?.end ?? headline;
    selected = [...kept, ...below.filter((paragraph) => paragraph.at >= from && parentOfParagraph.get(paragraph.at) === container)]
      .slice(0, MAX_PARAGRAPHS);
  }

  // A lead precedes the second paragraph; anything later that matches a
  // description is a card or a footer.
  const limit = (selected[1] || selected[0])?.at ?? Infinity;
  const read = bare(selected.map((paragraph) => paragraph.text).join(" "));
  const lead = blocks.find((block) =>
    block.at > headline && block.at < limit && !block.inParagraph && block.tag !== "h1" &&
    block.text.length >= MIN_LEAD_LENGTH && opensWith(descriptions, block.text) &&
    !bare(title).startsWith(bare(block.text)) && !read.includes(bare(block.text)));
  if (lead) {
    // A standfirst often has no full stop, and evidence is checked sentence by sentence.
    const text = /[.!?…:”"’']$/.test(lead.text) ? lead.text : `${lead.text}.`;
    selected = [...selected, { at: lead.at, end: lead.at, text }].sort((a, b) => a.at - b.at);
  }
  return selected.map((paragraph) => paragraph.text);
}
