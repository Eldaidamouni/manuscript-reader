import { z } from "zod";
import { referenceMetadataSchema } from "./references";

/**
 * Find these papers (M68): the owner pastes a list of papers (a reference list, titles, DOIs, PMIDs or links) and
 * Reader finds exactly those papers. This file splits the list and reads the identifiers written in it; the server
 * and the screen use the same rules.
 */
export const maxListEntries = 100;

const heading = /^(?:references?|bibliography|works cited|reference list|literature cited)\s*:?$/i;
// A list number: "1.", "1)", "[1]" or "(1)". Three digits at most, so a year such as "2020." is never one.
const marker = /^\s*(?:\[(\d{1,3})\]|\((\d{1,3})\)|(\d{1,3})[.)])\s+/;
const clean = (text: string) => text.replace(/\s+/g, " ").trim();

/** The entries of a pasted list, one per paper: numbered entries, else paragraphs, else lines. */
export function splitPaperList(text: string): string[] {
  const lines = text.replace(/\r\n?/g, "\n").split("\n");
  const numbers = lines.map((line) => {
    const found = marker.exec(line);
    return found ? Number(found[1] ?? found[2] ?? found[3]) : null;
  });
  let entries: string[];
  if (numbers.filter((number) => number !== null).length >= 2) {
    // A line opens an entry when its number follows the last one, so a wrapped line that starts with "12." stays put.
    entries = [];
    let last = 0;
    lines.forEach((line, index) => {
      const number = numbers[index];
      if (number !== null && number > last) {
        last = number;
        entries.push(line.replace(marker, ""));
      } else if (entries.length) entries[entries.length - 1] += " " + line;
      else entries.push(line);
    });
  } else if (/\n[ \t]*\n/.test(lines.join("\n").trim())) {
    entries = lines.join("\n").split(/\n[ \t]*\n/);
  } else {
    entries = lines;
  }
  return entries.map(clean).filter((entry) => entry && !heading.test(entry));
}

const doiPattern = /10\.\d{4,9}\/\S+/i;

/** A DOI without the punctuation that ends the sentence or closes a bracket around it. */
function trimDoi(doi: string) {
  let value = doi;
  const count = (character: string) => value.split(character).length - 1;
  for (;;) {
    const last = value.at(-1);
    if (last && ".,;:'\"".includes(last)) value = value.slice(0, -1);
    else if (last === ")" && count("(") < count(")")) value = value.slice(0, -1);
    else if (last === "]" && count("[") < count("]")) value = value.slice(0, -1);
    else return value;
  }
}

/** The DOI, PMID and PMC id written in an entry, if any. */
export function listIdentifiers(entry: string) {
  const doi = doiPattern.exec(entry)?.[0];
  const pmid = /\bPMID:?\s*(\d{1,12})\b/i.exec(entry)?.[1] ?? /pubmed\.ncbi\.nlm\.nih\.gov\/(\d{1,12})\b/i.exec(entry)?.[1]
    ?? /^\s*(\d{5,9})\s*$/.exec(entry)?.[1];
  const pmcid = /\bPMC(\d{4,9})\b/i.exec(entry)?.[1];
  return {
    doi: doi ? trimDoi(doi).toLowerCase() : null,
    pmid: pmid ? pmid.replace(/^0+/, "") : null,
    pmcid: pmcid ? `PMC${pmcid}` : null,
  };
}

export const findListSchema = z.object({ text: z.string().trim().min(1).max(200_000) }).strict();

/** A paper found for an entry, with where it already is. */
export const listCandidateSchema = referenceMetadataSchema.extend({
  /** "pmid:…", else "doi:…": what the owner picks. */
  key: z.string(),
  /** The library paper it already is, if any. */
  paperId: z.ulid().nullable(),
  inProject: z.boolean(),
});
export const listRowSchema = z.object({
  n: z.number().int().positive(),
  entry: z.string(),
  status: z.enum(["found", "title", "several", "not_found", "failed"]),
  how: z.enum(["pmid", "doi", "pmcid", "title"]).nullable(),
  candidates: z.array(listCandidateSchema),
  /** Papers that also fit beyond the ones offered. */
  more: z.number().int().nonnegative(),
  /** What Claude read in the entry, for an entry without a DOI or PMID (M72). */
  read: z.object({ title: z.string().nullable(), firstAuthor: z.string().nullable(), year: z.number().int().nullable(), journal: z.string().nullable() }).nullable(),
});
export const paperListStateSchema = z.object({
  running: z.boolean(),
  step: z.string().nullable(),
  error: z.string().nullable(),
  /** The rows of the last list looked up for the project, kept while Reader runs. */
  rows: z.array(listRowSchema).nullable(),
});
export const paperListEstimateSchema = z.object({
  entries: z.number().int().nonnegative(),
  /** Entries without a DOI, PMID or PMC id, which Claude reads. */
  reading: z.number().int().nonnegative(),
  costMicros: z.number().int().nonnegative().nullable(),
});
export const addFromListSchema = z.object({
  picks: z.array(z.object({ n: z.number().int().positive(), key: z.string().max(600) }).strict()).min(1).max(maxListEntries),
  cloud: z.boolean(),
}).strict();
export type ListRow = z.infer<typeof listRowSchema>;
export type ListCandidate = z.infer<typeof listCandidateSchema>;
export type PaperListState = z.infer<typeof paperListStateSchema>;

/** An entry Claude must read: one without a DOI, PMID or PMC id. */
export const needsReading = (entry: string) => {
  const { doi, pmid, pmcid } = listIdentifiers(entry);
  return !doi && !pmid && !pmcid;
};
