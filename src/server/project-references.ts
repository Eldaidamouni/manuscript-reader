import { createHash } from "node:crypto";
import { and, eq, isNull } from "drizzle-orm";
import type { Hono } from "hono";
import { z } from "zod";
import {
  citationCounts, citationNumbers, citationOrder, type ProjectReferences, type ReferenceRun,
} from "../shared/citations";
import type { Paper } from "../shared/library";
import { authorParts } from "../shared/passages";
import type { ProjectDetails } from "../shared/projects";
import {
  referenceDetailFields, type ReferenceCompletion, type ReferenceMetadata,
} from "../shared/references";
import type { CrossrefProvider } from "./adapters/crossref";
import { createProjectPandoc, type ProjectPandoc } from "./adapters/pandoc/draft";
import type { PubMedProvider } from "./adapters/pubmed";
import type { ReaderDatabase } from "./database";
import { normalizeDoi, normalizePmid } from "./identifiers";
import { readManuscript } from "./manuscript-store";
import { deletedProjectCitekeys, loadProject } from "./project-store";
import { renderProjectMarkdown } from "./project-export";
import { renderReferences } from "./reference-export";
import { missingDetails, sameTitle } from "./reference-store";
import { papers } from "./schema";

const identifier = z.ulid();
const cacheSize = 32;

/** A list Reader writes itself when Pandoc is not available: "Gamma G. Gamma trial. Circulation. 2021;143(12):1180-9." */
export function plainReference(paper: Paper): ReferenceRun[] {
  const names = paper.authors.map((author) => {
    const parts = authorParts(author);
    if (parts.literal) return parts.literal;
    const initials = (parts.given ?? "").split(/[\s.-]+/u).map((name) => name.charAt(0).toUpperCase()).join("");
    return [parts.family, initials].filter(Boolean).join(" ");
  });
  const authors = names.length > 6 ? `${names.slice(0, 3).join(", ")}, et al` : names.join(", ");
  const sentence = (text: string) => text.replace(/\s+/gu, " ").trim().replace(/[.\s]+$/u, "") + ".";
  const runs: ReferenceRun[] = [{ text: [authors && sentence(authors), sentence(paper.title)].filter(Boolean).join(" "), italic: false }];
  const journal = (paper.journalAbbrev || paper.journal)?.trim();
  if (journal) runs.push({ text: " ", italic: false }, { text: journal.replace(/\.$/u, ""), italic: true }, { text: ".", italic: false });
  const volume = paper.volume ? `${paper.volume}${paper.issue ? `(${paper.issue})` : ""}` : "";
  const location = volume && paper.pages ? `${volume}:${paper.pages}` : volume || paper.pages || "";
  const date = [paper.year?.toString(), location].filter(Boolean).join(";");
  const tail = [date ? `${date}.` : "", paper.doi ? `doi:${paper.doi}` : ""].filter(Boolean).join(" ");
  if (tail) runs.push({ text: " " + tail, italic: false });
  return runs.reduce<ReferenceRun[]>((joined, run) => {
    const last = joined.at(-1);
    if (last && last.italic === run.italic) last.text += run.text;
    else joined.push({ ...run });
    return joined;
  }, []);
}

/**
 * The project's References list, read from the same text Word export uses.
 * Only the cited keys and their papers' metadata (without abstracts) go to Pandoc; nothing is logged.
 * `deleted` maps the keys of the project's papers in Recently deleted to their ids, so the page can say where they are.
 */
export async function projectReferences(
  project: Pick<ProjectDetails, "name" | "papers" | "cslStyle">, manuscript: string, pandoc: ProjectPandoc, cache: Map<string, Map<string, ReferenceRun[]>>,
  deleted: ReadonlyMap<string, string> = new Map(), signal?: AbortSignal,
): Promise<ProjectReferences> {
  const markdown = renderProjectMarkdown(project.name, manuscript);
  const byKey = new Map(project.papers.flatMap((paper) => paper.citekey ? [[paper.citekey, paper] as const] : []));
  const order = citationOrder(markdown, byKey.keys());
  const numbers = citationNumbers(order);
  const counts = citationCounts(markdown);
  const unknown = [...counts.keys()].filter((key) => !numbers.has(key));

  const records = order.map((key) => ({ ...byKey.get(key) as Paper, abstract: null }));
  let formatted: Map<string, ReferenceRun[]> | undefined;
  if (records.length) {
    const bibtex = renderReferences(records, "bibtex");
    const cacheKey = createHash("sha256").update([project.cslStyle, order.join(" "), bibtex].join("\0")).digest("hex");
    formatted = cache.get(cacheKey);
    if (!formatted) {
      try {
        formatted = await pandoc.formatReferences(order, bibtex, project.cslStyle, signal);
        if (order.every((key) => formatted?.get(key)?.length)) {
          cache.delete(cacheKey);
          cache.set(cacheKey, formatted);
          while (cache.size > cacheSize) cache.delete(cache.keys().next().value as string);
        } else {
          formatted = undefined;
        }
      } catch {
        // Pandoc is missing or failed: Reader lists the same references in the same order, in plain form.
        formatted = undefined;
      }
    }
  }

  return {
    style: project.cslStyle,
    formatter: formatted || !records.length ? "pandoc" : "plain",
    entries: [
      ...order.map((key) => {
        const paper = byKey.get(key) as Paper;
        return {
          number: numbers.get(key) ?? null,
          citekey: key,
          paperId: paper.id,
          deleted: false,
          citedCount: counts.get(key) ?? 1,
          runs: formatted?.get(key) ?? plainReference(paper),
        };
      }),
      ...unknown.map((key) => ({
        number: null, citekey: key, paperId: deleted.get(key) ?? null, deleted: deleted.has(key), citedCount: counts.get(key) ?? 1, runs: [],
      })),
    ],
  };
}

type Problem = ReferenceCompletion["results"][number]["problem"];

/**
 * Looks a paper up by its PMID in PubMed, or by its DOI in Crossref when PubMed is not set up, has no record,
 * or fails. Only the identifier is sent. A record whose identifier or title differs is not used,
 * since a DOI read from a PDF can belong to an editorial or a correction.
 */
async function lookUp(
  paper: Paper, pubMed: PubMedProvider | null, crossref: CrossrefProvider | null, signal?: AbortSignal,
): Promise<{ found: ReferenceMetadata | null; problem: Problem }> {
  if (!paper.pmid && !paper.doi) return { found: null, problem: "no_identifier" };
  const sources: (() => Promise<ReferenceMetadata | null>)[] = [];
  const { pmid, doi } = paper;
  if (pmid && pubMed) {
    sources.push(async () => {
      const record = await pubMed.byPmid(normalizePmid(pmid), signal);
      return record && normalizePmid(record.pmid) === normalizePmid(pmid) ? record : null;
    });
  }
  if (doi && crossref) {
    sources.push(async () => {
      const record = await crossref.byDoi(normalizeDoi(doi), signal);
      return record?.doi && normalizeDoi(record.doi) === normalizeDoi(doi) ? record : null;
    });
  }
  if (!sources.length) return { found: null, problem: "unavailable" };
  let problem: Problem = "not_found";
  for (const source of sources) {
    signal?.throwIfAborted();
    try {
      const found = await source();
      if (!found) continue;
      if (sameTitle(paper.title, found.title)) return { found, problem: null };
      problem = "different";
    } catch {
      if (signal?.aborted) throw signal.reason;
      if (problem === "not_found") problem = "failed";
    }
  }
  return { found: null, problem };
}

/**
 * "Complete reference details": fills empty volume, issue, pages and journal abbreviation of the project's papers.
 * All lookups come first; then one transaction re-reads each paper and fills only what is still empty.
 * Title, authors, journal, year, identifiers and the citation key are never written. Nothing is logged.
 */
export async function completeReferenceDetails(
  db: ReaderDatabase, project: ProjectDetails, pubMed: PubMedProvider | null, crossref: CrossrefProvider | null,
  signal?: AbortSignal,
): Promise<ReferenceCompletion> {
  const wanted = project.papers.filter((paper) => referenceDetailFields.some((field) => paper[field] === null));
  const lookups: { paper: Paper; found: ReferenceMetadata | null; problem: Problem }[] = [];
  for (const paper of wanted) lookups.push({ paper, ...await lookUp(paper, pubMed, crossref, signal) });
  signal?.throwIfAborted();

  const results = db.transaction((tx) => lookups.map(({ paper, found, problem }) => {
    const current = found && tx.select({
      volume: papers.volume, issue: papers.issue, pages: papers.pages, journalAbbrev: papers.journalAbbrev,
    }).from(papers).where(and(eq(papers.id, paper.id), isNull(papers.deletedAt))).get();
    if (!found || !current) return { paperId: paper.id, filled: [], problem };
    const values = missingDetails(current, found);
    const filled = referenceDetailFields.filter((field) => values[field] !== undefined);
    if (filled.length) tx.update(papers).set({ ...values, updatedAt: new Date() }).where(eq(papers.id, paper.id)).run();
    return { paperId: paper.id, filled, problem: null };
  }), { behavior: "immediate" });
  return { results };
}

function provider<T>(get: (() => T | null) | undefined): T | null {
  try {
    return get?.() ?? null;
  } catch {
    // A contact setting that is not valid leaves that service unavailable, as if it were not set up.
    return null;
  }
}

export function registerProjectReferenceRoutes(
  app: Hono, db: ReaderDatabase,
  { getPandoc = createProjectPandoc, getPubMed, getCrossref }: {
    getPandoc?: () => ProjectPandoc;
    getPubMed?: () => PubMedProvider | null;
    getCrossref?: () => CrossrefProvider | null;
  } = {},
) {
  const cache = new Map<string, Map<string, ReferenceRun[]>>();
  app.get("/api/projects/:id/references", async (context) => {
    const id = identifier.safeParse(context.req.param("id"));
    if (!id.success) return context.notFound();
    const project = loadProject(db, id.data);
    if (!project) return context.notFound();
    // The same text Word export reads: the project's one manuscript.
    const manuscript = readManuscript(db, project.id)?.markdown ?? "";
    return context.json(await projectReferences(project, manuscript, getPandoc(), cache, deletedProjectCitekeys(db, project.id), context.req.raw.signal));
  });

  app.post("/api/projects/:id/references/complete", async (context) => {
    const id = identifier.safeParse(context.req.param("id"));
    if (!id.success) return context.notFound();
    const project = loadProject(db, id.data);
    if (!project) return context.notFound();
    return context.json(await completeReferenceDetails(
      db, project, provider(getPubMed), provider(getCrossref), context.req.raw.signal,
    ));
  });
}
