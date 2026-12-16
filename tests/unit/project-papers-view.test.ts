import { describe, expect, it } from "vitest";
import { findPapers, orderPapers, paperOrders, readPaperOrder, savePaperOrder } from "../../src/client/projectPapersView";
import type { Paper } from "../../src/shared/library";

const paper = (id: string, changes: Partial<Paper>) => ({
  id, title: "A study", authors: [], journal: null, year: null, doi: null, tags: [], readStatus: "queued", fileSha256: "x", ...changes,
}) as Paper;

const abe = paper("abe", { title: "Lung function and heart failure", authors: ["Ann Abe", "Bo Yi"], journal: "Lung Medicine", year: 2019, doi: "10.5555/abe.1", readStatus: "done" });
const cho = paper("cho", { title: "Biomarkers in older adults", authors: ["Ben Chö", "Ann Abe", "Cy Dov"], journal: "Clinical Chemistry", year: 2024, fileSha256: null, tags: ["cohort"] });
const dov = paper("dov", { title: "Zinc and outcomes", authors: ["Cy Dov"], journal: null, year: null, readStatus: "reading" });
const eng = paper("eng", { title: "Another study of outcomes", authors: [], journal: "Heart", year: 2019 });
const papers = [abe, cho, dov, eng];
const ids = (list: Paper[]) => list.map(({ id }) => id);

describe("finding papers in a project (M64)", () => {
  it("matches every word in the title, authors, journal, DOI or tags, in any order, ignoring case and accents", () => {
    expect(ids(findPapers(papers, ""))).toEqual(["abe", "cho", "dov", "eng"]);
    expect(ids(findPapers(papers, "  "))).toEqual(["abe", "cho", "dov", "eng"]);
    expect(ids(findPapers(papers, "abe"))).toEqual(["abe", "cho"]);
    expect(ids(findPapers(papers, "CHO"))).toEqual(["cho"]);
    expect(ids(findPapers(papers, "heart failure abe"))).toEqual(["abe"]);
    expect(ids(findPapers(papers, "clinical chemistry"))).toEqual(["cho"]);
    expect(ids(findPapers(papers, "10.5555/abe"))).toEqual(["abe"]);
    expect(ids(findPapers(papers, "cohort"))).toEqual(["cho"]);
    expect(ids(findPapers(papers, "outcomes zinc"))).toEqual(["dov"]);
    expect(ids(findPapers(papers, "lung 2024"))).toEqual([]);
    expect(ids(findPapers(papers, "2019"))).toEqual(["abe", "eng"]);
  });

  it("orders by year, first author, title, reading status or missing PDF, papers without a year last", () => {
    expect(Object.keys(paperOrders)).toEqual(["newest", "oldest", "author", "title", "unread", "noPdf"]);
    // Within a year, by study label as in the evidence table.
    expect(ids(orderPapers(papers, "newest"))).toEqual(["cho", "abe", "eng", "dov"]);
    expect(ids(orderPapers(papers, "oldest"))).toEqual(["abe", "eng", "cho", "dov"]);
    // The first author's family name, as the evidence table labels studies; a paper without authors by its title.
    expect(ids(orderPapers(papers, "author"))).toEqual(["abe", "eng", "cho", "dov"]);
    expect(ids(orderPapers(papers, "title"))).toEqual(["eng", "cho", "abe", "dov"]);
    expect(ids(orderPapers(papers, "unread"))).toEqual(["cho", "eng", "dov", "abe"]);
    expect(ids(orderPapers(papers, "noPdf"))).toEqual(["cho", "abe", "eng", "dov"]);
    // The list it was given is left as it was.
    expect(ids(papers)).toEqual(["abe", "cho", "dov", "eng"]);
  });

  it("remembers the order per project, and starts newest first", () => {
    const store = new Map<string, string>();
    Object.assign(globalThis, { localStorage: { getItem: (key: string) => store.get(key) ?? null, setItem: (key: string, value: string) => store.set(key, value) } });
    try {
      expect(readPaperOrder("p1")).toBe("newest");
      savePaperOrder("p1", "author");
      expect(readPaperOrder("p1")).toBe("author");
      expect(readPaperOrder("p2")).toBe("newest");
      store.set("reader-project-papers-order:p3", "sideways");
      expect(readPaperOrder("p3")).toBe("newest");
    } finally {
      Reflect.deleteProperty(globalThis, "localStorage");
    }
  });
});
