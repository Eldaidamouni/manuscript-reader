import { expect, it } from "vitest";
import type { PDFDocumentProxy } from "pdfjs-dist";
import { findSections, headingLine, headingsIn } from "../../src/client/paperSections";

it("finds printed headings and ignores the same words in tables and broken sentences", () => {
  const line = (text: string, height = 12) => ({ text, height, x: 50, y: 700 });
  const titles = headingsIn([
    line("1. Introduction"), line("MATERIALS  AND METHODS"), line("2.1 Statistical analysis", 10), line("Results of the trial were clear"),
    line("references."), line("methods"), line("Study population", 6), line("Discussion", 10), line("Data availability statement"), line("3"),
  ], 10).map(({ title, level }) => [title, level]);
  expect(titles).toEqual([
    ["1. Introduction", 1], ["MATERIALS AND METHODS", 1], ["2.1 Statistical analysis", 2], ["Discussion", 1], ["Data availability statement", 1],
  ]);
});

it("finds the printed line of a listed section", () => {
  const lines = ["Results were similar in both groups", "RESULTS", "Association Between LVEFdiff", "and Study Outcomes", "Patient population. We enrolled adults"].map((text) => ({ text }));
  const find = (title: string) => headingLine(lines, title)?.text;
  expect(find("Results")).toBe("RESULTS");
  expect(find("Association Between LVEFdiff and Study Outcomes")).toBe("Association Between LVEFdiff");
  expect(find("Patient population")).toBe("Patient population. We enrolled adults");
  expect(find("Funding")).toBeUndefined();
});

it("lists a section once when the paper's own list repeats it", async () => {
  // A European Heart Journal PDF ends its list with two "References" entries that lead to the same page.
  const viewport = { width: 600, height: 800, convertToViewportRectangle: ([x1, y1, x2, y2]: number[]) => [x1, 800 - y1, x2, 800 - y2] };
  const entry = (title: string, page: number, items: unknown[] = []) => ({ title, dest: [page - 1, { name: "XYZ" }, 50, 700, null], items });
  const document = {
    getOutline: async () => [entry("Risk factors and coronary events", 1, [
      entry("Introduction", 2), entry("Methods", 3), entry("Results", 4), entry("Discussion", 7),
      entry("References", 11), entry("References", 11),
    ])],
    getPage: async () => ({ getViewport: () => viewport, getTextContent: async () => ({ items: [] }) }),
  } as unknown as PDFDocumentProxy;
  expect((await findSections(document)).map(({ title, place }) => [title, place.pageNumber])).toEqual([
    ["Introduction", 2], ["Methods", 3], ["Results", 4], ["Discussion", 7], ["References", 11],
  ]);
});
