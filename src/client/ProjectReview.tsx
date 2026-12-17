import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ListTree, FileText, SearchCheck, ListChecks, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState } from "react";
import { z } from "zod";
import { evidenceColumns } from "../shared/evidence";
import { paperSchema } from "../shared/library";
import type { ProjectDetails } from "../shared/projects";
import {
  reviewReads, reviewStrengths, reviewSteps, reviewViewSchema, sentenceParts,
  type ReviewCite, type ReviewSection, type ReviewSentence, type ReviewView,
} from "../shared/review";
import Dialog from "./Dialog";
import LibraryReader, { type RequestedPage } from "./LibraryReader";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import "./review.css";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;
const needsLook = ({ issues, concerns }: ReviewSentence) => issues.length > 0 || concerns.length > 0;
const writtenOn = (iso: string) => new Date(iso).toLocaleDateString(undefined, { day: "numeric", month: "short", year: "numeric" });

/** The paper open beside the review: which paper, and where. A new object moves the reader, also to the same place. */
interface OpenPaper { paperId: string; page: RequestedPage }

function placeOf(cite: ReviewCite): RequestedPage {
  const found = cite.quotes.filter(({ found }) => found);
  const pageNumber = found.find(({ pageNumber }) => pageNumber !== null)?.pageNumber ?? 1;
  return { pageNumber, passage: found.length ? { quotes: found.map(({ text }) => text), numbers: [] } : undefined };
}

function SentenceText({ sentence, studies, selected, select, open }: {
  sentence: ReviewSentence; studies: Record<string, string>; selected: boolean;
  select: () => void; open: (cite: ReviewCite) => void;
}) {
  const state = sentence.issues.length ? "issue" : sentence.concerns.length ? "concern" : undefined;
  return (
    <>
      <span className="review-sentence" data-state={state} data-selected={selected || undefined} onClick={select}>
        {sentenceParts(sentence).map((part, index) => "text" in part
          ? <span key={index}>{part.text}</span>
          : (
            <button type="button" key={index} className="review-cite" aria-label={`${studies[part.cite.paperId] ?? "Paper"}: open the cited passage`}
              onClick={(event) => { event.stopPropagation(); select(); open(part.cite); }}>
              {studies[part.cite.paperId] ?? "Paper"}
            </button>
          ))}
        {state && (
          <button type="button" className="review-flag" aria-label={state === "issue" ? "Problems with this sentence" : "Concerns about this sentence"}
            onClick={(event) => { event.stopPropagation(); select(); }}>
            <AlertTriangle size={13} aria-hidden="true" />
          </button>
        )}
      </span>{" "}
    </>
  );
}

function Sentences({ sentences, ...props }: { sentences: ReviewSentence[] } & Omit<Parameters<typeof SentenceText>[0], "sentence" | "selected" | "select"> & {
  selectedId: string | null; select: (sentence: ReviewSentence) => void;
}) {
  const { selectedId, select, ...rest } = props;
  return sentences.map((sentence) => (
    <SentenceText key={sentence.id} sentence={sentence} selected={sentence.id === selectedId} select={() => select(sentence)} {...rest} />
  ));
}

function SentenceCard({ sentence, studies, open, close }: {
  sentence: ReviewSentence; studies: Record<string, string>; open: (cite: ReviewCite) => void; close: () => void;
}) {
  return (
    <section className="review-card" aria-label="This sentence">
      <header>
        <h3>This sentence</h3>
        <button type="button" className="icon-action" aria-label="Close sentence" onClick={close}><X size={16} aria-hidden="true" /></button>
      </header>
      {sentence.issues.length > 0 && (
        <ul className="review-problems" aria-label="Reader's checks">
          {sentence.issues.map(({ code, message }) => <li key={code + message} data-kind="issue">{message}</li>)}
        </ul>
      )}
      {sentence.concerns.length > 0 && (
        <ul className="review-problems" aria-label="Second reading">
          {sentence.concerns.map((concern) => <li key={concern} data-kind="concern">Second reading: {concern}</li>)}
        </ul>
      )}
      {sentence.cites.length === 0 && <p className="help-text">This sentence cites no paper.</p>}
      {sentence.cites.map((cite, index) => (
        <div className="review-card-cite" key={`${cite.paperId}:${index}`}>
          <button type="button" className="text-action" onClick={() => open(cite)}>{studies[cite.paperId] ?? "Paper"}</button>
          {cite.quotes.length === 0 && <p className="help-text">No quote.</p>}
          {cite.quotes.map((quote) => (
            <figure key={quote.text}>
              <blockquote>“{quote.text}”</blockquote>
              <figcaption data-found={quote.found}>
                {!quote.found ? "Not found in the paper" : quote.pageNumber === null ? "From the abstract" : `Page ${quote.pageNumber}`}
              </figcaption>
            </figure>
          ))}
        </div>
      ))}
    </section>
  );
}

function PaperPane({ open, study, close }: { open: OpenPaper; study: string; close: () => void }) {
  const paper = useQuery({
    queryKey: ["paper", open.paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${open.paperId}`, paperSchema, { signal }),
    retry: false,
  });
  return (
    <section className="review-paper" aria-label="Cited paper">
      <header>
        <h3 title={paper.data?.title}>{study}</h3>
        <a className="text-action" href={`/paper/${open.paperId}`}>Open paper</a>
        <button type="button" className="icon-action" aria-label="Close paper" onClick={close}><X size={16} aria-hidden="true" /></button>
      </header>
      {paper.isPending && <p role="status" className="reader-message">Loading paper…</p>}
      {paper.isError && <p role="alert" className="reading-error">{paper.error.message}</p>}
      {paper.data && <LibraryReader key={paper.data.id} paper={paper.data} requestedPage={open.page} embedded />}
    </section>
  );
}

/** The papers behind a section, by how much of each was read. Empty groups are left out. */
function SectionSources({ section, studies }: { section: ReviewSection; studies: Record<string, string> }) {
  const groups = (Object.keys(reviewReads) as (keyof typeof reviewReads)[]).flatMap((read) => {
    const names = section.sources.filter((source) => source.read === read).map(({ paperId }) => studies[paperId] ?? "Paper");
    return names.length ? [`${reviewReads[read]}: ${names.join(", ")}`] : [];
  });
  return groups.length ? <p className="review-sources">{groups.join(" · ")}</p> : null;
}

function Section({ section, ...props }: { section: ReviewSection } & Omit<Parameters<typeof Sentences>[0], "sentences">) {
  return (
    <section className="review-section" aria-label={section.title}>
      <h3>
        {section.title}
        <span className="review-strength" data-strength={section.strength}>{reviewStrengths[section.strength]}</span>
      </h3>
      {section.strengthReason && <p className="review-strength-reason">{section.strengthReason}</p>}
      <SectionSources section={section} studies={props.studies} />
      {!section.secondReading && <p className="review-note" role="note">Second reading did not finish for this section. It shows the draft as Claude wrote it.</p>}
      {section.paragraphs.map((paragraph, index) => <p className="review-prose" key={index}><Sentences sentences={paragraph} {...props} /></p>)}
    </section>
  );
}

function Plan({ view, start, starting, error }: { view: ReviewView; start: () => void; starting: boolean; error: string | null }) {
  const { write } = view;
  return (
    <>
      <h3 className="review-subhead">How the review is written</h3>
      <ol className="review-steps">
        <li><ListTree size={16} aria-hidden="true" /><span><b>Plan.</b> Claude reads every value in the table with its quotes and sorts the papers into themes.</span></li>
        <li><FileText size={16} aria-hidden="true" /><span><b>Write.</b> One section per theme, from the table and the full text of that theme’s papers.</span></li>
        <li><SearchCheck size={16} aria-hidden="true" /><span><b>Second reading.</b> A separate Claude pass reads it as a sceptical peer reviewer: overstated claims, causal wording for observational data, papers left out that disagree.</span></li>
        <li><ListChecks size={16} aria-hidden="true" /><span><b>Reader’s checks.</b> Every quote and number is looked up in the cited paper. Anything that fails is shown, never hidden.</span></li>
      </ol>
      <div className="review-sending">
        <p>
          The table’s values for {plural(write.papers, "paper", "papers")} will be sent, with the text of the papers each theme relies on most.
          The review says for each section which papers were read in full.
        </p>
        {write.skipped.length > 0 && (
          <p>
            Left out because of their AI access:{" "}
            {write.skipped.map(({ paperId, study, reason }, index) => <span key={paperId} title={reason}>{index ? ", " : ""}{study}</span>)}.
          </p>
        )}
        {write.blocked && <p>{write.blocked}</p>}
      </div>
      {error && <p role="alert" className="reading-error">{error}</p>}
      <button type="button" className="primary-action" disabled={!!write.blocked || starting} onClick={start}>
        {starting ? "Starting…" : `Write review (up to ${formatCost(write.costMicros)})`}
      </button>
    </>
  );
}

function Question({ projectId, saved }: { projectId: string; saved: string }) {
  const queryClient = useQueryClient();
  const [text, setText] = useState(saved);
  const last = useRef(saved);
  const save = useMutation({
    mutationFn: (question: string) => libraryRequest(`/api/projects/${projectId}/review/question`, z.unknown(), libraryJson("PUT", { question })),
    onSuccess: (_, question) => {
      last.current = question;
      queryClient.setQueryData<ReviewView>(["review", projectId], (known) => known && { ...known, question });
    },
  });
  const { mutate } = save;
  useEffect(() => {
    if (text.trim() === last.current.trim()) return;
    const timer = setTimeout(() => mutate(text.trim()), 800);
    return () => clearTimeout(timer);
  }, [text, mutate]);
  return (
    <div className="review-question">
      <label htmlFor="review-question">Review question</label>
      <textarea id="review-question" rows={2} value={text} maxLength={2000}
        placeholder="Does this marker add to standard risk factors in predicting cardiovascular events?"
        onChange={(event) => setText(event.target.value)}
        onBlur={() => { if (text.trim() !== last.current.trim()) mutate(text.trim()); }} />
      <p className="help-text">Claude groups the papers by the parts of this question. Writing again uses the new wording.</p>
      {save.isError && <p role="alert" className="reading-error">{save.error.message}</p>}
    </div>
  );
}

export default function ProjectReview({ project }: { project: ProjectDetails }) {
  const queryClient = useQueryClient();
  const key = ["review", project.id];
  const url = `/api/projects/${project.id}/review`;
  const view = useQuery({
    queryKey: key,
    queryFn: ({ signal }) => libraryRequest(url, reviewViewSchema, { signal }),
    retry: false,
    refetchInterval: ({ state: { data } }) => data?.progress.running ? 1000 : false,
  });
  const refresh = () => queryClient.invalidateQueries({ queryKey: key });
  const start = useMutation({ mutationFn: () => libraryRequest(url, z.unknown(), libraryJson("POST", {})), onSettled: refresh });
  const stop = useMutation({ mutationFn: () => libraryRequest(`${url}/stop`, z.unknown(), libraryJson("POST", {})), onSettled: refresh });
  const [selected, setSelected] = useState<ReviewSentence | null>(null);
  const [open, setOpen] = useState<OpenPaper | null>(null);
  const [deleting, setDeleting] = useState(false);
  const remove = useMutation({
    mutationFn: () => libraryRequest(url, z.unknown(), { method: "DELETE" }),
    onSuccess: () => { setDeleting(false); setSelected(null); setOpen(null); },
    onSettled: refresh,
  });

  const data = view.data;
  const review = data?.review ?? null;
  const studies = data?.studies ?? {};
  const all = useMemo(() => review
    ? [...review.bottomLine, ...review.sections.flatMap(({ paragraphs }) => paragraphs.flat()), ...review.gaps] : [], [review]);
  // A new review has new sentences: a selected one that is gone is let go.
  const shown = selected && all.find(({ id }) => id === selected.id) ? selected : null;
  const openCite = (cite: ReviewCite) => setOpen({ paperId: cite.paperId, page: placeOf(cite) });
  const sentenceProps = { studies, selectedId: shown?.id ?? null, select: setSelected, open: openCite };
  const running = !!data?.progress.running;
  const progress = data?.progress;
  const startError = start.error?.message ?? null;

  return (
    <div className="project-review" data-aside={open ? "paper" : shown ? "card" : undefined}>
      <div className="review-main" role="region" aria-label="Review">
        {view.isPending && <p role="status">Loading…</p>}
        {view.isError && <p role="alert" className="reading-error">{view.error.message}</p>}
        {data && (
          <>
            <Question projectId={project.id} saved={data.question} />
            {running && progress && (
              <div className="review-progress" role="status">
                <p>
                  <b>{progress.step ? reviewSteps[progress.step] : "Starting"}</b>
                  {progress.current && <> · {progress.current}</>}
                  {progress.total > 0 && <> · {progress.done} of {progress.total} steps</>}
                </p>
                <progress max={progress.total || 1} value={progress.done} />
                <button type="button" className="secondary-action" disabled={stop.isPending} onClick={() => stop.mutate()}>
                  {stop.isPending ? "Stopping…" : "Stop"}
                </button>
              </div>
            )}
            {!running && progress?.error && <p role="alert" className="reading-error">{progress.error}{review ? " The previous review is kept." : ""}</p>}
            {!review && !running && <Plan view={data} start={() => start.mutate()} starting={start.isPending} error={startError} />}
            {review && (
              <article className="review-article" aria-label="Literature review">
                <div className="review-meta">
                  <p className="help-text">
                    Written {writtenOn(review.createdAt)} from {plural(review.papers, "paper", "papers")}
                    {(() => { const count = all.filter(needsLook).length; return count ? <> · <span className="review-look">{plural(count, "sentence needs", "sentences need")} a look</span></> : null; })()}
                  </p>
                  {!running && (
                    <div className="review-actions">
                      <button type="button" className="secondary-action" disabled={!!data.write.blocked || start.isPending} onClick={() => start.mutate()}>
                        {`Write again (up to ${formatCost(data.write.costMicros)})`}
                      </button>
                      <button type="button" className="text-action" onClick={() => setDeleting(true)}>Delete review</button>
                    </div>
                  )}
                </div>
                {!running && data.write.blocked && <p className="help-text">{data.write.blocked}</p>}
                {startError && <p role="alert" className="reading-error">{startError}</p>}
                {review.stale && <p className="review-stale" role="status">The table has changed since this review. Write it again.</p>}
                {review.question.trim() !== data.question.trim() && (
                  <p className="review-stale" role="status">
                    This review answers an earlier question{review.question.trim() ? <>: “{review.question.trim()}”</> : ""}. Write it again to answer the new one.
                  </p>
                )}
                {review.bottomLine.length > 0 && (
                  <section className="review-section" aria-label="Bottom line">
                    <h3>Bottom line</h3>
                    <p className="review-prose"><Sentences sentences={review.bottomLine} {...sentenceProps} /></p>
                  </section>
                )}
                {review.sections.map((section) => <Section key={section.id} section={section} {...sentenceProps} />)}
                {review.gaps.length > 0 && (
                  <section className="review-section" aria-label="Where the evidence is thin">
                    <h3>Where the evidence is thin</h3>
                    <p className="review-prose"><Sentences sentences={review.gaps} {...sentenceProps} /></p>
                  </section>
                )}
              </article>
            )}
            {data.reportingGaps.length > 0 && (
              <section className="review-section review-reporting" aria-label="Not reported by">
                <h3>Not reported by</h3>
                <p className="help-text">Counted by Reader from the table’s “Not reported” values.</p>
                <ul>
                  {data.reportingGaps.map(({ key: column, papers }) => (
                    <li key={column}><b>{evidenceColumns[column]}:</b> {papers.map(({ study }) => study).join(", ")}</li>
                  ))}
                </ul>
              </section>
            )}
          </>
        )}
      </div>
      {(open || shown) && (
        <aside className="review-aside" aria-label="Beside the review">
          {shown && <SentenceCard sentence={shown} studies={studies} open={openCite} close={() => setSelected(null)} />}
          {open && <PaperPane open={open} study={studies[open.paperId] ?? "Paper"} close={() => setOpen(null)} />}
        </aside>
      )}
      {deleting && (
        <Dialog title="Delete review" close={() => setDeleting(false)} busy={remove.isPending}>
          <div className="dialog-form">
            <p>Delete this review? The table and the review question stay. Writing it again costs up to {formatCost(data?.write.costMicros ?? null)}.</p>
            {remove.isError && <p role="alert" className="reading-error">{remove.error.message}</p>}
            <div className="dialog-actions">
              <button type="button" className="secondary-action" disabled={remove.isPending} onClick={() => setDeleting(false)}>Cancel</button>
              <button type="button" className="primary-action" disabled={remove.isPending} onClick={() => remove.mutate()}>
                {remove.isPending ? "Deleting…" : "Delete"}
              </button>
            </div>
          </div>
        </Dialog>
      )}
    </div>
  );
}
