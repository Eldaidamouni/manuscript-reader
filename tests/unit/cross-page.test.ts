import { describe, expect, it } from "vitest";
import { isSkipped, pageFurniture, pagesLabel, pagesOf, partOn, repeatedLines } from "../../src/client/crossPage";
import { libraryHighlightInputSchema } from "../../src/shared/library";
import { quotation } from "../../src/shared/passages";

const rect = { left: 0.1, top: 0.8, right: 0.5, bottom: 0.82 };
const highlight = { pageNumber: 5, rects: [rect, { ...rect, top: 0.1, bottom: 0.12, pageNumber: 6 }] };

describe("a highlight that continues on the next page", () => {
  it("knows the part on each page", () => {
    expect(pagesOf(highlight)).toEqual([5, 6]);
    expect(partOn(highlight, 5)).toEqual([rect]);
    expect(partOn(highlight, 6)).toHaveLength(1);
    expect([pagesLabel(highlight), pagesLabel({ pageNumber: 2, rects: [rect] })]).toEqual(["Pages 5–6", "Page 2"]);
  });

  it("accepts only the next page, and needs a part on its own page", () => {
    const accepts = (rects: object[]) => libraryHighlightInputSchema.safeParse({ kind: "text", color: "yellow", quote: "Text", pageNumber: 5, rects }).success;
    expect(accepts(highlight.rects)).toBe(true);
    expect(accepts([rect])).toBe(true);
    expect(accepts([rect, { ...rect, pageNumber: 7 }])).toBe(false);
    expect(accepts([rect, { ...rect, pageNumber: 4 }])).toBe(false);
    expect(accepts([{ ...rect, pageNumber: 6 }])).toBe(false);
  });

  it("is cited with both pages", () => {
    expect(quotation({ authors: ["Hu, A"], year: 2024, title: "T" }, "Text", 5, "05–06", []).text).toBe("“Text” (Hu 2024, pp. 05–06)");
  });
});

describe("running heads between two pages", () => {
  const words = ["five", "six", "seven"];
  const pages = words.map((word, index) => ({ text: `Hu et al. 10.3389/fcvm.2024\nBody text of page ${word}.\ntroponin and mortality\nFrontiers in Medicine 0${index + 5}` }));
  const repeated = repeatedLines(pages);
  const at = (text: string, top: number) => ({ text, top, bottom: top + 0.01 });
  const left = (...pieces: { text: string; top: number; bottom: number }[]) => {
    const furniture = pageFurniture(pieces, repeated);
    return pieces.filter((piece) => !furniture.has(piece)).map(({ text }) => text);
  };

  it("are recognized as whole lines, also when each word is stored apart", () => {
    expect(left(at("Hu", 0.04), at("et", 0.04), at("al.", 0.04), at("10.3389/fcvm.2024", 0.04), at("Body", 0.1), at("text", 0.1))).toEqual(["Body", "text"]);
    expect(left(at("Frontiers", 0.95), at("in", 0.95), at("Medicine", 0.95), at("05", 0.95))).toEqual([]);
    expect(left(at("2 of 10", 0.96), at("7", 0.03))).toEqual([]);
    const joined = repeatedLines(words.map(() => ({ text: "www.journal.org/reports Scientific Reports | DOI 10.1" })));
    expect(pageFurniture([at("www.journal.org/reports", 0.02)], joined).size).toBe(1);
    expect(left(at("Hu et al.", 0.04), at("10.3389/fcvm.2024", 0.04), at("Hu et al. 10.3389/fcvm.2024", 0.04))).toEqual([]);
  });

  it("do not take words of the text with them", () => {
    expect(left(at("troponin predicted mortality in men", 0.9), at("the", 0.92), at("cohort", 0.92))).toHaveLength(3);
    // The last row of a table, and the same words in the middle of the page.
    expect(left(at("0.45", 0.9), at("Hu et al.", 0.5), at("2024", 0.5))).toHaveLength(3);
  });

  it("take their rectangles with them", () => {
    expect(isSkipped({ left: 0.1, right: 0.2, top: 0.04, bottom: 0.05 }, [{ left: 0.1, right: 0.2, top: 0.04, bottom: 0.05 }])).toBe(true);
    expect(isSkipped(rect, [{ left: 0.1, right: 0.2, top: 0.04, bottom: 0.05 }])).toBe(false);
  });
});
