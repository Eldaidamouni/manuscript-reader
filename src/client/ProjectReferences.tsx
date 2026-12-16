import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { projectReferencesSchema, type ProjectReference, type ReferenceRun } from "../shared/citations";
import type { ProjectDetails } from "../shared/projects";
import {
  referenceCompletionSchema, referenceDetailFields, type ReferenceCompletion, type ReferenceDetailField,
} from "../shared/references";
import { libraryRequest } from "./libraryRequest";

const detailNames: Record<ReferenceDetailField, string> = {
  volume: "volume", issue: "issue", pages: "pages", journalAbbrev: "journal abbreviation",
};

const problemText: Record<NonNullable<ReferenceCompletion["results"][number]["problem"]>, string> = {
  no_identifier: "no PMID or DOI to look up",
  unavailable: "PubMed is not set up; add your email for PubMed in Settings",
  not_found: "not found in PubMed or Crossref",
  different: "the record found has a different title, so nothing was filled",
  failed: "the lookup failed; try again later",
};

function listed(names: string[]) {
  return names.length < 2 ? names.join("") : `${names.slice(0, -1).join(", ")} and ${names.at(-1)}`;
}

/**
 * What "Complete reference details" filled, paper by paper, and why it could not fill the rest.
 * Cited papers come first, in the order of their reference numbers.
 */
export function CompletionReport({ project, result, entries }: {
  project: ProjectDetails; result: ReferenceCompletion; entries: ProjectReference[];
}) {
  const titles = new Map(project.papers.map(({ id, title }) => [id, title]));
  const numbers = new Map(entries.flatMap(({ paperId, number }) => paperId && number ? [[paperId, number] as const] : []));
  const rank = (paperId: string) => numbers.get(paperId) ?? Number.MAX_SAFE_INTEGER;
  const ordered = [...result.results].sort((left, right) => rank(left.paperId) - rank(right.paperId));
  const filled = ordered.filter(({ filled: fields }) => fields.length);
  const problems = ordered.filter(({ problem }) => problem);
  const total = filled.reduce((sum, { filled: fields }) => sum + fields.length, 0);
  return (
    <div className="reference-completion" role="status">
      <p>
        {total
          ? `Filled ${total} ${total === 1 ? "detail" : "details"} in ${filled.length} ${filled.length === 1 ? "paper" : "papers"}.`
          // "Nothing new to fill" would read as "complete", so it is only said when every paper was looked up.
          : problems.length ? "Nothing was filled." : "Nothing new to fill."}
      </p>
      {filled.length > 0 && (
        <ul aria-label="Details filled">
          {filled.map(({ paperId, filled: fields }) => (
            <li key={paperId}>{titles.get(paperId) ?? "A paper"}: {listed(fields.map((field) => detailNames[field]))}</li>
          ))}
        </ul>
      )}
      {problems.length > 0 && (
        <ul aria-label="Details not filled">
          {problems.map(({ paperId, problem }) => (
            <li key={paperId}>{titles.get(paperId) ?? "A paper"}: {problem && problemText[problem]}</li>
          ))}
        </ul>
      )}
    </div>
  );
}

function Runs({ runs }: { runs: ReferenceRun[] }) {
  return runs.map((run, index) => run.italic ? <i key={index}>{run.text}</i> : <span key={index}>{run.text}</span>);
}

/**
 * The project's References list, read-only. Reader computes it from the saved text, so it renumbers itself
 * when a citation is added, moved or removed. It shows nothing until the text cites a paper.
 */
export function useProjectReferences(project: ProjectDetails, version: number) {
  // The saved text's version, the style and the papers' keys decide the list, so any change to them asks again.
  const source = [
    project.cslStyle,
    String(version),
    project.papers.map(({ id, citekey }) => `${id}:${citekey ?? ""}`).join(","),
  ];
  return useQuery({
    queryKey: ["project", project.id, "references", ...source],
    queryFn: ({ signal }) => libraryRequest(`/api/projects/${project.id}/references`, projectReferencesSchema, { signal }),
    placeholderData: (previous) => previous,
    retry: false,
  });
}

export default function ProjectReferences({ project, version }: { project: ProjectDetails; version: number }) {
  const references = useProjectReferences(project, version);
  const queryClient = useQueryClient();
  const complete = useMutation({
    mutationFn: () => libraryRequest(`/api/projects/${project.id}/references/complete`, referenceCompletionSchema, { method: "POST" }),
    // The list and the papers change, so read both again.
    onSuccess: () => queryClient.invalidateQueries({ queryKey: ["project", project.id] }),
  });
  const entries = references.data?.entries ?? [];
  if (!entries.length) return null;
  const incomplete = project.papers.some((paper) =>
    (paper.pmid || paper.doi) && referenceDetailFields.some((field) => paper[field] === null));
  const numbered = entries.filter(({ number }) => number !== null);
  const unknown = entries.filter(({ number }) => number === null);

  return (
    <section className="project-references" aria-label="Cited references">
      <div className="project-references-heading">
        <h2>References</h2>
        {(incomplete || complete.data) && (
          <button
            type="button" className="secondary-action" disabled={complete.isPending}
            title="Looks up each paper's PMID or DOI in PubMed or Crossref and fills only empty volume, issue, pages and journal abbreviation."
            onClick={() => complete.mutate()}
          >
            {complete.isPending ? "Completing…" : "Complete reference details"}
          </button>
        )}
      </div>
      {complete.isPending && <p className="project-meta" role="status">Looking up the project's papers in PubMed and Crossref…</p>}
      {complete.error && <p className="reading-error" role="alert">{complete.error.message}</p>}
      {complete.data && <CompletionReport project={project} result={complete.data} entries={entries} />}
      {numbered.length > 0 && (
        <ol aria-label="Numbered references">
          {numbered.map((entry) => (
            <li key={entry.citekey}>
              <span className="reference-number">{entry.number}.</span>{" "}
              <span className="reference-text"><Runs runs={entry.runs} /></span>
            </li>
          ))}
        </ol>
      )}
      {unknown.length > 0 && (
        <ul aria-label="Citations without a reference">
          {unknown.map((entry) => (
            <li key={entry.citekey}>
              <span className="reference-number missing" aria-hidden="true">?</span>{" "}
              <span className="reference-text">
                <code>@{entry.citekey}</code>{entry.deleted
                  ? " is in Recently deleted, so it has no number. Restore it in Settings, under Recently deleted, to number it again."
                  : " is not a paper in this project, so it has no number."}
              </span>
            </li>
          ))}
        </ul>
      )}
      <p className="project-meta">
        Numbered by first citation in your saved text.
        {references.data?.formatter === "plain" && " Pandoc is not available, so this is a plain list; Word export needs Pandoc for the journal style."}
      </p>
    </section>
  );
}
