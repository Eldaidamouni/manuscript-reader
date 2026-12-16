import { z } from "zod";
import type { Paper } from "../shared/library";
import { studyLabel } from "../shared/passages";

/** The orders of a project's Papers tab (M64). */
export const paperOrders = {
  newest: "Newest first", oldest: "Oldest first", author: "First author", title: "Title A–Z", unread: "Not read yet first", noPdf: "No PDF first",
};
export const paperOrderSchema = z.enum(Object.keys(paperOrders) as (keyof typeof paperOrders)[]);
export type PaperOrder = z.infer<typeof paperOrderSchema>;

/** Lower case, without accents, so "Chö" is found as "cho". */
const fold = (text: string) => text.normalize("NFD").replace(/\p{Diacritic}/gu, "").toLowerCase();

/** The papers holding every word typed, in any order, in their title, authors, journal, year, DOI or tags. */
export function findPapers(papers: Paper[], query: string) {
  const words = fold(query).split(/\s+/).filter(Boolean);
  if (!words.length) return papers;
  return papers.filter((paper) => {
    const text = fold([paper.title, ...paper.authors, paper.journal, paper.year, paper.doi, ...paper.tags].filter((part) => part !== null).join(" "));
    return words.every((word) => text.includes(word));
  });
}

const readOrder = { queued: 0, reading: 1, done: 2 } as const;

/** A sorted copy. Ties go by study label, as in the evidence table. */
export function orderPapers(papers: Paper[], order: PaperOrder) {
  const rows = papers.map((paper) => ({ paper, study: studyLabel(paper) }));
  type Row = typeof rows[number];
  const byStudy = (left: Row, right: Row) =>
    left.study.localeCompare(right.study, "en") || left.paper.title.localeCompare(right.paper.title, "en") || left.paper.id.localeCompare(right.paper.id);
  // Papers without a year come last in either direction.
  const byYear = (direction: 1 | -1) => (left: Row, right: Row) =>
    Number(left.paper.year === null) - Number(right.paper.year === null) || direction * ((left.paper.year ?? 0) - (right.paper.year ?? 0));
  const byNewest = (left: Row, right: Row) => byYear(-1)(left, right) || byStudy(left, right);
  const compare: Record<PaperOrder, (left: Row, right: Row) => number> = {
    newest: byNewest,
    oldest: (left, right) => byYear(1)(left, right) || byStudy(left, right),
    author: byStudy,
    title: (left, right) => left.paper.title.localeCompare(right.paper.title, "en") || byStudy(left, right),
    unread: (left, right) => readOrder[left.paper.readStatus] - readOrder[right.paper.readStatus] || byNewest(left, right),
    noPdf: (left, right) => Number(!!left.paper.fileSha256) - Number(!!right.paper.fileSha256) || byNewest(left, right),
  };
  return rows.sort(compare[order]).map(({ paper }) => paper);
}

const orderKey = (projectId: string) => `reader-project-papers-order:${projectId}`;

/** The order chosen for this project in this browser. */
export function readPaperOrder(projectId: string): PaperOrder {
  try {
    return paperOrderSchema.catch("newest").parse(localStorage.getItem(orderKey(projectId)));
  } catch {
    return "newest";
  }
}

export function savePaperOrder(projectId: string, order: PaperOrder) {
  try {
    localStorage.setItem(orderKey(projectId), order);
  } catch {
    // Without storage, the list opens newest first.
  }
}
