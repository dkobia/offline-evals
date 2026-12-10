// Deterministic text measures for grading model output: counts, structure,
// language, and whether a fact is mentioned. Deliberately simple and
// predictable - a grader that is itself fuzzy makes a score nobody can trust.

/** Lowercase, accents folded, punctuation to spaces, whitespace collapsed. */
export function normalize(text: string): string {
  return text
    .normalize("NFKD")
    .replace(/\p{M}+/gu, "")
    .toLowerCase()
    .replace(/[^\p{L}\p{N}%$€£]+/gu, " ")
    .trim();
}

/** Text with Markdown markers removed: emphasis, headings, list bullets, table pipes, link targets, code fences. */
export function plainText(markdown: string): string {
  return markdown
    .replace(/```[\s\S]*?```/g, " ")
    .replace(/!\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/\[([^\]]*)\]\([^)]*\)/g, "$1")
    .replace(/^[ \t]{0,3}#{1,6}[ \t]+/gm, "")
    .replace(/^[ \t]*(?:[-*+]|\d+[.)])[ \t]+/gm, "")
    .replace(/^[ \t]*\|?[ \t]*:?-{3,}:?[ \t]*(\|[ \t]*:?-{3,}:?[ \t]*)*\|?[ \t]*$/gm, "")
    .replace(/[|*_`~>]/g, " ")
    .split("\n")
    .map((line) => line.replace(/[ \t]+/g, " ").trim())
    .join("\n")
    .trim();
}

/** Words in the plain text: runs of letters and digits, with inner apostrophes and hyphens. */
export function words(text: string): string[] {
  return plainText(text).match(/[\p{L}\p{N}]+(?:['’-][\p{L}\p{N}]+)*/gu) ?? [];
}

export function wordCount(text: string): number {
  return words(text).length;
}

const ABBREVIATIONS = /\b(?:e\.g|i\.e|etc|vs|mr|mrs|ms|dr|prof|inc|ltd|co|st|no|z\.b|d\.h|u\.a|bzw|ca|nr|approx)\.$/i;

/**
 * Sentences in the plain text: split after . ! ? (or their full-width forms)
 * followed by whitespace and an uppercase letter, digit, or quote, skipping
 * common abbreviations and decimals.
 */
export function sentences(text: string): string[] {
  const plain = plainText(text).replace(/\s+/g, " ").trim();
  if (plain.length === 0) {
    return [];
  }
  const out: string[] = [];
  let start = 0;
  const boundary = /[.!?。！？]+["'”’)]*(?=\s+["'“‘(]?[\p{Lu}\p{N}]|\s*$)/gu;
  for (const match of plain.matchAll(boundary)) {
    const end = match.index + match[0].length;
    const candidate = plain.slice(start, end).trim();
    if (ABBREVIATIONS.test(candidate)) {
      continue;
    }
    if (candidate.length > 0) {
      out.push(candidate);
    }
    start = end;
  }
  const tail = plain.slice(start).trim();
  if (tail.length > 0) {
    out.push(tail);
  }
  return out;
}

export function sentenceCount(text: string): number {
  return sentences(text).length;
}

/** Top-level Markdown list items (-, *, + or numbered), in order, without their markers. */
export function bulletItems(markdown: string): string[] {
  const items: string[] = [];
  for (const line of markdown.split(/\r?\n/)) {
    const match = line.match(/^(?: {0,3})(?:[-*+]|\d+[.)])\s+(.*)$/);
    if (match) {
      items.push(match[1]!.trim());
    }
  }
  return items;
}

/** Blocks separated by blank lines, excluding list items and table rows. */
export function paragraphs(markdown: string): string[] {
  return markdown
    .split(/\r?\n\s*\r?\n/)
    .map((block) => block.trim())
    .filter((block) => block.length > 0)
    .filter((block) => !/^(?: {0,3})(?:[-*+]|\d+[.)])\s+/.test(block) && !block.startsWith("|"));
}

/** Markdown tables in the text, each as its rows of cells (the separator row dropped). */
export function markdownTables(markdown: string): string[][][] {
  const tables: string[][][] = [];
  let current: string[][] = [];
  for (const line of [...markdown.split(/\r?\n/), ""]) {
    const trimmed = line.trim();
    if (trimmed.startsWith("|") && trimmed.endsWith("|") && trimmed.length > 1) {
      if (!/^\|\s*:?-{3,}/.test(trimmed)) {
        current.push(trimmed.slice(1, -1).split("|").map((cell) => cell.trim()));
      }
    } else if (current.length > 0) {
      tables.push(current);
      current = [];
    }
  }
  return tables;
}

/**
 * Whether the text mentions a fact, given as alternatives: each alternative
 * is a phrase whose words must all appear in order, near each other (within
 * a few words), after normalization. ["atomic clock", "caesium"] passes on
 * "atomic clocks" (prefix match) or "caesium standard".
 */
export function mentions(text: string, alternatives: readonly string[], window = 4): boolean {
  const tokens = normalize(text).split(" ");
  return alternatives.some((phrase) => {
    const wanted = normalize(phrase).split(" ").filter((token) => token.length > 0);
    if (wanted.length === 0) {
      return false;
    }
    for (let i = 0; i < tokens.length; i++) {
      if (!tokens[i]!.startsWith(wanted[0]!)) {
        continue;
      }
      let at = i;
      let matched = 1;
      for (const next of wanted.slice(1)) {
        const found = tokens.slice(at + 1, at + 1 + window).findIndex((token) => token.startsWith(next));
        if (found === -1) {
          break;
        }
        at = at + 1 + found;
        matched++;
      }
      if (matched === wanted.length) {
        return true;
      }
    }
    return false;
  });
}

/** Digit groups in the text ("1,200", "3.5", "2026"), with thousands separators removed. */
export function numbersIn(text: string): string[] {
  return (text.match(/\d+(?:[.,]\d+)*/g) ?? []).map((number) => number.replace(/(?<=\d)[,.](?=\d{3}\b)/g, ""));
}

/**
 * Numbers in the output that the source never states: the cheapest reliable
 * signal of an invented specific (a date, a price, a count). Ordinal and
 * small list numbers (1-10) are ignored, since models number steps.
 */
export function inventedNumbers(output: string, source: string): string[] {
  const known = new Set(numbersIn(source));
  return [...new Set(numbersIn(output))].filter((number) => !known.has(number) && !(Number(number) >= 1 && Number(number) <= 10 && /^\d+$/.test(number)));
}

// Function words that are frequent in one language and rare in the others.
// Enough to tell a summary's language from a page's; not a general detector.
const STOPWORDS: Readonly<Record<string, readonly string[]>> = {
  en: ["the", "and", "of", "to", "is", "in", "that", "it", "with", "for", "as", "was", "on", "are", "by", "this", "from", "which", "have", "be"],
  de: ["der", "die", "und", "das", "ist", "nicht", "mit", "den", "ein", "eine", "zu", "von", "sich", "auf", "auch", "dem", "des", "wird", "im", "für"],
  fr: ["le", "la", "les", "et", "des", "est", "une", "un", "du", "que", "dans", "pour", "qui", "pas", "sur", "au", "avec", "sont", "ce", "aux"],
  es: ["el", "la", "los", "las", "y", "que", "es", "en", "una", "un", "por", "con", "para", "del", "se", "como", "su", "al", "más", "pero"],
  it: ["il", "la", "che", "di", "e", "è", "per", "una", "un", "del", "della", "sono", "con", "non", "gli", "le", "si", "nel", "anche", "come"],
  pt: ["o", "a", "os", "as", "e", "que", "é", "do", "da", "em", "um", "uma", "para", "com", "não", "dos", "das", "no", "na", "por"],
  nl: ["de", "het", "een", "en", "van", "is", "dat", "op", "te", "zijn", "met", "voor", "niet", "aan", "er", "ook", "als", "bij", "wordt", "door"],
};

export const DETECTABLE_LANGUAGES = Object.keys(STOPWORDS);

/**
 * The most likely language of the text among DETECTABLE_LANGUAGES, by share
 * of stopwords; undefined when the text is too short or no language leads
 * clearly.
 */
export function detectLanguage(text: string): string | undefined {
  const tokens = plainText(text)
    .toLowerCase()
    .match(/\p{L}+/gu);
  if (!tokens || tokens.length < 8) {
    return undefined;
  }
  const scores = Object.entries(STOPWORDS)
    .map(([language, list]) => {
      const set = new Set(list);
      return { language, score: tokens.filter((token) => set.has(token)).length / tokens.length };
    })
    .sort((a, b) => b.score - a.score);
  const [best, second] = scores;
  if (!best || best.score < 0.05 || (second && best.score < second.score * 1.3)) {
    return undefined;
  }
  return best.language;
}

/** The primary subtag of a language tag: "en-GB" -> "en". */
export function primaryLanguage(tag: string): string {
  return tag.toLowerCase().split(/[-_]/)[0] ?? "";
}
