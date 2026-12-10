import { describe, expect, it } from "vitest";
import {
  bulletItems,
  detectLanguage,
  inventedNumbers,
  markdownTables,
  mentions,
  normalize,
  numbersIn,
  paragraphs,
  plainText,
  primaryLanguage,
  sentenceCount,
  sentences,
  wordCount,
} from "./text.js";

describe("normalize and plainText", () => {
  it("folds case, accents, and punctuation", () => {
    expect(normalize("Café — «Crème» brûlée!")).toBe("cafe creme brulee");
  });

  it("strips Markdown markers but keeps the words", () => {
    expect(plainText("## Title\n\n- **Bold** point with [a link](https://x.test)\n1. `code`")).toBe("Title\n\nBold point with a link\ncode");
  });
});

describe("wordCount", () => {
  it("counts words, not Markdown markers or punctuation", () => {
    expect(wordCount("- **The** pendulum clock - improved accuracy.")).toBe(5);
  });

  it("keeps hyphenated and apostrophe words whole and counts numbers", () => {
    expect(wordCount("It's a state-of-the-art clock from 1656.")).toBe(6);
  });

  it("counts non-Latin scripts", () => {
    expect(wordCount("Kaffee kam nach Europa")).toBe(4);
  });
});

describe("sentences", () => {
  it("splits on terminal punctuation followed by a capital", () => {
    expect(sentences("Clocks got better. Then quartz arrived! Did it matter? Yes.")).toHaveLength(4);
  });

  it("does not split on decimals or common abbreviations", () => {
    expect(sentenceCount("Accuracy rose 3.5 times, e.g. for ships. Trade grew.")).toBe(2);
    expect(sentenceCount("Dr. Harrison built it.")).toBe(1);
  });

  it("counts a sentence without a final period", () => {
    expect(sentenceCount("One sentence without a period")).toBe(1);
    expect(sentenceCount("")).toBe(0);
  });

  it("reads through Markdown emphasis", () => {
    expect(sentenceCount("**Atomic clocks define the second.** They lose under a second.")).toBe(2);
  });
});

describe("structure", () => {
  it("lists top-level bullets of any marker", () => {
    expect(bulletItems("Intro\n- one\n* two\n+ three\n1. four\n2) five\n    - nested code")).toEqual(["one", "two", "three", "four", "five"]);
  });

  it("separates prose paragraphs from lists and tables", () => {
    const text = "**Lead.** More.\n\nSecond paragraph.\n\n- a bullet\n\n| a | b |\n| --- | --- |\n| 1 | 2 |";
    expect(paragraphs(text)).toEqual(["**Lead.** More.", "Second paragraph."]);
  });

  it("reads tables, dropping the separator row", () => {
    expect(markdownTables("x\n\n| Plan | Price |\n| --- | ---: |\n| Basic | $5 |\n\ny")).toEqual([
      [
        ["Plan", "Price"],
        ["Basic", "$5"],
      ],
    ]);
  });
});

describe("mentions", () => {
  it("matches phrase words in order within a window, by prefix", () => {
    expect(mentions("Atomic-based clocks now define it", ["atomic clock"])).toBe(true);
    expect(mentions("Atomic precision is what now defines the modern clocks", ["atomic clock"])).toBe(false);
  });

  it("accepts any alternative", () => {
    expect(mentions("The caesium standard", ["atomic clock", "caesium"])).toBe(true);
  });

  it("ignores accents and case", () => {
    expect(mentions("im SIEBZEHNTEN Jahrhundert", ["siebzehnten jahrhundert"])).toBe(true);
    expect(mentions("Kaffeehauser", ["Kaffeehäuser"])).toBe(true);
  });
});

describe("numbers", () => {
  it("drops thousands separators", () => {
    expect(numbersIn("1,200 clocks in 1656 at 3.5x")).toEqual(["1200", "1656", "3.5"]);
  });

  it("flags numbers the source never states, ignoring small list numbers", () => {
    expect(inventedNumbers("Built in 1657, 3 steps, 2 of 40", "Built in 1656 with 40 parts")).toEqual(["1657"]);
  });
});

describe("detectLanguage", () => {
  it("tells English, German, and French apart", () => {
    expect(detectLanguage("The pendulum clock improved accuracy and the marine chronometer solved the problem of longitude.")).toBe("en");
    expect(detectLanguage("Kaffee kam im siebzehnten Jahrhundert nach Europa und veränderte die Art, wie sich die Menschen trafen.")).toBe("de");
    expect(detectLanguage("Le café est arrivé en Europe au dix-septième siècle et les cafés sont devenus des lieux de rencontre.")).toBe("fr");
  });

  it("declines when the text is too short", () => {
    expect(detectLanguage("Hello there")).toBeUndefined();
  });

  it("reduces tags to their primary subtag", () => {
    expect(primaryLanguage("en-GB")).toBe("en");
    expect(primaryLanguage("pt_BR")).toBe("pt");
  });
});
