import { describe, expect, it } from "vitest";
import { claimBefore, locateNumbers, locateQuote } from "../../src/client/passage";

const words = (text: string, places: [number, number][]) => places.map(([start, end]) => text.slice(start, end));

describe("the claim before a page reference", () => {
  it("takes the quotations and numbers back to the reference before it", () => {
    const text = "The cohort had 1,250 adults [p.1]. It calls this \"a higher risk\" (HR 1.45, 95% CI 1.20–1.75) [p.2].";
    expect(claimBefore(text, text.indexOf("[p.1]"))).toEqual({ quotes: [], numbers: ["1250"] });
    expect(claimBefore(text, text.indexOf("[p.2]"))).toEqual({ quotes: ["a higher risk"], numbers: ["1.45", "1.20", "1.75"] });
  });

  it("shares one claim between references printed together", () => {
    const text = "The slope was 0.52 [p.1][p.2].";
    expect(claimBefore(text, text.indexOf("[p.2]")).numbers).toEqual(["0.52"]);
  });
});

describe("finding a passage on a page", () => {
  it("finds a quotation across line ends, ligatures, and dashes", () => {
    const text = "We could not adjust for pos- sible eﬀects in the all–cause model. Later text.";
    expect(words(text, locateQuote(text, "adjust for possible effects in the all-cause model")))
      .toEqual(["adjust for pos- sible eﬀects in the all–cause model"]);
  });

  it("marks each part of a shortened quotation", () => {
    const text = "Risk was higher in men than in women at every visit.";
    expect(words(text, locateQuote(text, "Risk was higher … at every visit"))).toEqual(["Risk was higher", "at every visit"]);
  });

  it("finds the beginning of a quotation that a note number interrupts", () => {
    const text = "This is a long sentence about the dose of the statin used. 28 The major strength is the size of the cohort.";
    const [found] = words(text, locateQuote(text, "a long sentence about the dose of the statin used. The major strength is the size of the cohort."));
    expect(found).toMatch(/^a long sentence about the dose/);
  });

  it("chooses the place where the numbers stand together", () => {
    const text = `A value of 1.45 is here. ${"Other words. ".repeat(50)} The ratio was 1.45 (1.20 to 1.75) in 1,250 adults.`;
    expect(words(text, locateNumbers(text, ["1.45", "1.20", "1.75", "1250"]))).toEqual(["1.45", "1.20", "1.75", "1,250"]);
  });

  it("prefers the closest group when a number is repeated", () => {
    const text = "The risk was 1.37 times greater in this group (HR = 1.37, 95% CI: 1.14 to 1.66).";
    expect(locateNumbers(text, ["1.37", "1.14", "1.66"])[0][0]).toBe(text.lastIndexOf("1.37"));
  });

  it("does not guess from one whole number, or match part of a longer number", () => {
    expect(locateNumbers("There were 25 sites.", ["25"])).toEqual([]);
    expect(locateNumbers("The ratio was 11.45.", ["1.45"])).toEqual([]);
    expect(locateQuote("Nothing similar here.", "a fabricated quotation")).toEqual([]);
  });
});
