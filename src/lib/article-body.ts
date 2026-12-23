/**
 * Which text of a publisher page is the article. Quotes are verified against this,
 * so it must hold the lead and must not take in navigation, related stories or
 * footers to do it.
 *
 * The rule is still "the first 18 paragraphs of 40+ characters", with three repairs:
 *
 * - Related headlines above the page's <h1> are not the article. Where they used up
 *   paragraph slots, the freed slots go only to the element that holds most of the
 *   article's paragraphs, and each of those ends where a browser would end it, so
 *   an unclosed <p> cannot run on into the next widget.
 * - Some publishers set the lead as a heading or a bare div. Such a block is added
 *   only when one of the page's own descriptions opens with it.
 * - The body ends where the article ends. That is the close of the element that
 *   holds its prose, so inline ads and "read also" boxes do not end it early.
 *   Page furniture and headlines that link to other stories are never prose.
 *
 * Daily Trust is the exception: its template names the article element, and text
 * pasted into it can be all <div>s. Everything in that element is read, however
 * it is tagged and however long, except adverts and headlines.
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
/** Never article text, wherever it sits. */
const FURNITURE_TAGS = new Set(["aside", "dialog", "footer", "nav"]);
/** Class and id words for page furniture. Narrow on purpose: "share" and "sidebar" turn up on article wrappers ("no-share", "has-sidebar"). */
const FURNITURE_NAME = /comment|newsletter|subscri|copy[-_]?right|footer|related|read[-_]?(?:also|als|more)|call_to_action|promo|author[-_]?(?:box|bio|info|profile)|authors-boxes|saboxplugin|after[-_]content|disclaim/i;
const OTHER_STORY_LABEL = /^(?:read also|also read|see also)\s*[:|–—-]/i;
/** The start tag of Daily Trust's article element. */
export const ARTICLE_CONTAINER = /<article\b[^>]*\sclass\s*=\s*["'][^"'>]*(?<![\w-])article__body(?![\w-])[^>]*>/i;

type Block = { at: number; tag: string; inParagraph: boolean; text: string };
type Element = { tag: string; at: number; end: number; closed: boolean; names: string[]; parent: Element | null };
type Paragraph = { at: number; end: number; inner: string; text: string };

const ENTITIES: Record<string, string> = { "&amp;": "&", "&quot;": '"', "&#39;": "'", "&apos;": "'", "&lt;": "<", "&gt;": ">" };

export function decodeHtml(value: string): string {
  // One pass: decoding "&amp;" first would turn "&amp;lt;b&amp;gt;" into a tag and strip the text.
  return value.replace(/<!\[CDATA\[([\s\S]*?)\]\]>/g, "$1").replace(/&(?:amp|quot|#39|apos|lt|gt);/gi, (entity) => ENTITIES[entity.toLowerCase()]).replace(/<[^>]*>/g, " ").replace(/\s+/g, " ").trim();
}

const bare = (value: string) => value.toLowerCase().replace(/&#?\w+;/g, " ").replace(/[^\p{L}\p{N}]/gu, "");
const words = (value: string) => new Set(value.toLowerCase().replace(/&#?\w+;/g, " ").match(/[\p{L}\p{N}]{3,}/gu) || []);
/** A standfirst often has no full stop, and evidence is checked sentence by sentence. */
const asSentence = (text: string) => (/[.!?…:”"’']$/.test(text) ? text : `${text}.`);

function opensWith(descriptions: string[], text: string): boolean {
  const found = bare(text);
  return descriptions.some((description) => {
    const wanted = bare(description.replace(/(?:\[?(?:\.{3}|…|&hellip;|&#8230;)\]?)\s*$/, ""));
    const length = Math.min(50, wanted.length, found.length);
    return length >= 40 && wanted.slice(0, length) === found.slice(0, length);
  });
}

function paragraphsIn(source: string, pattern: RegExp): Paragraph[] {
  return [...source.matchAll(pattern)]
    .map((match) => ({ at: match.index, end: match.index + match[0].length, inner: match[1], text: decodeHtml(match[1]) }))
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

/** The id and class words on a start tag, classes first. */
function namesOf(token: string): string[] {
  const classes = token.match(/\sclass\s*=\s*(["'])([\s\S]*?)\1/i)?.[2].split(/\s+/).filter(Boolean) || [];
  const id = token.match(/\sid\s*=\s*(["'])([\s\S]*?)\1/i)?.[2];
  return id ? [...classes, id] : classes;
}

/** Walk the tags once: each text block, each element, and each <p> by its offset. */
function walk(markup: string): { blocks: Block[]; elements: Element[]; paragraphElements: Map<number, Element> } {
  const blocks: Block[] = [];
  const elements: Element[] = [];
  const paragraphElements = new Map<number, Element>();
  const root: Element = { tag: "", at: -1, end: markup.length, closed: false, names: [], parent: null };
  const stack: Element[] = [root];
  const top = () => stack[stack.length - 1];
  let textStart = 0;
  for (const match of markup.matchAll(/<(\/?)([a-zA-Z][\w:-]*)\b[^>]*>/g)) {
    const [token, closing] = match;
    const tag = match[2].toLowerCase();
    if (INLINE_TAGS.has(tag)) continue;
    const text = decodeHtml(markup.slice(textStart, match.index));
    if (text) {
      blocks.push({ at: textStart, tag: top().tag, inParagraph: stack.some((open) => open.tag === "p"), text });
    }
    textStart = match.index + token.length;
    if (closing) {
      const open = stack.findLastIndex((entry) => entry.tag === tag);
      // Whatever was left unclosed inside ends here too.
      if (open > 0) {
        stack[open].closed = true;
        for (const element of stack.splice(open)) element.end = match.index;
      }
      continue;
    }
    if (VOID_TAGS.has(tag) || token.endsWith("/>")) continue;
    if ((top().tag === "p" && CLOSES_PARAGRAPH.test(tag)) || (tag === "li" && top().tag === "li")) stack.pop()!.end = match.index;
    const element: Element = { tag, at: match.index, end: markup.length, closed: false, names: namesOf(token), parent: top() };
    if (tag === "p") paragraphElements.set(match.index, element);
    elements.push(element);
    stack.push(element);
  }
  return { blocks, elements, paragraphElements };
}

/** A "read also" line, a bare link or an advert, judged by its own words. */
function isPointer(inner: string, text: string): boolean {
  // An unclosed <p> can take in many real paragraphs; a phrase in one must not drop them all.
  const short = text.length < 400;
  if (short && OTHER_STORY_LABEL.test(text)) return true;
  if (!/<a\b/i.test(inner)) return false;
  const unlinked = decodeHtml(inner.replace(/<a\b[^>]*>[\s\S]*?<\/a\s*>/gi, " "));
  return !/[\p{L}\p{N}]{2}/u.test(unlinked) || (short && /\bclick here\b/i.test(text));
}

/** A paragraph that is a way to another story, or an advert, and not part of this one. */
function pointsElsewhere(markup: string, paragraph: Paragraph): boolean {
  if (isPointer(paragraph.inner, paragraph.text)) return true;
  return /<a\b[^>]*>\s*$/i.test(markup.slice(Math.max(0, paragraph.at - 600), paragraph.at)) &&
    /^\s*(?:<\/p\s*>)?\s*<\/a\b/i.test(markup.slice(paragraph.end, paragraph.end + 100));
}

/** The element and everything around it, nearest first. A loop: broken markup nests thousands deep. */
function ancestors(element: Element | null): Element[] {
  const chain: Element[] = [];
  for (let current = element; current; current = current.parent) chain.push(current);
  return chain;
}

/** `source` with each range turned to spaces, so every offset still holds. Ranges may nest. */
function blank(source: string, ranges: Array<{ at: number; end: number }>): string {
  const parts: string[] = [];
  let done = 0;
  for (const range of [...ranges].sort((a, b) => a.at - b.at)) {
    const from = Math.max(range.at, done);
    const to = Math.min(range.end, source.length);
    if (to <= from) continue;
    parts.push(source.slice(done, from), " ".repeat(to - from));
    done = to;
  }
  return parts.join("") + source.slice(done);
}

/**
 * Where the article's own elements close. The prose is grouped by the kind of
 * element holding it and its place in the page, inside one <article>, so a body
 * split into several blocks counts as one and each teaser card counts alone.
 */
function articleEnd(prose: Paragraph[], elements: Map<number, Element>): number {
  const holders = new Map<Element | undefined, Map<string, { length: number; holders: Set<Element> }>>();
  for (const paragraph of prose) {
    const holder = elements.get(paragraph.at)!.parent!;
    const chain = ancestors(holder);
    const article = chain.find((element) => element.tag === "article");
    const place = chain.map((element) => `${element.tag}.${element === holder ? "" : element.names[0] || ""}`).join("<") + (holder.names[0] || "");
    const places = holders.get(article) || new Map();
    holders.set(article, places);
    const group = places.get(place) || { length: 0, holders: new Set<Element>() };
    places.set(place, group);
    group.length += paragraph.text.length;
    group.holders.add(holder);
  }
  const main = [...holders.values()].flatMap((places) => [...places.values()]).sort((a, b) => b.length - a.length)[0];
  return Math.max(...[...main.holders].map((holder) => {
    // Prose directly in the parent, after this element, means the article goes on there.
    let element = holder;
    while (element.parent && !["", "html", "body"].includes(element.parent.tag) &&
      prose.some((paragraph) => paragraph.at >= element.end && elements.get(paragraph.at)!.parent === element.parent)) {
      element = element.parent;
    }
    return element.end;
  }));
}

/**
 * Offset of the next story's headline, when one is loaded below the article; the
 * page's length otherwise. It is a different <h1> outside the elements holding
 * the prose (inside one it is a subheading) that either looks like this story's
 * headline or has the same kind of body under it.
 */
function nextStory(markup: string, headline: number | null, prose: Paragraph[], elements: Map<number, Element>): number {
  if (headline === null) return markup.length;
  const headings = [...markup.matchAll(/<h1\b[^>]*>([\s\S]*?)<\/h1>/gi)]
    .map((match) => ({ at: match.index, names: namesOf(match[0].slice(0, match[0].indexOf(">") + 1)), text: bare(decodeHtml(match[1])) }));
  const own = headings.find((heading) => heading.at === headline);
  const holders = prose
    .map((paragraph) => ({ at: paragraph.at, holder: elements.get(paragraph.at)!.parent! }))
    .filter(({ holder }) => !["", "html", "body"].includes(holder.tag));
  const kind = (holder: Element) => `${holder.tag}.${holder.names[0] || ""}`;
  const next = headings.find((heading) => {
    if (heading.at <= headline || heading.text === own?.text) return false;
    if (holders.some(({ holder }) => holder.at < heading.at && heading.at < holder.end)) return false;
    const before = new Set(holders.filter(({ at }) => at < heading.at).map(({ holder }) => kind(holder)));
    if (!before.size) return false;
    return heading.names.some((name) => own?.names.includes(name)) ||
      holders.some(({ at, holder }) => at > heading.at && before.has(kind(holder)));
  });
  return next ? next.at : markup.length;
}

/**
 * The page cut down to the article: furniture blanked and nothing after the
 * article's end, at unchanged offsets, plus which of its paragraphs are prose.
 * `below` are the paragraphs after the headline; when none of them reads as
 * prose the page is returned untouched.
 */
function articleOnly(
  html: string,
  markup: string,
  headline: number | null,
  elements: Element[],
  paragraphElements: Map<number, Element>,
  below: Paragraph[],
): { source: string; isProse: (paragraph: Paragraph) => boolean } {
  const total = below.reduce((sum, paragraph) => sum + paragraph.text.length, 0);
  const holdsMost = (element: Element) =>
    below.reduce((sum, paragraph) => sum + (paragraph.at > element.at && paragraph.at < element.end ? paragraph.text.length : 0), 0) > total / 2;
  const isFurniture = (element: Element) => {
    // An element the page never closes would swallow everything after it.
    if (!element.closed || element.tag === "html" || element.tag === "body") return false;
    // Whatever wraps the headline wraps the article, however it is named.
    if (headline !== null && element.at < headline && headline < element.end) return false;
    if (FURNITURE_TAGS.has(element.tag)) return true;
    if (element.tag !== "form" && !element.names.some((name) => FURNITURE_NAME.test(name))) return false;
    // A wrapper holding most of the text is the article, whatever it is called. A list never is.
    return ["ul", "ol", "li"].includes(element.tag) || !holdsMost(element);
  };
  const furniture = new Set(elements.filter(isFurniture));
  // Links to other stories are blanked too: after an unclosed <p> they would be read as part of it.
  const elsewhere = paragraphsIn(markup, CLOSED_PARAGRAPH).filter((paragraph) => pointsElsewhere(markup, paragraph));
  // A paragraph the walk never saw sits in a comment, script or template.
  const isProse = (paragraph: Paragraph) => {
    const element = paragraphElements.get(paragraph.at);
    return element !== undefined && !ancestors(element).some((around) => furniture.has(around)) && !pointsElsewhere(markup, paragraph);
  };
  const prose = below.filter(isProse);
  if (!prose.length) return { source: html, isProse: () => true };

  const next = nextStory(markup, headline, prose, paragraphElements);
  const end = Math.min(next, articleEnd(prose.filter((paragraph) => paragraph.at < next), paragraphElements));
  const source = blank(markup.slice(0, end), [...furniture, ...elsewhere]);
  // The last paragraph may have been left for the container to close.
  return { source: `${source}</p>`, isProse };
}

/** The text of Daily Trust's article element, block by block; null on any other page. */
function containerParagraphs(markup: string, elements: Element[]): string[] | null {
  const open = markup.match(ARTICLE_CONTAINER);
  if (!open) return null;
  const start = open.index! + open[0].length;
  // The next close, not the matching one: pasted markup leaves stray </div>s that upset nesting.
  const end = markup.indexOf("</article", start);
  if (end < 0) return null;
  const inside = markup.slice(0, end);
  const found = (pattern: RegExp) => [...inside.matchAll(pattern)]
    .filter((match) => match.index >= start)
    .map((match) => ({ at: match.index, end: match.index + match[0].length }));

  // An advert is a link wrapped round whole paragraphs, or the box around a sponsored link.
  const wrappingLinks = found(/<a\b[^>]*\shref\s*=[^>]*>(?:(?!<a\b)[\s\S])*?<\/a\s*>/gi)
    .filter((link) => /<(?:p|div|h[1-6])\b/i.test(inside.slice(link.at, link.end)));
  const sponsoredBoxes = found(/<a\b[^>]*\srel\s*=\s*["'][^"']*\bsponsored\b[^>]*>/gi).flatMap((link) =>
    elements.filter((element) => element.tag === "div" && element.at >= start && element.at < link.at && link.at < element.end).slice(-1));
  const furniture = elements.filter((element) => element.at >= start && element.at < end &&
    (FURNITURE_TAGS.has(element.tag) || element.names.some((name) => FURNITURE_NAME.test(name))));
  // Whatever holds most of the text is the article, however it looks.
  const total = decodeHtml(inside.slice(start)).length;
  const adverts = [...wrappingLinks, ...sponsoredBoxes, ...furniture]
    .filter((range) => decodeHtml(inside.slice(range.at, range.end)).length < total / 2);

  const source = blank(inside, [...adverts, ...found(/<(figure|h[1-6])\b[\s\S]*?<\/\1\s*>/gi)]);
  const paragraphs = source.slice(start)
    .split(new RegExp(`<\\/?(?:${BLOCK_TAGS}|li|t[dhr])\\b[^>]*>`, "i"))
    .map((inner) => ({ inner, text: decodeHtml(inner) }))
    .filter(({ inner, text }) => text.length >= MIN_PARAGRAPH_LENGTH && !isPointer(inner, text))
    .map(({ text }) => text);
  if (!paragraphs.length) return null;

  // The template's standfirst sits above the article element.
  const standfirst = decodeHtml(markup.slice(0, start).match(/<p\b[^>]*\sclass\s*=\s*["']excerpt["'][^>]*>([\s\S]*?)<\/p>/i)?.[1] || "");
  if (standfirst.length >= MIN_PARAGRAPH_LENGTH && !bare(paragraphs.join(" ")).includes(bare(standfirst))) {
    paragraphs.unshift(asSentence(standfirst));
  }
  return paragraphs;
}

/** The article's paragraphs in page order, lead included. */
export function articleParagraphs(html: string, title: string, descriptions: string[]): string[] {
  const paragraph = /<p\b[^>]*>([\s\S]*?)<\/p>/gi;
  // Same length as the page, so offsets found here apply to the page too.
  const markup = html.replace(/<!--[\s\S]*?-->|<(script|style|noscript|template)\b[\s\S]*?<\/\1\s*>/gi, (skipped) => " ".repeat(skipped.length));
  const headline = headlineOffset(markup, title);
  const afterHeadline = (source: string) => paragraphsIn(source, CLOSED_PARAGRAPH).filter((found) => found.at > (headline ?? -1));
  const { blocks, elements, paragraphElements } = walk(markup);
  const contained = containerParagraphs(markup, elements);
  if (contained) return contained;
  const { source, isProse } = articleOnly(html, markup, headline, elements, paragraphElements, afterHeadline(markup));
  let selected = paragraphsIn(source, paragraph).filter(isProse).slice(0, MAX_PARAGRAPHS);
  if (headline === null) return selected.map((found) => found.text);

  const parentOf = (found: Paragraph) => paragraphElements.get(found.at)?.parent?.at ?? -1;
  // Taken from the whole page: these are what used up the paragraph budget.
  const above = paragraphsIn(html, paragraph).filter((found) => found.at < headline);
  const below = afterHeadline(source).filter(isProse);
  if (above.length && below.length && !above.some((paragraph) => opensWith(descriptions, paragraph.text))) {
    const counts = new Map<number, number>();
    for (const paragraph of below) {
      const parent = parentOf(paragraph);
      counts.set(parent, (counts.get(parent) || 0) + 1);
    }
    const container = [...counts].sort((a, b) => b[1] - a[1])[0][0];
    const kept = selected.filter((paragraph) => paragraph.at > headline);
    const from = kept.at(-1)?.end ?? headline;
    selected = [...kept, ...below.filter((paragraph) => paragraph.at >= from && parentOf(paragraph) === container)]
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
    const text = asSentence(lead.text);
    selected = [...selected, { at: lead.at, end: lead.at, inner: text, text }].sort((a, b) => a.at - b.at);
  }
  return selected.map((paragraph) => paragraph.text);
}
