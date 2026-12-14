import { createElement } from "react";
import { renderToStaticMarkup } from "react-dom/server";
import { describe, expect, it } from "vitest";
import Markdown from "../../src/client/Markdown";
import { hasMisreadSymbols } from "../../src/shared/passages";
import { evidencePages, pageContains } from "../../src/server/evidence";
import { verifySummarySuggestions } from "../../src/server/summary-api";

const page = (text: string) => evidencePages([{ pageNumber: 1, text }])[0];
const html = (text: string) => renderToStaticMarkup(createElement(Markdown, { text })).replaceAll(' dir="auto"', "");

describe("symbols that a PDF stores incorrectly", () => {
  const text = "HR (95% CI) ¼ 0.37 (0.18 –0.74), P ¼ 0.005. Values , 0.05 were significant, age 62.6 + 10.6, with at least one stenosis . 30% overall.";
  it("accepts the symbols a reader sees on the page", () => {
    expect(hasMisreadSymbols([{ pageNumber: 1, text }])).toBe(true);
    for (const quote of ["HR (95% CI) = 0.37 (0.18–0.74), P = 0.005", "Values < 0.05 were significant", "age 62.6 ± 10.6", "one stenosis > 30%", "one stenosis . 30%"]) {
      expect(pageContains(page(text), quote), quote).toBe(true);
    }
    expect(pageContains(page(text), "Values > 0.05")).toBe(false);
    expect(pageContains(page(text), "one stenosis < 30%")).toBe(false);
  });
  it("does not reinterpret symbols in an ordinary PDF", () => {
    const ordinary = "Eur Heart J 34 , 3563. Add ¼ cup. P = 0.02";
    expect(hasMisreadSymbols([{ pageNumber: 1, text: ordinary }])).toBe(false);
    expect(pageContains(page(ordinary), "34 < 3563")).toBe(false);
  });
  it("separates a year from the reference number printed after it", () => {
    const recruited = page("recruited between July 1997 and January 2000. 13 Inclusion criteria were German");
    expect(pageContains(recruited, "between July 1997 and January 2000.")).toBe(true);
    expect(pageContains(recruited, "January 2000. Inclusion criteria")).toBe(true);
    expect(pageContains(recruited, "January 200")).toBe(false);
  });
  it("keeps decimal lists separate from thousands", () => {
    expect(pageContains(page("CI 0.70, 0.96"), "0.96")).toBe(true);
    expect(pageContains(page("n = 1,250"), "250")).toBe(false);
  });
});

it("keeps a summary suggestion whose evidence is hyphenated across lines", () => {
  const response = JSON.stringify({ fields: { studyDesign: { value: "Prospective cohort", evidence: [{ quote: "a prospective cohort study", pageNumber: 1 }] } } });
  const pages = [{ pageNumber: 1, text: "We did a prospec-\ntive cohort study." }];
  expect(verifySummarySuggestions(response, ["studyDesign"], pages).studyDesign?.text).toBe("Prospective cohort");
});

describe("formatted text", () => {
  it("shows headings, lists, emphasis, and tables without their marks", () => {
    const result = html("# Title\n\nFirst **bold *nested*** line\n\n- one\n- two\n  - inner\n\n1. first\n\n| A | B |\n|---|:-:|\n| 1 | `x` |\n\n> quoted");
    expect(result).toContain("<h4>Title</h4>");
    expect(result).toContain("<strong>bold");
    expect(result).toMatch(/<ul><li>one<\/li><li>two<\/li><li data-depth="1">inner<\/li><\/ul>/);
    expect(result).toContain("<ol><li>first</li></ol>");
    expect(result).toContain("<th>A</th><th>B</th>");
    expect(result).toContain("<td>1</td><td><code>x</code></td>");
    expect(result).toContain("<blockquote>quoted</blockquote>");
    expect(result).not.toMatch(/\*\*|---|# /);
  });
  it("continues numbering after a paragraph interrupts a list", () => {
    expect(html("1. one\n\nNote\n\n2. two")).toContain('<ol start="2"><li>two</li></ol>');
  });
  it("never creates raw HTML and leaves ordinary symbols alone", () => {
    expect(html("<img src=x onerror=alert(1)> [x](javascript:alert(1))")).not.toMatch(/<img|<a /);
    expect(html("P*Q and 2 * 3 * 4, snake_case_name, a ** b")).toBe('<div class="markdown "><p>P*Q and 2 * 3 * 4, snake_case_name, a ** b</p></div>');
  });
  it.each(["", "\n\n", "```\nopen", "|", "| a |\n|---|", "**", "- ", "#", "*a", "****", "| | |\n|--|--|\n||"])("survives malformed input %j", (text) => {
    expect(() => html(text)).not.toThrow();
  });
});
