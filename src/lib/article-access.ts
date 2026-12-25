/**
 * Telling an article from a page that refused to show one, and keeping within
 * the public reader's request limit.
 *
 * A bot check is respected, never worked around: it is reported as the reason
 * the article could not be read.
 */
const CHECK_TITLE = /^(?:just a moment|bot verification|attention required|checking your browser|verify(?:ing)? you are human|security check|one more step)\b/i;
const CHECK_BODY = /performing security verification|\*\*checking your browser\*\*|this is a one-time security check/i;

/** Why this HTML is not the publisher's page, or null when it looks like one. */
export function blockedPage(html: string, headers?: Headers): string | null {
  if (headers?.get("cf-mitigated") === "challenge") return "bot check";
  const title = html.match(/<title[^>]*>([^<]*)/i)?.[1]?.trim() || "";
  return CHECK_TITLE.test(title) || /id=["']lsrecaptcha-form["']/i.test(html) ? "bot check" : null;
}

/** The same question for the reader's text, which wraps error pages as content. */
export function blockedReaderText(text: string): string | null {
  const [head, body = ""] = text.split(/^Markdown Content:/m, 2);
  const title = head.match(/^Title:\s*(.*)$/m)?.[1]?.trim() || "";
  if (CHECK_TITLE.test(title) || CHECK_BODY.test(body.slice(0, 600))) return "bot check";
  const status = head.match(/^Warning:\s*Target URL returned error (\d{3})/m)?.[1];
  return status ? `publisher returned HTTP ${status}` : null;
}

// The reader allows 20 requests a minute per address. Two are left spare because
// a cloud session can share its address.
const READER_LIMIT = 18;
const READER_WINDOW_MS = Number(process.env.READER_WINDOW_MS || 60_000);
const started: number[] = [];
let blockedUntil = 0;
let queue: Promise<void> = Promise.resolve();

/** Resolves when another reader request fits in the current window, in call order. */
export function readerSlot(): Promise<void> {
  queue = queue.then(async () => {
    for (;;) {
      const now = Date.now();
      while (started.length && now - started[0] >= READER_WINDOW_MS) started.shift();
      const full = started.length >= READER_LIMIT ? started[0] + READER_WINDOW_MS : 0;
      const wait = Math.max(full, blockedUntil) - now;
      if (wait <= 0) break;
      await new Promise((resolve) => setTimeout(resolve, wait + 5));
    }
    started.push(Date.now());
  });
  return queue;
}

/** The reader refused a request: hold every later one until its window has passed. */
export function readerLimited(response: Response): void {
  const seconds = Number(response.headers.get("retry-after"));
  const wait = seconds > 0 ? Math.min(seconds * 1000, READER_WINDOW_MS) : READER_WINDOW_MS;
  blockedUntil = Math.max(blockedUntil, Date.now() + wait);
}
