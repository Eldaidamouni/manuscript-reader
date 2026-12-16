import { eq } from "drizzle-orm";
import { citekeysIn } from "../shared/citations";
import type { Paper } from "../shared/library";
import { authorParts } from "../shared/passages";
import type { ReferenceFormat } from "../shared/references";
import type { ReaderDatabase } from "./database";
import { listPapers } from "./library-store";
import { draftVersions, manuscriptVersions, outlineNodes, papers, projects } from "./schema";

function foldWord(text: string) {
  return text.normalize("NFKD").replace(/\p{M}/gu, "").toLowerCase().replace(/[^a-z0-9]/g, "");
}

function baseCitekey(paper: Paper) {
  const author = paper.authors[0] ? authorParts(paper.authors[0]) : undefined;
  const family = foldWord(author?.family ?? author?.literal ?? "");
  const year = paper.year?.toString() ?? "nd";
  const title = foldWord(paper.title.match(/[\p{L}\p{N}]+/u)?.[0] ?? "") || "paper";
  return (/^[a-z]/.test(family) ? family : "author") + year + title;
}

export function assignCitekeys(db: ReaderDatabase, paperIds?: string[]): Paper[] {
  const ids = paperIds ? new Set(paperIds) : undefined;
  return db.transaction((tx) => {
    const active = listPapers(tx, { q: "", tag: "" }).filter((paper) => !ids || ids.has(paper.id));
    active.sort((left, right) => left.id.localeCompare(right.id, "en"));
    if (active.every((paper) => paper.citekey)) return active;
    const occupied = new Set(tx.select({ key: papers.citekey }).from(papers).all().flatMap(({ key }) => key ? [key] : []));
    // A key still cited in any project's text, or in a copy History or Draft versions can bring back, is never
    // given to another paper, even after its own paper was deleted permanently: the old citations would silently
    // point at the new one.
    const texts = [
      ...tx.select({ text: projects.manuscriptMd }).from(projects).all(),
      ...tx.select({ text: outlineNodes.draftMd }).from(outlineNodes).all(),
      ...tx.select({ text: manuscriptVersions.markdown }).from(manuscriptVersions).all(),
      ...tx.select({ text: draftVersions.draftMd }).from(draftVersions).all(),
    ];
    for (const { text } of texts) if (text) for (const key of citekeysIn(text)) occupied.add(key);
    return active.map((paper) => {
      if (paper.citekey) return paper;
      const base = baseCitekey(paper);
      let key = base;
      for (let suffix = 2; occupied.has(key); suffix += 1) key = `${base}-${suffix}`;
      tx.update(papers).set({ citekey: key }).where(eq(papers.id, paper.id)).run();
      occupied.add(key);
      return { ...paper, citekey: key };
    });
  }, { behavior: "immediate" });
}

const texEscapes: Record<string, string> = {
  "\\": "\\textbackslash{}",
  "{": "\\{",
  "}": "\\}",
  "&": "\\&",
  "%": "\\%",
  "$": "\\$",
  "#": "\\#",
  "_": "\\_",
  "~": "\\textasciitilde{}",
  "^": "\\textasciicircum{}",
};

function bibtexValue(value: string) {
  return value.replace(/[\\{}&%$#_~^]/g, (character) => texEscapes[character]).replace(/\s+/gu, " ").trim();
}

function bibtex(record: Paper & { citekey: string }) {
  const authors = record.authors.map((author) => {
    const parts = authorParts(author);
    if (parts.literal) return `{${bibtexValue(parts.literal)}}`;
    return [parts.family, parts.given].filter(Boolean).map((name) => bibtexValue(name ?? "")).join(", ");
  }).join(" and ");
  const fields = [
    ["title", bibtexValue(record.title)],
    ["author", authors],
    ["journal", record.journal && bibtexValue(record.journal)],
    ["shortjournal", record.journalAbbrev && bibtexValue(record.journalAbbrev)],
    ["year", record.year?.toString()],
    ["volume", record.volume && bibtexValue(record.volume)],
    ["number", record.issue && bibtexValue(record.issue)],
    ["pages", record.pages && bibtexValue(record.pages)],
    ["doi", record.doi && bibtexValue(record.doi)],
    ["pmid", record.pmid && bibtexValue(record.pmid)],
    ["pmcid", record.pmcid && bibtexValue(record.pmcid)],
    ["abstract", record.abstract && bibtexValue(record.abstract)],
  ];
  return [
    `@article{${record.citekey},`,
    ...fields.filter((field) => field[1]).map(([name, value]) =>
      `  ${name} = ${name === "title" ? "{{" + value + "}}" : "{" + value + "}"},`),
    "}",
  ].join("\n");
}

function ris(record: Paper & { citekey: string }) {
  const fields = [
    ["TY", "JOUR"],
    ["ID", record.citekey],
    ["TI", record.title],
    ...record.authors.map((author) => ["AU", author]),
    ["JO", record.journal],
    ["J2", record.journalAbbrev],
    ["PY", record.year?.toString()],
    ["VL", record.volume],
    ["IS", record.issue],
    ["SP", record.pages],
    ["DO", record.doi],
    ["AN", record.pmid],
    ["UR", record.pmid && `https://pubmed.ncbi.nlm.nih.gov/${record.pmid}/`],
    ["AB", record.abstract],
  ];
  return [
    ...fields.filter((field) => field[1]).map(([tag, value]) => `${tag}  - ${value?.replace(/\s+/gu, " ").trim()}`),
    "ER  -",
  ].join("\n");
}

function cslJson(record: Paper & { citekey: string }) {
  return {
    id: record.citekey,
    type: "article-journal",
    title: record.title,
    author: record.authors.map(authorParts),
    "container-title": record.journal ?? undefined,
    "container-title-short": record.journalAbbrev ?? undefined,
    issued: record.year ? { "date-parts": [[record.year]] } : undefined,
    volume: record.volume ?? undefined,
    issue: record.issue ?? undefined,
    page: record.pages ?? undefined,
    DOI: record.doi ?? undefined,
    PMID: record.pmid ?? undefined,
    PMCID: record.pmcid ?? undefined,
    abstract: record.abstract ?? undefined,
  };
}

export function renderReferences(records: Paper[], format: ReferenceFormat): string {
  const sorted = records.map((record) => {
    if (!record.citekey || !/^[A-Za-z0-9][A-Za-z0-9_.-]*$/.test(record.citekey)) {
      throw new Error("A reference is missing a valid citekey.");
    }
    return { ...record, citekey: record.citekey };
  }).sort((a, b) => a.citekey.localeCompare(b.citekey, "en"));
  if (format === "csl-json") return JSON.stringify(sorted.map(cslJson), null, 2) + "\n";
  if (!sorted.length) return "";
  return sorted.map(format === "bibtex" ? bibtex : ris).join("\n\n") + "\n";
}
