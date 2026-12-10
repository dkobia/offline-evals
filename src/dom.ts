// HTML fixtures as standard Documents, through linkedom (an optional peer
// dependency: install it in the project that imports this module).
// Extensions read pages, so most suites start from a fixture page.

import { readFileSync } from "node:fs";
import { parseHTML } from "linkedom";

/** Parses a whole HTML page. */
export function parseHtml(html: string): Document {
  return parseHTML(html).document as unknown as Document;
}

/** Parses a fragment inside an otherwise empty page. */
export function parseFragment(html: string, lang?: string): Document {
  const attribute = lang ? ` lang="${lang.replace(/"/g, "")}"` : "";
  return parseHtml(`<!doctype html><html${attribute}><head><meta charset="utf-8"></head><body>${html}</body></html>`);
}

/** Reads and parses an HTML file. Pass a URL built from import.meta.url to stay independent of the working directory. */
export function loadHtml(path: string | URL): Document {
  return parseHtml(readFileSync(path, "utf8"));
}
