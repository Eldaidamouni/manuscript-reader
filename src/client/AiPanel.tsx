import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowUp, ChevronDown, ChevronsDownUp, ChevronsUpDown, SquarePen, X } from "lucide-react";
import { Fragment, useEffect, useId, useMemo, useRef, useState } from "react";
import { aiAnswerSchema, aiSettingsSchema, askInputSchema } from "../shared/ai";
import type { AiAnswer, AiIssue, AiSettings, AskInput } from "../shared/ai";
import { noteSchema, paperSchema } from "../shared/library";
import type { Paper } from "../shared/library";
import { seenAnswers } from "./AiActivity";
import { aiActivityKey, aiSettingsKey, paperAnswersKey, startQuestion } from "./aiRequest";
import { fetchReader, libraryJson, libraryRequest } from "./libraryRequest";
import Markdown from "./Markdown";
import { formatCost } from "./money";
import { claimBefore } from "./passage";
import type { Passage } from "./passage";
import { readUnsaved, writeUnsaved } from "./unsaved";
import "./ai.css";

type AskSelection = NonNullable<AskInput["selection"]>;

function reasonAiIsUnavailable(paper: Paper, settings: AiSettings | undefined) {
  if (paper.aiPolicy === "no_ai") return "AI is disabled for this paper.";
  if (!paper.fileSha256) return "Attach a PDF or Word file to ask about this paper.";
  if (!paper.hasTextLayer) return "This scanned PDF has no selectable text for AI.";
  if (settings && !settings.provider) return "Connect Claude to ask questions about your papers.";
  if (settings && !settings.local && paper.aiPolicy === "local_only") return "This paper is set to local AI only, so Reader won’t send it to Claude.";
  return "";
}

const starterQuestions = [
  "What is the main finding, with its effect estimate?",
  "Which covariates were included in the adjusted model?",
  "What are the main limitations?",
];

type Warning = AiIssue & { descriptionId: string };

interface AnswerBoundary {
  added: Warning[];
  removed: Warning[];
  page?: { number: number; end: number };
}

function AnswerText({ text, warnings, pageCount, jumpToPage }: {
  text: string;
  warnings: Warning[];
  pageCount: number;
  jumpToPage: (pageNumber: number, passage: Passage) => void;
}) {
  const boundaries = new Map<number, AnswerBoundary>();
  function boundaryAt(position: number) {
    const existing = boundaries.get(position);
    if (existing) return existing;
    const boundary: AnswerBoundary = { added: [], removed: [] };
    boundaries.set(position, boundary);
    return boundary;
  }

  boundaryAt(0);
  boundaryAt(text.length);
  const unknownMarkers = new Set<number>();
  for (const warning of warnings) {
    const end = Math.min(text.length, warning.end);
    if (warning.start >= end) continue;
    boundaryAt(warning.start).added.push(warning);
    boundaryAt(end).removed.push(warning);
    if (warning.code === "unknown-page") unknownMarkers.add(warning.start);
  }
  for (const match of text.matchAll(/\[p\.(\d{1,8})\]/giu)) {
    const start = match.index;
    const end = start + match[0].length;
    const pageNumber = Number(match[1]);
    if (pageNumber < 1 || pageNumber > pageCount || unknownMarkers.has(start)) continue;
    boundaryAt(start).page = { number: pageNumber, end };
    boundaryAt(end);
  }

  const ordered = [...boundaries].sort(([left], [right]) => left - right);
  const active = new Set<Warning>();
  const pieces = ordered.slice(0, -1).map(([start, boundary], index) => {
    for (const warning of boundary.removed) active.delete(warning);
    for (const warning of boundary.added) active.add(warning);
    return { start, end: ordered[index + 1][0], page: boundary.page, warnings: [...active] };
  });

  // Markdown decides the layout. Each run of text keeps its position in the answer, so checks stay aligned.
  function renderText(start: number, end: number) {
    return pieces.filter((piece) => piece.start < end && piece.end > start).map((piece) => {
      const content = text.slice(Math.max(start, piece.start), Math.min(end, piece.end));
      const { page } = piece;
      if (page) {
        return piece.start < start ? null : (
          <button type="button" key={piece.start} className="ai-page-reference" aria-label={`Page ${page.number}`}
            onClick={() => jumpToPage(page.number, claimBefore(text, piece.start))}>p. {page.number}</button>
        );
      }
      if (!piece.warnings.length) return <Fragment key={piece.start}>{content}</Fragment>;
      return (
        <span className="ai-answer-issue" data-testid="ai-verification-issue" key={piece.start}
          data-kind={piece.warnings.some(({ code }) => code !== "missing-reference") ? "wrong" : "uncited"}
          title={piece.warnings.map(({ message }) => message).join(" ")}
          aria-describedby={piece.warnings.map(({ descriptionId }) => descriptionId).join(" ")}>{content}</span>
      );
    });
  }
  return <Markdown className="ai-answer-text" text={text} renderText={renderText} />;
}

function AnswerBody({ answer, paper, onJumpToPage }: {
  answer: AiAnswer;
  paper: Paper;
  onJumpToPage: (pageNumber: number, passage: Passage) => void;
}) {
  const queryClient = useQueryClient();
  const answerId = useId();
  // Uncited statements share one explanation. A wrong quote or page is explained on its own.
  const warnings = answer.issues.map((warning, index) => ({
    ...warning, descriptionId: `${answerId}-${warning.code === "missing-reference" ? "uncited" : index}`,
  }));
  const wrong = warnings.filter(({ code }) => code !== "missing-reference");
  const uncited = warnings.filter(({ code }) => code === "missing-reference");
  const save = useMutation({
    mutationFn: () => libraryRequest(`/api/ai/messages/${answer.id}/note`, noteSchema, libraryJson("POST", {})),
    onSuccess: () => {
      void queryClient.invalidateQueries({ queryKey: ["notes", paper.id] });
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
  });
  return (
    <>
      <AnswerText text={answer.text} pageCount={paper.pageCount} warnings={warnings} jumpToPage={onJumpToPage} />
      {wrong.length > 0 && (
        <ul className="ai-warnings" aria-label="Verification warnings">
          {wrong.map(({ descriptionId, message }) => <li id={descriptionId} key={descriptionId}>{message} Check the page before using it.</li>)}
        </ul>
      )}
      {uncited.length > 0 && (
        <p className="ai-uncited" id={uncited[0].descriptionId}>
          {uncited.length === 1 ? "The statement with a dotted underline has" : `${uncited.length} statements with dotted underlines have`} no page reference.
        </p>
      )}
      {save.isError && <p className="reading-error" role="alert">{save.error.message}</p>}
      <p className="chat-meta">
        <span title={`${answer.model}, ${(answer.inputTokens + answer.outputTokens).toLocaleString()} tokens`}>
          {answer.costMicros === null ? "Cost unknown" : `${answer.estimated ? "About " : ""}${formatCost(answer.costMicros)}`}
        </span>
        {save.isSuccess
          ? <span role="status">Saved as note</span>
          : <button type="button" className="text-action" disabled={save.isPending} onClick={() => save.mutate()}>
              {save.isPending ? "Saving…" : "Save as note"}
            </button>}
      </p>
    </>
  );
}

function Exchange({ answer, paper, open, toggle, onJumpToPage, onAskAgain }: {
  answer: AiAnswer;
  paper: Paper;
  open: boolean;
  toggle: () => void;
  onJumpToPage: (pageNumber: number, passage: Passage) => void;
  onAskAgain: (question: string) => void;
}) {
  const queryClient = useQueryClient();
  const contentId = useId();
  const stop = useMutation({
    mutationFn: async () => {
      const response = await fetchReader(`/api/ai/messages/${answer.id}/stop`, { method: "POST" });
      // The answer may finish just before the request arrives.
      if (!response.ok && response.status !== 404) throw new Error("Reader could not stop this answer.");
    },
    onSettled: () => queryClient.invalidateQueries({ queryKey: paperAnswersKey(paper.id) }),
  });
  return (
    <article className="chat-exchange" aria-label={answer.question} data-answer={answer.id}>
      <button type="button" className="chat-question" aria-expanded={open} aria-controls={contentId} onClick={toggle}>
        <span dir="auto">{answer.question}</span>
        <ChevronDown size={16} aria-hidden="true" />
        {answer.scope === "selection" && <small>About selected text</small>}
      </button>
      <div className="chat-answer" id={contentId} hidden={!open}>
        {answer.state === "pending" && (
          <div className="chat-working">
            <p role="status"><span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>Reading the paper and checking page references</p>
            <button type="button" className="text-action" disabled={stop.isPending} onClick={() => stop.mutate()}>{stop.isPending ? "Stopping…" : "Stop"}</button>
          </div>
        )}
        {answer.state === "failed" && (
          <p className="chat-failed" role="alert">{answer.text}{" "}
            <button type="button" className="text-action" onClick={() => onAskAgain(answer.question)}>Ask again</button>
          </p>
        )}
        {answer.state === "complete" && <AnswerBody answer={answer} paper={paper} onJumpToPage={onJumpToPage} />}
        {stop.isError && <p className="reading-error" role="alert">{stop.error.message}</p>}
      </div>
    </article>
  );
}

// Unsent text and the open conversation survive a visit to another screen.
const openConversations = new Map<string, string>();
const newChat = "new";

export default function AiPanel({ paper, active, selection, onJumpToPage }: {
  paper: Paper;
  active: boolean;
  selection: AskSelection | null;
  onJumpToPage: (pageNumber: number, passage: Passage) => void;
}) {
  const queryClient = useQueryClient();
  const questionField = useRef<HTMLTextAreaElement>(null);
  const messages = useRef<HTMLDivElement>(null);
  const [question, setQuestionText] = useState(() => readUnsaved<string>(`question:${paper.id}`) ?? "");
  const [quoted, setQuoted] = useState<AskSelection | null>(null);
  const [chosen, setChosen] = useState(() => openConversations.get(paper.id));
  const [collapsed, setCollapsed] = useState<ReadonlySet<string>>(new Set());
  /**
   * The question the server has just taken, shown as being answered until the list of answers holds it (M85). A list
   * fetched as the question was sent, or while the panel opened, can come back without it; waiting for it showed nothing.
   */
  const [started, setStarted] = useState<AiAnswer | null>(null);
  const startedRef = useRef<string | null>(null);
  const api = `/api/papers/${paper.id}/ask`;
  const answersKey = paperAnswersKey(paper.id);
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    enabled: active,
    retry: false,
  });
  const answers = useQuery({
    queryKey: answersKey,
    queryFn: ({ signal }) => libraryRequest(api, aiAnswerSchema.array(), { signal }),
    enabled: active,
    retry: false,
    refetchOnMount: "always",
    refetchInterval: ({ state }) => state.data?.some((answer) => answer.state === "pending")
      || (startedRef.current && !state.data?.some(({ id }) => id === startedRef.current)) ? 1000 : false,
  });
  const listed = !!started && !!answers.data?.some(({ id }) => id === started.id);
  useEffect(() => {
    if (!listed) return;
    startedRef.current = null;
    setStarted(null);
  }, [listed]);

  const conversations = useMemo(() => {
    const groups = new Map<string, AiAnswer[]>();
    const all = started && !answers.data?.some(({ id }) => id === started.id) ? [...answers.data ?? [], started] : answers.data ?? [];
    for (const answer of all) groups.set(answer.conversationId, [...groups.get(answer.conversationId) ?? [], answer]);
    return [...groups.entries()].map(([id, exchanges]) => ({ id, exchanges }))
      .sort((left, right) => (right.exchanges.at(-1)?.createdAt ?? "").localeCompare(left.exchanges.at(-1)?.createdAt ?? ""));
  }, [answers.data, started]);
  const current = chosen === newChat ? undefined : conversations.find(({ id }) => id === chosen) ?? conversations[0];
  const exchanges = current?.exchanges ?? [];
  const working = exchanges.some(({ state }) => state === "pending");
  useEffect(() => {
    if (!active) return;
    for (const { id, state } of current?.exchanges ?? []) if (state !== "pending") seenAnswers.add(id);
  }, [active, current]);

  function setQuestion(value: string) {
    writeUnsaved(`question:${paper.id}`, value);
    setQuestionText(value);
  }
  function openConversation(id: string) {
    openConversations.set(paper.id, id);
    setChosen(id);
    setCollapsed(new Set());
  }

  const ask = useMutation({
    mutationFn: (input: AskInput) => startQuestion(api, input),
    onSuccess: async ({ id, conversationId }, input) => {
      // Shown at once; the list's own copy replaces it when the server lists it.
      startedRef.current = id;
      setStarted({
        id, conversationId, state: "pending", question: input.question, scope: input.scope, text: "", issues: [],
        provider: settings.data?.provider ?? "", model: settings.data?.model ?? "", inputTokens: 0, outputTokens: 0,
        estimated: true, costMicros: null, createdAt: new Date().toISOString(),
      });
      openConversations.set(paper.id, conversationId);
      writeUnsaved(`question:${paper.id}`, null);
      void queryClient.invalidateQueries({ queryKey: aiActivityKey });
      await queryClient.invalidateQueries({ queryKey: answersKey });
      setChosen(conversationId);
      setQuestionText("");
      setQuoted(null);
    },
  });
  const allowCloud = useMutation({
    mutationFn: () => libraryRequest(`/api/papers/${paper.id}`, paperSchema, libraryJson("PATCH", { aiPolicy: "cloud_ok" })),
    onSuccess: (saved) => {
      queryClient.setQueryData(["paper", paper.id], saved);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
  });
  const blockedByPolicy = !!settings.data?.provider && !settings.data.local && paper.aiPolicy === "local_only" && paper.hasTextLayer;
  const unavailable = reasonAiIsUnavailable(paper, settings.data);
  const disabled = !!unavailable || !settings.isSuccess;
  const modelName = settings.data?.connection.models.find(({ id }) => id === settings.data?.model)?.name
    ?? [settings.data?.provider, settings.data?.model].filter(Boolean).join(" · ");

  function send() {
    if (disabled || working || ask.isPending) return;
    const input = askInputSchema.safeParse({
      question, scope: quoted ? "selection" : "paper", selection: quoted ?? undefined, conversationId: current?.id,
    });
    if (input.success) ask.mutate(input.data);
  }

  useEffect(() => { if (selection) setQuoted(selection); }, [selection]);
  useEffect(() => {
    if (selection && active && !disabled) questionField.current?.focus();
  }, [selection, active, disabled]);

  // Bring the latest exchange into view when it starts and again when its answer arrives.
  const latest = exchanges.at(-1);
  const latestState = latest && `${latest.id}:${latest.state}`;
  useEffect(() => {
    const list = messages.current;
    const element = list?.lastElementChild;
    if (!active || !latestState || !list || !(element instanceof HTMLElement)) return;
    list.scrollTop = element.offsetTop - list.offsetTop;
  }, [latestState, active]);

  useEffect(() => {
    const field = questionField.current;
    if (!field || !active) return;
    field.style.height = "auto";
    field.style.height = `${Math.min(field.scrollHeight + 2, 180)}px`;
  }, [question, active]);

  const allCollapsed = exchanges.length > 0 && exchanges.every(({ id }) => collapsed.has(id));
  return (
    <section className="chat" aria-label="Ask AI">
      {conversations.length > 0 && (
        <header className="chat-heading">
          <select aria-label="Conversation" value={current?.id ?? newChat} onChange={(event) => openConversation(event.target.value)}>
            {!current && <option value={newChat}>New chat</option>}
            {conversations.map(({ id, exchanges: [first] }) => <option value={id} key={id}>{first.question.slice(0, 80)}</option>)}
          </select>
          {exchanges.length > 1 && (
            <button type="button" className="icon-action" aria-label={allCollapsed ? "Expand all answers" : "Collapse all answers"}
              title={allCollapsed ? "Expand all answers" : "Collapse all answers"}
              onClick={() => setCollapsed(new Set(allCollapsed ? [] : exchanges.map(({ id }) => id)))}>
              {allCollapsed ? <ChevronsUpDown size={17} /> : <ChevronsDownUp size={17} />}
            </button>
          )}
          <button type="button" className="icon-action" aria-label="New chat" title="New chat" disabled={!current}
            onClick={() => { openConversation(newChat); questionField.current?.focus(); }}><SquarePen size={17} /></button>
        </header>
      )}
      <div className="chat-messages" ref={messages}>
        {answers.isPending && active && <p role="status" className="ai-source">Loading chat…</p>}
        {answers.isError && (
          <p className="reading-error" role="alert">
            {answers.error.message}{" "}
            <button type="button" className="text-action" onClick={() => void answers.refetch()}>Retry</button>
          </p>
        )}
        {settings.isError && (
          <p role="alert" className="reading-error">
            {settings.error.message}{" "}
            <button type="button" className="text-action" onClick={() => void settings.refetch()}>Retry</button>
          </p>
        )}
        {unavailable && (
          <div className="ai-unavailable">
            <p>{unavailable}</p>
            {settings.data && !settings.data.provider && <a className="primary-action" href="/settings">Connect Claude</a>}
            {blockedByPolicy && (
              <button type="button" className="secondary-action" disabled={allowCloud.isPending} onClick={() => allowCloud.mutate()}>
                Allow Claude for this paper
              </button>
            )}
            {allowCloud.isError && <p role="alert" className="reading-error">{allowCloud.error.message}</p>}
          </div>
        )}
        {answers.isSuccess && !exchanges.length && !disabled && (
          <div className="chat-start">
            <h3>Ask about this paper</h3>
            <p className="help-text">You can ask follow-up questions, and leave this page while an answer is being written.</p>
            <div className="ai-suggestions">
              {starterQuestions.map((text) => (
                <button type="button" key={text} onClick={() => { setQuestion(text); questionField.current?.focus(); }}>{text}</button>
              ))}
            </div>
          </div>
        )}
        {exchanges.map((answer) => (
          <Exchange answer={answer} paper={paper} key={answer.id} open={!collapsed.has(answer.id)} onJumpToPage={onJumpToPage}
            onAskAgain={(text) => { setQuestion(text); questionField.current?.focus(); }}
            toggle={() => setCollapsed((previous) => {
              const next = new Set(previous);
              if (!next.delete(answer.id)) next.add(answer.id);
              return next;
            })} />
        ))}
      </div>
      <form className="chat-composer" onSubmit={(event) => { event.preventDefault(); send(); }}>
        {ask.isError && <p role="alert" className="reading-error">{ask.error.message}</p>}
        {quoted && (
          <div className="chat-quote">
            <p><strong>Page {quoted.pageNumber}</strong> <span>{quoted.text}</span></p>
            <button type="button" className="icon-action" aria-label="Ask about the whole paper instead" title="Ask about the whole paper instead"
              onClick={() => setQuoted(null)}><X size={15} /></button>
          </div>
        )}
        <div className="chat-input">
          <textarea ref={questionField} rows={1} aria-label="Question" value={question} maxLength={10_000} disabled={disabled}
            placeholder={quoted ? "Ask about this passage" : exchanges.length ? "Ask a follow-up" : "Ask about this paper"}
            onChange={(event) => { setQuestion(event.target.value); if (ask.isError) ask.reset(); }}
            onKeyDown={(event) => {
              if (event.key !== "Enter" || event.shiftKey || event.nativeEvent.isComposing) return;
              event.preventDefault();
              send();
            }} />
          <button className="chat-send" type="submit" aria-label="Ask" title={working ? "Wait for the current answer" : "Ask"}
            disabled={disabled || working || ask.isPending || !question.trim()}><ArrowUp size={18} /></button>
        </div>
        {!disabled && <p className="chat-provider">{modelName}. Return to send, Shift-Return for a new line.</p>}
      </form>
    </section>
  );
}
