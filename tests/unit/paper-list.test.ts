import { describe, expect, it } from "vitest";
import { listIdentifiers, maxListEntries, splitPaperList } from "../../src/shared/paper-list";

describe("splitting a pasted list of papers (M68)", () => {
  it("splits a numbered reference list and joins entries that wrap over lines", () => {
    const text = [
      "References",
      "1. Hu J, Chi J, Cai H, et al. Effect of orthostatic hypotension on long-term prognosis",
      "   of elderly patients with stable coronary artery disease. Front Cardiovasc Med. 2024;11:1342379.",
      "2. Zed A, Lee M. A trial of a new drug. J Example. 2020;3(2):10-19.",
      "10. Yi B. A registry of heart failure. Heart. 2016;5:1-9.",
    ].join("\n");
    expect(splitPaperList(text)).toEqual([
      "Hu J, Chi J, Cai H, et al. Effect of orthostatic hypotension on long-term prognosis of elderly patients with stable coronary artery disease. Front Cardiovasc Med. 2024;11:1342379.",
      "Zed A, Lee M. A trial of a new drug. J Example. 2020;3(2):10-19.",
      "Yi B. A registry of heart failure. Heart. 2016;5:1-9.",
    ]);
  });

  it("splits bracketed and parenthesised numbers", () => {
    expect(splitPaperList("[1] First paper title. 2020.\n[2] Second paper title. 2021.")).toEqual(["First paper title. 2020.", "Second paper title. 2021."]);
    expect(splitPaperList("(1) First paper. 2020.\n(2) Second paper. 2021.")).toEqual(["First paper. 2020.", "Second paper. 2021."]);
    expect(splitPaperList("1) First paper. 2020.\n2) Second paper. 2021.")).toEqual(["First paper. 2020.", "Second paper. 2021."]);
  });

  it("splits on blank lines when entries are paragraphs, else one per line", () => {
    expect(splitPaperList("Zed A. A trial of a new drug.\nJ Example. 2020.\n\nLee M. A cohort of older adults.\nAge. 2018.\n")).toEqual([
      "Zed A. A trial of a new drug. J Example. 2020.", "Lee M. A cohort of older adults. Age. 2018.",
    ]);
    expect(splitPaperList("10.3389/fcvm.2024.1342379\r\nPMID: 38682102\r\n  A cohort of older adults  \n")).toEqual([
      "10.3389/fcvm.2024.1342379", "PMID: 38682102", "A cohort of older adults",
    ]);
  });

  it("leaves out empty text and a lone References heading, and stops at the limit", () => {
    expect(splitPaperList("   \n\n ")).toEqual([]);
    expect(splitPaperList("REFERENCES:\nA trial of a new drug")).toEqual(["A trial of a new drug"]);
    const long = Array.from({ length: maxListEntries + 5 }, (_, index) => `${index + 1}. Paper number ${index + 1}.`).join("\n");
    expect(splitPaperList(long)).toHaveLength(maxListEntries + 5);
    expect(maxListEntries).toBe(100);
  });

  it("does not take a year or a volume at the start of a line for a number", () => {
    expect(splitPaperList("Zed A. A trial of a new drug.\n2020. J Example 3: 10-19.\n\nLee M. A cohort. 2018.")).toEqual([
      "Zed A. A trial of a new drug. 2020. J Example 3: 10-19.", "Lee M. A cohort. 2018.",
    ]);
  });
});

describe("identifiers inside a citation (M68)", () => {
  it("finds DOIs, without the full stop or bracket that ends the citation", () => {
    expect(listIdentifiers("Hu J. Effect. Front Cardiovasc Med. 2024. doi:10.3389/fcvm.2024.1342379.")).toEqual({ doi: "10.3389/fcvm.2024.1342379", pmid: null, pmcid: null });
    expect(listIdentifiers("See https://doi.org/10.1002/(SICI)1097-0258(19980430)17:8<857::AID-SIM777>3.0.CO;2-E)")).toMatchObject({ doi: "10.1002/(sici)1097-0258(19980430)17:8<857::aid-sim777>3.0.co;2-e" });
    expect(listIdentifiers("https://dx.doi.org/10.1161/CIRCGEN.121.003421,")).toMatchObject({ doi: "10.1161/circgen.121.003421" });
  });

  it("finds PMIDs and PMC ids written out, as links, or alone", () => {
    expect(listIdentifiers("A trial. 2020. PMID: 38682102; PMCID: PMC1234567.")).toEqual({ doi: null, pmid: "38682102", pmcid: "PMC1234567" });
    expect(listIdentifiers("https://pubmed.ncbi.nlm.nih.gov/38682102/")).toMatchObject({ pmid: "38682102" });
    expect(listIdentifiers("38682102")).toMatchObject({ pmid: "38682102" });
    expect(listIdentifiers("https://pmc.ncbi.nlm.nih.gov/articles/PMC9529190/")).toMatchObject({ pmcid: "PMC9529190" });
    // A page range or a year is not a PMID.
    expect(listIdentifiers("Zed A. A trial. J Example. 2020;3:1342379-1342390.")).toEqual({ doi: null, pmid: null, pmcid: null });
  });
});
