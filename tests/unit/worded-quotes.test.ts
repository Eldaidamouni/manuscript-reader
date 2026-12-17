import { expect, it } from "vitest";
import { figuresChecked, paperNumbers, quotesToFind, wordedQuote } from "../../src/server/summary-api";

// M77: a quote that is only a number, such as "84/1364" or "28.1", shows the number is printed, not what it means.
const pages = [
  { pageNumber: 1, text: "Of 2748 participants, 402 men died during follow-up." },
  { pageNumber: 2, text: "Table 2\nMen 84/1364 28.1\nWomen 76/1478 0.006" },
];
const field = (text: string, quotes: string[]) => ({
  text, pageNumber: 1, status: "ai_suggested" as const, evidence: quotes.map((quote) => ({ quote, pageNumber: quotes.indexOf(quote) ? 2 : 1 })),
});

it("tells a quote with words from a bare number", () => {
  expect(wordedQuote("84/1364")).toBe(false);
  expect(wordedQuote("0.59, 1.75")).toBe(false);
  expect(wordedQuote("28.1")).toBe(false);
  expect(wordedQuote("p<0.001")).toBe(false);
  expect(wordedQuote("Men 84/1364 28.1")).toBe(true);
  expect(wordedQuote("HR, 1.14; 95% CI, 0.72-1.82")).toBe(true);
  expect(wordedQuote("Of 2748 participants, 402 men died")).toBe(true);
});

it("calls a value checked only when each figure is in a quote with words", () => {
  const texts = pages.map(({ text }) => text);
  expect(figuresChecked(field("2748 participants; 402 deaths in men", ["Of 2748 participants, 402 men died during follow-up."]), texts)).toBe(true);
  expect(figuresChecked(field("2748 participants; 84 of 1364 men", ["Of 2748 participants, 402 men died during follow-up.", "84/1364"]), texts)).toBe(false);
  expect(figuresChecked(field("2748 participants; 84 of 1364 men", ["Of 2748 participants, 402 men died during follow-up.", "Men 84/1364 28.1"]), texts)).toBe(true);
});

it("asks Claude again for a figure that only a bare number backs", () => {
  const bare = field("2748 participants; 84 of 1364 men", ["Of 2748 participants, 402 men died during follow-up.", "84/1364"]);
  const { values } = quotesToFind({ sampleSize: bare }, paperNumbers(pages));
  expect(values).toEqual([{ key: "sampleSize", text: bare.text, numbers: ["84", "1364"] }]);
});
