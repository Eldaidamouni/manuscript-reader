import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { AlertTriangle, ChevronLeft, ChevronRight, ListTree, FileText, SearchCheck, ListChecks, X } from "lucide-react";
import { useEffect, useMemo, useRef, useState, type KeyboardEvent, type PointerEvent } from "react";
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
import { readUnsaved, writeUnsaved } from "./unsaved";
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

/** How Claude read each paper for a theme, by paper id. Sentences outside the themes have none. */
type Reads = Map<string, keyof typeof reviewReads>;
const readNotes: Record<keyof typeof reviewReads, string> = {
  whole: "Claude read this paper in full for this theme.",
  cut: "Claude read a shortened text of this paper (its beginning and end) for this theme.",
  values: "Claude saw only this paper’s table values for this theme, not its text.",
};

function SentenceText({ sentence, studies, checking, selected, select, open, note }: {
  sentence: ReviewSentence; studies: Record<string, string>; checking: boolean; selected: boolean;
  select: () => void; open: (cite: ReviewCite) => void; note: React.ReactNode;
}) {
  // In Read mode the review is plain text: no underline, no mark, and a sentence is not something to click.
  const state = !checking ? undefined : sentence.issues.length ? "issue" : sentence.concerns.length ? "concern" : undefined;
  return (
    <>
      <span className="review-sentence" data-sentence={sentence.id} data-state={state} data-selected={selected || undefined}
        data-checking={checking || undefined} onClick={checking ? select : undefined}>
        {sentenceParts(sentence).map((part, index) => "text" in part
          ? <span key={index}>{part.text}</span>
          : (
            <button type="button" key={index} className="review-cite" aria-label={`${studies[part.cite.paperId] ?? "Paper"}: open the cited passage`}
              onClick={(event) => { event.stopPropagation(); if (checking) select(); open(part.cite); }}>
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
      {selected && note}
    </>
  );
}

function Sentences({ sentences, ...props }: { sentences: ReviewSentence[] } & Omit<Parameters<typeof SentenceText>[0], "sentence" | "selected" | "select" | "note"> & {
  selectedId: string | null; select: (sentence: ReviewSentence) => void; noteFor: (sentence: ReviewSentence) => React.ReactNode;
}) {
  const { selectedId, select, noteFor, ...rest } = props;
  return sentences.map((sentence) => (
    <SentenceText key={sentence.id} sentence={sentence} selected={sentence.id === selectedId} select={() => select(sentence)}
      note={sentence.id === selectedId ? noteFor(sentence) : null} {...rest} />
  ));
}

/** The note under the sentence being checked. Inside a paragraph, so it is made of spans shown as blocks. */
function SentenceNote({ sentence, studies, reads, open, close }: {
  sentence: ReviewSentence; studies: Record<string, string>; reads: Reads | undefined; open: (cite: ReviewCite) => void; close: () => void;
}) {
  return (
    <span className="review-note-inline" role="note" aria-label="About this sentence" data-state={sentence.issues.length ? "issue" : sentence.concerns.length ? "concern" : undefined}>
      <button type="button" className="icon-action review-note-close" aria-label="Close note" onClick={close}><X size={14} aria-hidden="true" /></button>
      {sentence.issues.map(({ code, message }) => <span className="review-note-line" data-kind="issue" key={code + message}>{message}</span>)}
      {sentence.concerns.map((concern) => <span className="review-note-line" data-kind="concern" key={concern}>Second reading: {concern}</span>)}
      {sentence.cites.length === 0 && <span className="review-note-line">This sentence cites no paper.</span>}
      {sentence.cites.map((cite, index) => {
        const read = reads?.get(cite.paperId);
        return (
          <span className="review-note-cite" key={`${cite.paperId}:${index}`}>
            <button type="button" className="text-action" onClick={() => open(cite)}>{studies[cite.paperId] ?? "Paper"}</button>
            {cite.quotes.length === 0 && <span className="review-note-line">No quote.</span>}
            {cite.quotes.map((quote) => (
              <span className="review-note-quote" key={quote.text}>
                “{quote.text}”{" "}
                <span className="review-note-page" data-found={quote.found}>
                  {!quote.found ? "Not found in the paper" : quote.pageNumber === null ? "From the abstract" : `Page ${quote.pageNumber}`}
                </span>
              </span>
            ))}
            {read && <span className="review-note-read" data-read={read}>{readNotes[read]}</span>}
          </span>
        );
      })}
    </span>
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

function Section({ section, ...props }: { section: ReviewSection } & Omit<Parameters<typeof Sentences>[0], "sentences">) {
  return (
    <section className="review-section" aria-label={section.title}>
      <h3>
        {section.title}
        {/* The label's reason is a note for whoever checks the review, not part of it: it shows on hover. */}
        <span className="review-strength" data-strength={section.strength} title={section.strengthReason || undefined}>{reviewStrengths[section.strength]}</span>
      </h3>
      {!section.secondReading && <p className="review-note" role="note">Second reading did not finish for this section. It shows the draft as Claude wrote it.</p>}
      {section.paragraphs.map((paragraph, index) => <p className="review-prose" key={index}><Sentences sentences={paragraph} {...props} /></p>)}
    </section>
  );
}

/** The line between the review and the paper. Drag it, or use the arrow keys; the paper keeps between a quarter and three quarters. */
function Divider({ width, setWidth, container }: { width: number; setWidth: (width: number) => void; container: React.RefObject<HTMLDivElement | null> }) {
  const clamp = (value: number) => Math.round(Math.min(75, Math.max(25, value)));
  const move = (event: PointerEvent<HTMLDivElement>) => {
    const box = container.current?.getBoundingClientRect();
    if (!box || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
    setWidth(clamp(((box.right - event.clientX) / box.width) * 100));
  };
  const keys = (event: KeyboardEvent<HTMLDivElement>) => {
    const step = event.key === "ArrowLeft" ? 5 : event.key === "ArrowRight" ? -5 : 0;
    if (!step) return;
    event.preventDefault();
    setWidth(clamp(width + step));
  };
  return (
    <div className="review-divider" role="separator" aria-orientation="vertical" aria-label="Resize the paper" tabIndex={0}
      aria-valuemin={25} aria-valuemax={75} aria-valuenow={width}
      onPointerDown={(event) => event.currentTarget.setPointerCapture(event.pointerId)} onPointerMove={move} onKeyDown={keys}>
      <span aria-hidden="true" />
    </div>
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
  // Read or Check, per project; the paper's share of the width, for every project.
  const modeKey = `review-mode:${project.id}`;
  const [mode, setMode] = useState<"read" | "check">(() => readUnsaved<string>(modeKey) === "check" ? "check" : "read");
  useEffect(() => writeUnsaved(modeKey, mode), [modeKey, mode]);
  const [paperWidth, setPaperWidth] = useState(() => {
    const saved = Number(readUnsaved<string>("review-paper-width"));
    return saved >= 25 && saved <= 75 ? saved : 50;
  });
  useEffect(() => writeUnsaved("review-paper-width", String(paperWidth)), [paperWidth]);
  const layout = useRef<HTMLDivElement>(null);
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
  const checking = mode === "check";
  // A new review has new sentences: a selected one that is gone is let go. Read mode has no selected sentence.
  const shown = checking && selected && all.find(({ id }) => id === selected.id) ? selected : null;
  const flagged = useMemo(() => all.filter(needsLook), [all]);
  const place = shown ? flagged.findIndex(({ id }) => id === shown.id) : -1;
  // How Claude read each paper, by theme, for the notes.
  const reads = useMemo(() => new Map(review?.sections.flatMap((section) => {
    const byPaper: Reads = new Map(section.sources.map(({ paperId, read }) => [paperId, read]));
    return section.paragraphs.flat().map((sentence) => [sentence.id, byPaper] as const);
  }) ?? []), [review]);
  const openCite = (cite: ReviewCite) => setOpen({ paperId: cite.paperId, page: placeOf(cite) });
  /** A sentence to check: its note opens under it and the paper beside it at its first citation's quote. */
  const check = (sentence: ReviewSentence) => {
    setSelected(sentence);
    if (sentence.cites[0]) openCite(sentence.cites[0]);
  };
  const step = (by: number) => {
    if (!flagged.length) return;
    const next = place < 0 ? (by > 0 ? 0 : flagged.length - 1) : (place + by + flagged.length) % flagged.length;
    check(flagged[next]);
  };
  useEffect(() => {
    if (!shown) return;
    document.querySelector(`[data-sentence="${shown.id}"]`)?.scrollIntoView({ block: "center", behavior: "smooth" });
  }, [shown]);
  const noteFor = (sentence: ReviewSentence) => (
    <SentenceNote sentence={sentence} studies={studies} reads={reads.get(sentence.id)} open={openCite} close={() => setSelected(null)} />
  );
  const sentenceProps = { studies, checking, selectedId: shown?.id ?? null, select: check, open: openCite, noteFor };
  const running = !!data?.progress.running;
  const progress = data?.progress;
  const startError = start.error?.message ?? null;

  return (
    <div className="project-review" ref={layout} data-aside={open ? "paper" : undefined}
      style={open ? { "--review-paper-width": `${paperWidth}%` } as React.CSSProperties : undefined}>
      <div className="review-main" role="region" aria-label="Review" data-keep-scroll="review">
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
                  <p className="help-text">Written {writtenOn(review.createdAt)} from {plural(review.papers, "paper", "papers")}</p>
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
                <div className="review-modes">
                  <div className="finder-modes" role="radiogroup" aria-label="Show the review">
                    {(["read", "check"] as const).map((value) => (
                      <label key={value} data-checked={mode === value}>
                        <input type="radio" name={`review-mode-${project.id}`} checked={mode === value} onChange={() => setMode(value)} />
                        {value === "read" ? "Read" : "Check"}
                      </label>
                    ))}
                  </div>
                  {checking && (flagged.length === 0
                    ? <span className="help-text" role="status">No sentence needs a look. Click a sentence to see its quotes.</span>
                    : (
                      <span className="review-stepper" role="status">
                        <button type="button" className="icon-action" aria-label="Previous sentence to check" onClick={() => step(-1)}><ChevronLeft size={16} aria-hidden="true" /></button>
                        <span>{place >= 0 ? `${place + 1} of ${flagged.length} to check` : `${plural(flagged.length, "sentence", "sentences")} to check`}</span>
                        <button type="button" className="icon-action" aria-label="Next sentence to check" onClick={() => step(1)}><ChevronRight size={16} aria-hidden="true" /></button>
                      </span>
                    ))}
                </div>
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
      {open && <Divider width={paperWidth} setWidth={setPaperWidth} container={layout} />}
      {open && (
        <aside className="review-aside" aria-label="Beside the review">
          <PaperPane open={open} study={studies[open.paperId] ?? "Paper"} close={() => setOpen(null)} />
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
