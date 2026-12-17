import { describe, expect, it } from "vitest";
import { matchEntry, readCitationsReply, type ListLookups, type CitationReading } from "../../src/server/paper-list";
import type { ReferenceMetadata } from "../../src/shared/references";

const record = (changes: Partial<ReferenceMetadata>): ReferenceMetadata => ({
  title: "A paper", authors: ["Ann Zed"], journal: "J Example", year: 2020, doi: null, pmid: null, pmcid: null, abstract: null,
  volume: null, issue: null, pages: null, journalAbbrev: null, ...changes,
});
const hu = record({
  title: "Effect of orthostatic hypotension on long-term prognosis of elderly patients with stable coronary artery disease: a retrospective cohort study",
  authors: ["Jiaman Hu", "Jianing Chi"], journal: "Frontiers in Cardiovascular Medicine", year: 2024, doi: "10.3389/fcvm.2024.1342379", pmid: "38682102",
});
const trial = record({ title: "A randomized trial of a new drug for hypertension in older adults", authors: ["Ann Zed", "Mia Lee"], year: 2020, pmid: "11111111" });
// Shares most words with the trial, but is another study.
const nearMiss = record({ title: "A randomized trial of a new drug for hypertension in younger adults with diabetes and gallstones", authors: ["Ann Zed"], year: 2020, pmid: "22222222" });

/** Lookups that answer from a fixed list and record what was asked. */
function lookups(pubMed: ReferenceMetadata[], crossref: ReferenceMetadata[] = []) {
  const asked: string[] = [];
  const found: ListLookups = {
    async byPmid(pmid) { asked.push(`pmid ${pmid}`); return pubMed.find((item) => item.pmid === pmid) ?? null; },
    async byDoi(doi) { asked.push(`doi ${doi}`); return [...pubMed, ...crossref].find((item) => item.doi === doi) ?? null; },
    async byPmcid(pmcid) { asked.push(`pmcid ${pmcid}`); return pubMed.find((item) => item.pmcid === pmcid) ?? null; },
    async searchTitle(title) { asked.push(`title ${title}`); return pubMed; },
    async searchCitation(text) { asked.push(`crossref ${text}`); return crossref; },
  };
  return { found, asked };
}
const reading = (changes: Partial<CitationReading>): CitationReading => ({ title: null, firstAuthor: null, year: null, journal: null, ...changes });

describe("finding the exact paper for each entry (M68)", () => {
  it("looks a paper up by the PMID, DOI or PMC id written in it, before any title search", async () => {
    const { found, asked } = lookups([hu, { ...trial, pmcid: "PMC1234567" }]);
    expect(await matchEntry("Hu J. Effect of orthostatic hypotension. 2024. PMID: 38682102", null, found)).toMatchObject({ status: "found", how: "pmid", candidates: [hu] });
    expect(await matchEntry("Hu J et al. 2024. doi:10.3389/fcvm.2024.1342379.", null, found)).toMatchObject({ status: "found", how: "doi", candidates: [hu] });
    expect(await matchEntry("https://pmc.ncbi.nlm.nih.gov/articles/PMC1234567/", null, found)).toMatchObject({ status: "found", how: "pmcid" });
    expect(asked.some((question) => question.startsWith("title"))).toBe(false);
  });

  it("finds a paper by its title only when the title, year and first author all agree", async () => {
    const entry = "Zed A, Lee M. A randomized trial of a new drug for hypertension in older adults. J Example. 2020;3:10-19.";
    const read = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    expect(await matchEntry(entry, read, lookups([nearMiss, trial]).found)).toMatchObject({ status: "title", how: "title", candidates: [trial] });
    // The near miss alone is not taken.
    expect(await matchEntry(entry, read, lookups([nearMiss]).found)).toMatchObject({ status: "not_found", candidates: [] });
    // A year three years off, or another first author, is not the paper.
    expect(await matchEntry(entry, read, lookups([{ ...trial, year: 2017 }]).found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry(entry, read, lookups([{ ...trial, authors: ["Bo Yi"] }]).found)).toMatchObject({ status: "not_found" });
    // A two-letter family name is still checked.
    const short = reading({ title: hu.title, firstAuthor: "Hu", year: 2024 })
    expect(await matchEntry(`Hu J, Chi J. ${hu.title}. 2024.`, short, lookups([{ ...hu, pmid: "1", doi: null, authors: ["Ann Li"] }]).found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry(`Hu J, Chi J. ${hu.title}. 2024.`, short, lookups([{ ...hu, doi: null }]).found)).toMatchObject({ status: "title" });
    // A year one off (online first, then print) is the paper.
    expect(await matchEntry(entry, read, lookups([{ ...trial, year: 2021 }]).found)).toMatchObject({ status: "title" });
  });

  it("tells titles apart by their numbers", async () => {
    const part = (n: string, pmid: string) => record({ title: `Blood pressure in older adults, part ${n}`, authors: ["Ann Zed"], year: 2020, pmid });
    const read = reading({ title: "Blood pressure in older adults, part 2", firstAuthor: "Zed", year: 2020 });
    expect(await matchEntry("Zed A. Blood pressure in older adults, part 2. J Example. 2020.", read, lookups([part("1", "1"), part("2", "2")]).found))
      .toMatchObject({ status: "title", candidates: [part("2", "2")] });
  });

  it("prefers the paper of the cited year over a letter or correction a year later, and skips records without authors", async () => {
    const entry = "Zed A. A randomized trial of a new drug for hypertension in older adults. 2020.";
    const read = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    const reply = { ...trial, pmid: "44444444", year: 2021 };
    const correction = { ...trial, pmid: "55555555", authors: [] };
    expect(await matchEntry(entry, read, lookups([reply, trial, correction]).found)).toMatchObject({ status: "title", candidates: [trial] });
    // Without a year in the citation, both stay for the owner to choose.
    expect(await matchEntry(entry, { ...read, year: null }, lookups([reply, trial]).found)).toMatchObject({ status: "several" });
  });

  it("offers at most 5 papers to choose from, and says how many more fit", async () => {
    const entry = "Zed A. A randomized trial of a new drug for hypertension in older adults. 2020.";
    const read = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    const many = Array.from({ length: 8 }, (_, index) => ({ ...trial, pmid: String(70000000 + index) }));
    expect(await matchEntry(entry, read, lookups(many).found)).toMatchObject({ status: "several", more: 3, candidates: many.slice(0, 5) });
  });

  it("takes a citation that gives only the main title, when PubMed's title starts with it and the author and year agree (M70)", async () => {
    const full = record({ title: "Blood pressure targets and their effects: physiological insights, role in heart disease, and emerging treatment strategies", authors: ["Henry N Zed"], year: 2021, pmid: "1" });
    const read = reading({ title: "Blood pressure targets and their effects", firstAuthor: "Zed", year: 2021 });
    const entry = "Zed HN, et al. Blood pressure targets and their effects. Eur Heart J. 2021.";
    expect(await matchEntry(entry, read, lookups([full]).found)).toMatchObject({ status: "title", candidates: [full] });
    // Not when the shortened title is someone else's paper, or the author is not given to confirm it.
    expect(await matchEntry(entry, read, lookups([{ ...full, authors: ["Ann Yi"] }]).found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry(entry, { ...read, firstAuthor: null }, lookups([full]).found)).toMatchObject({ status: "not_found" });
    // A title that only shares its first words is not the start of it.
    const other = { ...full, title: "Blood pressure targets and their effectsome in mice" };
    expect(await matchEntry(entry, read, lookups([other]).found)).toMatchObject({ status: "not_found" });
  });

  it("takes a one-word title when it is the whole title, by its author and year (M70)", async () => {
    const whole = record({ title: "Hypertension.", authors: ["Peter Lee"], year: 2019, pmid: "2" });
    const review = record({ title: "Hypertension: a review of mechanisms", authors: ["Ann Zed"], year: 2019, pmid: "3" });
    const read = reading({ title: "Hypertension", firstAuthor: "Lee", year: 2019 });
    expect(await matchEntry("Lee P, et al. Hypertension. Nat Rev Dis Primers. 2019.", read, lookups([review, whole]).found)).toMatchObject({ status: "title", candidates: [whole] });
  });

  it("sets aside a trial name the citation adds in brackets, for the search and the comparison (M70)", async () => {
    const trial = record({ title: "Antiinflammatory Therapy with Exampleumab for Heart Disease.", authors: ["Paul M Yi"], year: 2017, pmid: "4" });
    const read = reading({ title: "Antiinflammatory therapy with exampleumab for heart disease (ALPHA)", firstAuthor: "Yi", year: 2017 });
    const { found, asked } = lookups([trial]);
    expect(await matchEntry("Yi PM, et al. Antiinflammatory therapy with exampleumab for heart disease (ALPHA). N Engl J Med. 2017.", read, found))
      .toMatchObject({ status: "title", candidates: [trial] });
    expect(asked).toContain("title Antiinflammatory therapy with exampleumab for heart disease");
    // Brackets that belong to the title stay.
    const lpa = record({ title: "Lipoprotein(a) in atherosclerotic cardiovascular disease", authors: ["Florian Kronenberg"], year: 2022, pmid: "5" });
    const lpaRead = reading({ title: "Lipoprotein(a) in atherosclerotic cardiovascular disease", firstAuthor: "Kronenberg", year: 2022 });
    const lpaLookups = lookups([lpa]);
    expect(await matchEntry("Kronenberg F. Lipoprotein(a) in atherosclerotic cardiovascular disease. Eur Heart J. 2022.", lpaRead, lpaLookups.found)).toMatchObject({ status: "title" });
    expect(lpaLookups.asked).toContain("title Lipoprotein(a) in atherosclerotic cardiovascular disease");
  });

  it("refuses a paper from another journal: a reprint of the same abstract a year later is not the cited paper (M70)", async () => {
    const title = "Examplestatin to prevent vascular events in men and women with elevated blood pressure";
    const nejm = record({ title: `${title}.`, authors: ["Paul M Yi"], journal: "The New England journal of medicine", year: 2008, pmid: "18000001" });
    const reprint = record({ title: "Examplestatin to Prevent Vascular Events in Men and Women with Elevated Blood Pressure", authors: ["P.M. Yi"], journal: "Journal of Vascular Surgery", year: 2009, doi: "10.5555/jvs.2008.1" });
    const read = reading({ title, firstAuthor: "Yi", year: 2008, journal: "N Engl J Med" });
    const entry = `Yi PM, et al. ${title} (BETA). N Engl J Med. 2008.`;
    expect(await matchEntry(entry, read, lookups([], [reprint]).found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry(entry, read, lookups([nejm], [reprint]).found)).toMatchObject({ status: "title", candidates: [nejm] });
  });

  it("knows a journal by its abbreviation (M70)", async () => {
    const { journalsAgree } = await import("../../src/server/paper-list");
    for (const [cited, full] of [["N Engl J Med", "The New England journal of medicine"], ["Eur Heart J", "European heart journal"], ["Lancet", "The Lancet"],
      ["JAMA Cardiol", "JAMA cardiology"], ["Nat Rev Dis Primers", "Nature reviews. Disease primers"], ["Circulation", "Circulation"],
      ["J Clin Lipidol", "Journal of clinical lipidology"], ["Endotext", "Endotext"], ["Front Cardiovasc Med", "Frontiers in Cardiovascular Medicine"]]) {
      expect(journalsAgree(cited, full), `${cited} / ${full}`).toBe(true);
    }
    expect(journalsAgree("N Engl J Med", "Journal of Vascular Surgery")).toBe(false);
    expect(journalsAgree("Circulation", "Circulation Research")).toBe(true);
    expect(journalsAgree("Eur Heart J", "European journal of heart failure")).toBe(false);
  });

  it("rejoins words a PDF broke at a line end or a ligature, when the title as written finds nothing (M72)", async () => {
    const pore = record({ title: "Narrow valve syndrome and mortality: a cohort study of patients with measured blood pressure and known comorbidities", authors: ["Anna Lee"], year: 2020, pmid: "6" });
    const drug = record({ title: "Exampleflozin in Patients with Chronic Heart Disease.", authors: ["Hiddo Yi"], year: 2020, pmid: "7" });
    // PubMed finds nothing for "syn" and "drome"; the search with the words rejoined finds the paper.
    const titles = (wanted: ReferenceMetadata) => {
      const asked: string[] = [];
      const found: ListLookups = { ...lookups([]).found, async searchTitle(title) { asked.push(title); return /- | fl /.test(title) ? [] : [wanted]; } };
      return { found, asked };
    };
    const one = titles(pore);
    expect(await matchEntry("Lee A, et al. Narrow valve syn- drome and mortality: a cohort study of patients with mea- sured blood pressure and known comorbidities. Scand J Clin Lab Invest 2020; 80:412-22.",
      reading({ title: "Narrow valve syn- drome and mortality: a cohort study of patients with mea- sured blood pressure and known comorbidities", firstAuthor: "Lee", year: 2020 }), one.found)).toMatchObject({ status: "title", candidates: [pore] });
    expect(one.asked.at(-1)).toBe("Narrow valve syndrome and mortality: a cohort study of patients with measured blood pressure and known comorbidities");
    const two = titles(drug);
    expect(await matchEntry("Yi HJL, et al. Example gli fl ozin in patients with chronic heart disease. N Engl J Med. 2020;383:1436-1446.",
      reading({ title: "Example gli fl ozin in patients with chronic heart disease", firstAuthor: "Yi", year: 2020, journal: "N Engl J Med" }), two.found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry("Yi HJL, et al. Exam- ple fl ozin in patients with chronic heart disease. N Engl J Med. 2020;383:1436-1446.",
      reading({ title: "Exam- ple fl ozin in patients with chronic heart disease", firstAuthor: "Yi", year: 2020 }), titles(drug).found)).toMatchObject({ status: "title", candidates: [drug] });
  });

  it("takes a short title only with a first author to confirm it: a fragment of a citation is not a paper (M72)", async () => {
    const chapter = record({ title: "Cardiac Surgery", authors: ["Ann Zed"], journal: "StatPearls", year: 2024, pmid: "8" });
    const fragment = "cardiac surgery. Int. J. Mol. Sci 18:1662.";
    expect(await matchEntry(fragment, reading({ title: "cardiac surgery" }), lookups([chapter]).found)).toMatchObject({ status: "not_found" });
    expect(await matchEntry("Zed A. Cardiac surgery. StatPearls. 2024.", reading({ title: "Cardiac surgery", firstAuthor: "Zed", year: 2024 }), lookups([chapter]).found))
      .toMatchObject({ status: "title", candidates: [chapter] });
    // A long title without an author can still be found.
    const long = record({ title: "Global, regional, and national burden of heart disease, 1990-2017: a systematic analysis", authors: ["Heart Collaboration"], year: 2020, pmid: "9" });
    expect(await matchEntry("Global, regional, and national burden of heart disease, 1990-2017: a systematic analysis. Lancet. 2020.",
      reading({ title: "Global, regional, and national burden of heart disease, 1990-2017: a systematic analysis", year: 2020 }), lookups([long]).found)).toMatchObject({ status: "title" });
  });

  it("ignores accents in names, and a group listed as first author does not contradict a cited person (M73)", async () => {
    const accented = record({ title: "Narrow valve syndrome is associated with increased levels of heart-promoting proteins", authors: ["Markus Sällman Almén"], year: 2019, pmid: "11" });
    expect(await matchEntry("Almen M, et al. Narrow valve syndrome is associated with increased levels of heart-promoting proteins. Heart Rep. 2019.",
      reading({ title: "Narrow valve syndrome is associated with increased levels of heart-promoting proteins", firstAuthor: "Almen", year: 2019 }), lookups([accented]).found)).toMatchObject({ status: "title" });
    const consortium = record({ title: "Association of blood pressure and heart rate with mortality in general population cohorts: a collaborative meta-analysis", authors: ["Heart Prognosis Consortium", "Kunihiro Zed"], year: 2010, pmid: "12" });
    expect(await matchEntry("Zed K, et al. Association of blood pressure and heart rate with mortality in general population cohorts: a collaborative meta-analysis. Lancet. 2010.",
      reading({ title: "Association of blood pressure and heart rate with mortality in general population cohorts: a collaborative meta-analysis", firstAuthor: "Zed", year: 2010 }), lookups([consortium]).found)).toMatchObject({ status: "title" });
    const group = record({ title: "Efficacy and safety of lowering therapy among men and women: meta-analysis of individual data", authors: ["Blood Pressure Trialists' (BPT) Collaboration"], year: 2015, pmid: "13" });
    expect(await matchEntry("Blood Pressure Trialist’s Collaborators, Yi B, et al. Efficacy and safety of lowering therapy among men and women: meta-analysis of individual data. Lancet. 2015.",
      reading({ title: "Efficacy and safety of lowering therapy among men and women: meta-analysis of individual data", firstAuthor: "Blood Pressure Trialist’s Collaborators", year: 2015 }), lookups([group]).found)).toMatchObject({ status: "title" });
    // Another person as first author still refuses the paper.
    expect(await matchEntry("Zed K, et al. Narrow valve syndrome is associated with increased levels of heart-promoting proteins. Heart Rep. 2019.",
      reading({ title: "Narrow valve syndrome is associated with increased levels of heart-promoting proteins", firstAuthor: "Zed", year: 2019 }), lookups([accented]).found)).toMatchObject({ status: "not_found" });
  });

  it("reads a journal name the PDF broke, and compares titles letter by letter so spacing does not matter (M73)", async () => {
    const lab = record({ title: "Validating laboratory results in a national observational cohort study without field centers", authors: ["Sarah R Yi"], journal: "Clinical biochemistry", year: 2014, pmid: "14" });
    expect(await matchEntry("Yi SR, et al. Validating laboratory results in a national obser- vational cohort study without field centers. Clin Bio- chem. 2014.",
      reading({ title: "Validating laboratory results in a national obser- vational cohort study without field centers", firstAuthor: "Yi", year: 2014, journal: "Clin Bio- chem" }), lookups([lab]).found)).toMatchObject({ status: "title" });
    const ratio = record({ title: "Impaired selective valve filtration captured by eBPsys/eBPdia ratio is associated with mortality in a population based cohort of older women", authors: ["Linnea Zed"], journal: "Scientific reports", year: 2022, pmid: "15" });
    const asked: string[] = [];
    const found: ListLookups = { ...lookups([]).found, async searchTitle(title) { asked.push(title); return /fi ltration|ebp sys|ebpsys/i.test(title) ? [] : [ratio]; } };
    expect(await matchEntry("Zed L, et al. Impaired selective valve fi ltration captured by eBP sys / eBP dia ratio is associated with mortality in a population based cohort of older women. Sci Rep. 2022.",
      reading({ title: "Impaired selective valve fi ltration captured by eBP sys / eBP dia ratio is associated with mortality in a population based cohort of older women", firstAuthor: "Zed", year: 2022, journal: "Sci Rep" }), found)).toMatchObject({ status: "title", candidates: [ratio] });
    // The last search keeps the title's longer words only.
    expect(asked.at(-1)).toBe("Impaired selective valve filtration captured ratio associated mortality population based cohort older women");
  });

  it("asks the owner to choose when two papers fit, and tries Crossref when PubMed has none", async () => {
    const entry = "Zed A. A randomized trial of a new drug for hypertension in older adults. 2020.";
    const read = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    const twin = { ...trial, pmid: "33333333", journal: "Another journal" };
    expect(await matchEntry(entry, read, lookups([trial, twin]).found)).toMatchObject({ status: "several", candidates: [trial, twin] });
    const fromCrossref = { ...trial, pmid: null, doi: "10.5555/zed.1" };
    expect(await matchEntry(entry, read, lookups([], [fromCrossref]).found)).toMatchObject({ status: "title", candidates: [fromCrossref] });
  });

  it("never searches with a title that is not in the entry, so a misreading finds nothing", async () => {
    const { found, asked } = lookups([trial]);
    const invented = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    expect(await matchEntry("Lee M. A cohort of older adults. Age. 2018.", invented, found)).toMatchObject({ status: "not_found" });
    expect(asked).toEqual([]);
    expect(await matchEntry("Lee M. A cohort of older adults. Age. 2018.", null, found)).toMatchObject({ status: "not_found" });
  });

  it("falls back to the title when a written PMID is not found", async () => {
    const entry = "Zed A. A randomized trial of a new drug for hypertension in older adults. 2020. PMID: 99999999";
    const read = reading({ title: "A randomized trial of a new drug for hypertension in older adults", firstAuthor: "Zed", year: 2020 });
    expect(await matchEntry(entry, read, lookups([trial]).found)).toMatchObject({ status: "title", candidates: [trial] });
  });
});

describe("Claude's reading of the citations (M68)", () => {
  it("keeps each entry's reading by its number, and ignores numbers that were not asked", () => {
    const reply = JSON.stringify({ citations: [
      { n: 2, title: "A cohort of older adults.", firstAuthor: "Lee", year: 2018, journal: "Age" },
      { n: 7, title: "Invented", firstAuthor: "X", year: 2001, journal: null },
      { n: 1, title: " ", firstAuthor: null, year: "2020", journal: null },
    ] });
    const readings = readCitationsReply(reply, [1, 2]);
    expect(readings.get(2)).toEqual({ title: "A cohort of older adults.", firstAuthor: "Lee", year: 2018, journal: "Age" });
    expect(readings.get(1)).toEqual({ title: null, firstAuthor: null, year: 2020, journal: null });
    expect(readings.has(7)).toBe(false);
    expect(() => readCitationsReply("not json", [1])).toThrow("Claude did not return a usable reading of the list. Try again.");
  });
});

describe("PubMed's title search (M68)", () => {
  it("leaves out AND, OR, NOT and PubMed's stopwords, which make a title search find nothing", async () => {
    const { titleQuery } = await import("../../src/server/project-articles");
    expect(titleQuery("Lipoprotein Receptor and Chronic Heart Disease.")).toBe("lipoprotein[ti] AND receptor[ti] AND chronic[ti] AND heart[ti] AND disease[ti]");
    expect(titleQuery("Effects of drug A with or without drug B: not a trial, part 2")).toBe("effects[ti] AND drug[ti] AND drug[ti] AND trial[ti] AND part[ti] AND 2[ti]");
    // A number joined to letters is not a word of its own: PubMed has "beta2-microglobulin", not "2".
    expect(titleQuery("β2-microglobulin, not muscle mass, accounts for the association")).toBe("microglobulin[ti] AND muscle[ti] AND mass[ti] AND accounts[ti] AND association[ti]");
  });
});
