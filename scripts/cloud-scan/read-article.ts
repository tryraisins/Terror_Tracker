/**
 * Prints an article's text exactly as the apply step will read it, so a quote
 * copied from this output verifies.
 *
 *   npx tsx scripts/cloud-scan/read-article.ts <url> [<url> ...]
 *
 * Give it every URL at once: it reads several together and keeps within the
 * fallback reader's limit of 20 requests a minute, which separate runs cannot.
 */
import { readArticle } from "../../src/lib/search-led-discovery";

const AT_ONCE = 6;

async function main() {
  const urls = process.argv.slice(2);
  const read = new Map<string, ReturnType<typeof readArticle>>();
  let next = 0;
  await Promise.all(Array.from({ length: AT_ONCE }, async () => {
    while (next < urls.length) {
      const url = urls[next++];
      if (!read.has(url)) read.set(url, readArticle(url));
      await read.get(url);
    }
  }));
  for (const url of urls) {
    const { article, error } = await read.get(url)!;
    console.log(`\n=== ${url}\n${article ? article.text.slice(0, 6000) : `UNREADABLE: ${error}`}`);
  }
}

main();
