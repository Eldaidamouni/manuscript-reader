import { describe, expect, it } from "vitest";
import { joinEntryLines, readReferenceList, referenceEntries } from "../../src/server/references-text";

const head = (page: number) => `Journal of Example Cardiology 2020 · ${page}`;
/** Pages with a running head on top and the page number at the bottom, as a journal PDF prints them. */
const paper = (...bodies: string[][]) => bodies.map((lines, index) => ({
  pageNumber: index + 1,
  text: [head(index + 1), ...lines, String(index + 1)].join("\n"),
}));
const body = [
  "Introduction",
  "Troponin rises in older adults with heart failure, as in previous references.",
  "References",
  "Methods were set out before the analysis.",
];
const reference = (n: number) => `Zed A, Lee M. Troponin and heart failure in older adults ${n}. J Example Cardiol. 2019;12:100-9.`;

describe("the reference list printed in a paper (M82)", () => {
  it("reads the section after the last heading, without running heads, up to Supplementary material", () => {
    const pages = paper(
      body,
      ["Results were stable in every subgroup.", "References", `1. ${reference(1)}`, "2. Kim S, Ode T. Blood pressure in a", "registry of older adults. Heart Example. 2018;7:1-8."],
      ["3. Park J, Moss R. Statin use after a first heart attack.", "Example Heart J. 2017;4:20-9.", `4. ${reference(4)}`],
      ["5. Uno H. Exercise and heart rhythm.", "Circ Example. 2016;3:5-9.", "Supplementary material", "1. Table S1. Baseline characteristics."],
    );
    const entries = referenceEntries(pages);
    expect(entries?.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5]);
    expect(entries?.[1].text).toBe("Kim S, Ode T. Blood pressure in a registry of older adults. Heart Example. 2018;7:1-8.");
    // Entry 3 begins on one page and ends on the next, past the running head and the page number.
    expect(entries?.[2].text).toBe("Park J, Moss R. Statin use after a first heart attack. Example Heart J. 2017;4:20-9.");
    expect(entries?.[4].text).toBe("Uno H. Exercise and heart rhythm. Circ Example. 2016;3:5-9.");
    expect(entries?.some(({ text }) => /Journal of Example|Table S1/.test(text))).toBe(false);
  });

  it("does not start at a sentence about references", () => {
    const pages = paper(
      ["Results agree, as in previous references", "1. Earlier work was small.", "2. Later work was larger."],
      [`1. ${reference(1)}`, `2. ${reference(2)}`, `3. ${reference(3)}`],
      ["Discussion continues here."],
    );
    // No heading line, so the pages that print citations are read.
    expect(referenceEntries(pages)).toBeNull();
    const listed = paper(
      ["Results agree, as in previous references.", "Discussion follows."],
      ["References:", ...[1, 2, 3, 4, 5, 6].map((n) => `${n}. ${reference(n)}`)],
      ["Conclusion text."],
    );
    expect(referenceEntries(listed)?.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5, 6]);
  });

  it("reads [1] numbers, and a line that starts with a volume stays in its entry", () => {
    const pages = paper(
      body,
      ["References", `[1] ${reference(1)}`, "[2] Kim S. Heart rate in sleep. J Example Cardiol. 2019;", "12 Suppl 2:40-9.", `[3] ${reference(3)}`],
      ["Results text."],
    );
    const entries = referenceEntries(pages);
    expect(entries?.map(({ n }) => n)).toEqual([1, 2, 3]);
    expect(entries?.[1].text).toBe("Kim S. Heart rate in sleep. J Example Cardiol. 2019; 12 Suppl 2:40-9.");
  });

  it("reads 1. numbers with a number alone on its line and a missing number", () => {
    const pages = paper(body, ["References", "1.", reference(1), `2. ${reference(2)}`, `4. ${reference(4)}`, `5. ${reference(5)}`], ["End."]);
    expect(referenceEntries(pages)?.map(({ n, text }) => [n, text.slice(0, 6)])).toEqual([[1, "Zed A,"], [2, "Zed A,"], [4, "Zed A,"], [5, "Zed A,"]]);
  });

  it("joins a DOI broken across lines and reads DOIs and PMIDs", () => {
    const pages = paper(body, [
      "References",
      "1. Zed A, Lee M. Troponin and heart failure in older adults. J Example Cardiol. 2019;12:100-9. doi:10.5555/jexcard.",
      "2016.13985",
      "2. Kim S. Heart rate in sleep. Heart Example. 2018;7:1-8. doi:10.5555/zed.2019. PMID: 31234567",
      "3. Park J. Statin use. Example Heart J. 2017;4:20-9. https://doi.org/10.5555/",
      "park.2017.04",
    ], ["End."]);
    const entries = referenceEntries(pages);
    expect(entries?.map(({ doi, pmid, merged }) => ({ doi, pmid, merged }))).toEqual([
      { doi: "10.5555/jexcard.2016.13985", pmid: null, merged: false },
      { doi: "10.5555/zed.2019", pmid: "31234567", merged: false },
      { doi: "10.5555/park.2017.04", pmid: null, merged: false },
    ]);
  });

  it("marks an entry with two different DOIs or PMIDs as merged", () => {
    const pages = paper(body, [
      "References",
      `1. ${reference(1)} doi:10.5555/one.2019`,
      `2. ${reference(2)} doi:10.5555/one.2019 Kim S. Heart rate in sleep. Heart Example. 2018;7:1-8. doi:10.5555/two.2018`,
      `3. ${reference(3)} PMID: 30000001. Park J. Statin use. PMID: 30000002`,
      `4. ${reference(4)} doi:10.5555/four.2016. PMID: 30000004`,
    ], ["End."]);
    const entries = referenceEntries(pages);
    expect(entries?.map(({ doi, pmid, merged }) => ({ doi, pmid, merged }))).toEqual([
      { doi: "10.5555/one.2019", pmid: null, merged: false },
      { doi: null, pmid: null, merged: true },
      { doi: null, pmid: null, merged: true },
      { doi: "10.5555/four.2016", pmid: "30000004", merged: false },
    ]);
  });

  it("joins a word broken at a line end, and keeps a hyphen that is not a word break", () => {
    expect(joinEntryLines(["Zed A. Troponin and cardio-", "vascular death. J Example. 2019;12:100-", "9."])).toBe("Zed A. Troponin and cardiovascular death. J Example. 2019;12:100-9.");
    expect(joinEntryLines(["Lee M. Lowering HDL-", "C in older adults."])).toBe("Lee M. Lowering HDL-C in older adults.");
    const pages = paper(body, ["References", `1. ${reference(1)}`, "2. Kim S. Sleep and cardio-", "vascular events. Heart Example. 2018;7:1-8.", `3. ${reference(3)}`], ["End."]);
    expect(referenceEntries(pages)?.[1].text).toBe("Kim S. Sleep and cardiovascular events. Heart Example. 2018;7:1-8.");
  });

  it("keeps a citation wrapped before its page number, and leaves out a figure or box printed between entries", () => {
    const pages = paper(body, [
      "References",
      "1. Zed A, Lee M. Troponin and heart failure in older adults. J Example Cardiol. 2019;140:",
      "413. doi:10.5555/zed.2019",
      `2. ${reference(2)}`,
      "Figure 2. Survival by troponin group.",
      "Patients with higher troponin had shorter survival.",
      `3. ${reference(3)}`,
      "CLINICAL PERSPECTIVE",
      "Troponin is easy to measure in older adults.",
    ], ["End."]);
    const entries = referenceEntries(pages);
    expect(entries?.map(({ n }) => n)).toEqual([1, 2, 3]);
    expect(entries?.[0]).toMatchObject({ text: "Zed A, Lee M. Troponin and heart failure in older adults. J Example Cardiol. 2019;140: 413. doi:10.5555/zed.2019", doi: "10.5555/zed.2019" });
    expect(entries?.[1].text).toBe(reference(2));
    expect(entries?.[2].text).toBe(reference(3));
  });

  it("strips a footer that prints the paper's own DOI and citation on every page", () => {
    const footer = "J Example Cardiol. 2020;15:200-9. doi:10.5555/own.2020.77";
    const pages = paper(
      [...body, footer],
      ["Results text.", footer],
      ["References", `1. ${reference(1)}`, "2. Kim S. Heart rate in sleep. Heart Example. 2018;7:1-8. doi:10.5555/kim.", footer],
      ["2018.4", `3. ${reference(3)}`, footer],
    );
    const entries = referenceEntries(pages);
    expect(entries?.map(({ n, doi, merged }) => ({ n, doi, merged }))).toEqual([
      { n: 1, doi: null, merged: false },
      { n: 2, doi: "10.5555/kim.2018.4", merged: false },
      { n: 3, doi: null, merged: false },
    ]);
    expect(entries?.some(({ text }) => text.includes("own.2020"))).toBe(false);
  });

  it("strips the paper's own DOI printed in its first and last footers only", () => {
    const own = "© 2020 Example Society. doi:10.5555/own.2020.77";
    const pages = paper(
      [...body, own],
      ["Results text."],
      ["References", `1. ${reference(1)}`, `2. ${reference(2)}`, `3. ${reference(3)} doi:10.5555/three.2017`, own],
    );
    expect(referenceEntries(pages)?.map(({ doi, merged }) => ({ doi, merged }))).toEqual([
      { doi: null, merged: false }, { doi: null, merged: false }, { doi: "10.5555/three.2017", merged: false },
    ]);
  });

  it("keeps a number alone on a line inside an entry, and drops the page number at the page's edge", () => {
    const pages = paper(body, [
      "References",
      `1. ${reference(1)}`,
      "2. Kim S. Heart rate in sleep. Heart Example. 2018;7:1-",
      "8",
      "3. Park J. Statin use. Example Heart J. 2017;4:20-9. doi:10.5555/park.2017.",
      "056",
      `4. ${reference(4)}`,
    ], ["End."]);
    const entries = referenceEntries(pages);
    expect(entries?.[1].text).toBe("Kim S. Heart rate in sleep. Heart Example. 2018;7:1-8");
    expect(entries?.[2].doi).toBe("10.5555/park.2017.056");
    expect(entries?.[3].text).toBe(`${reference(4)} End.`);
  });

  it("gives null for numbers printed alone on their lines out of order", () => {
    const pages = paper(body, ["References", "1.", reference(1), "2.", reference(2), "7.", reference(7), "3.", reference(3)], ["End."]);
    expect(readReferenceList(pages)).toEqual({ entries: null, reason: "stray_number" });
  });

  it("uses the pages that print citations when there is no heading", () => {
    const pages = paper(body, ["Discussion ends here.", ...[1, 2, 3, 4, 5, 6, 7].map((n) => `${n}. ${reference(n)}`)]);
    expect(referenceEntries(pages)?.map(({ n }) => n)).toEqual([1, 2, 3, 4, 5, 6, 7]);
  });

  it("gives null for no heading and no reference pages", () => {
    expect(readReferenceList(paper(["Introduction", "Methods were set out before the analysis."], ["Results text only.", "Discussion text only."], ["Conclusion."]))).toEqual({ entries: null, reason: "no_section" });
  });

  it("gives null for broken numbering, an author-year list, a giant entry, too few entries and interleaved columns", () => {
    const listed = (...lines: string[]) => readReferenceList(paper(body, ["References", ...lines], ["End."]));
    expect(listed(`1. ${reference(1)}`, `2. ${reference(2)}`, `7. ${reference(7)}`, `3. ${reference(3)}`)).toEqual({ entries: null, reason: "stray_number" });
    expect(listed(
      "Kim S, Ode T (2018) Blood pressure in a registry of older adults. Heart Example 7:1-8",
      "Park J, Moss R (2017) Statin use after a first heart attack. Example Heart J 4:20-9",
      "Zed A, Lee M (2019) Troponin and heart failure in older adults. J Example Cardiol 12:100-9",
    )).toEqual({ entries: null, reason: "no_entries" });
    expect(listed(`1. ${reference(1)}`, `2. ${reference(2)}`, ...Array.from({ length: 30 }, () => "Text of another column read into this entry, line after line."), `3. ${reference(3)}`))
      .toEqual({ entries: null, reason: "long_entry" });
    expect(listed(`1. ${reference(1)}`, `2. ${reference(2)}`)).toEqual({ entries: null, reason: "too_few" });
    expect(listed(`3. ${reference(3)}`, `4. ${reference(4)}`, `5. ${reference(5)}`)).toEqual({ entries: null, reason: "not_from_1" });
    // Two columns read line by line: 1 and 4, 2 and 5, 3 and 6.
    expect(listed(`1. ${reference(1)}`, `4. ${reference(4)}`, `2. ${reference(2)}`, `5. ${reference(5)}`, `3. ${reference(3)}`, `6. ${reference(6)}`))
      .toEqual({ entries: null, reason: "stray_number" });
  });
});
