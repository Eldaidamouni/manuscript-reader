import { expect, it } from "vitest";
import { headingLine, headingsIn } from "../../src/client/paperSections";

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
