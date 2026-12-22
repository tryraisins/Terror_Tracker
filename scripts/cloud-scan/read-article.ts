/**
 * Prints an article's text exactly as the apply step will read it, so a quote
 * copied from this output verifies.
 *
 *   npx tsx scripts/cloud-scan/read-article.ts <url> [<url> ...]
 */
import { fetchArticleText } from "../../src/lib/search-led-discovery";

async function main() {
  for (const url of process.argv.slice(2)) {
    const article = await fetchArticleText(url);
    console.log(`\n=== ${url}\n${article ? article.text.slice(0, 6000) : "UNREADABLE"}`);
  }
}

main();
