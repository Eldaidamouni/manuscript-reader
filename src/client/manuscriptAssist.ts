import type { EditorState } from "@codemirror/state";
import type { EditorView } from "@codemirror/view";
import { assistProposalSchema, ownTextConsentCode, ownTextConsentSchema } from "../shared/manuscript-assist";
import type { ManuscriptIssue } from "../shared/projects";
import { fetchReader, libraryJson } from "./libraryRequest";
import type { ManuscriptSaver } from "./manuscriptSaver";
import {
  addProposal, citeInProposal, keepChange, proposalExtension, proposalsField, removeProposal, sectionAt, sectionEnd,
  updateProposal, type Proposal, type ProposalActions,
} from "./manuscriptProposals";

type CitedPaper = { citekey: string | null; authors: string[]; year: number | null };

/** What the panel beside the page shows: the cursor's section, whether text is selected, and the ticked notes and papers. */
export interface AssistState {
  section: string | null;
  selection: boolean;
  noteIds: string[];
  paperIds: string[];
  /** Requests to Claude under way. */
  working: number;
  /** Paragraphs of a section's plan with Claude's text in the page: being written, or waiting for Keep (M59). */
  planned: { itemId: string; proposalId: string; working: boolean }[];
}

type Request = { url: string; body: Record<string, unknown> };

const unsaved = "Your latest changes are not saved yet, so nothing was changed. See the message above the page.";

/**
 * Claude in the page for one project (M57). Every request only proposes: the answer waits in a block on the page, and
 * the text changes only when the owner presses Keep or Replace, as one change that Undo takes back. A copy of the page
 * is kept in History first. An answer that arrives after Stop, Discard, Try again or leaving Write is dropped.
 */
export function createAssist(projectId: string, options: { papers: () => CitedPaper[]; keysChanged: () => void }) {
  const api = `/api/projects/${projectId}`;
  let view: EditorView | null = null;
  let saver: ManuscriptSaver | null = null;
  let provider: string | null = null;
  let state: AssistState = { section: null, selection: false, noteIds: [], paperIds: [], working: 0, planned: [] };
  const listeners = new Set<() => void>();
  const keptListeners = new Set<(planItem: { planId: string; itemId: string }) => void>();
  const requests = new Map<string, Request>();
  const running = new Map<string, AbortController>();
  let counter = 0;

  function set(next: Partial<AssistState>) {
    state = { ...state, ...next };
    for (const listener of listeners) listener();
  }
  const find = (id: string) => view?.state.field(proposalsField).find((proposal) => proposal.id === id);
  const update = (value: Partial<Proposal> & { id: string }) => view?.dispatch({ effects: updateProposal.of(value) });

  function stop(id: string) {
    const controller = running.get(id);
    if (!controller) return;
    controller.abort();
    running.delete(id);
    set({ working: running.size });
  }

  async function send(id: string, extra: Record<string, unknown> = {}) {
    const request = requests.get(id);
    const proposal = find(id);
    if (!request || !proposal) return;
    stop(id);
    const attempt = proposal.attempt + 1;
    update({ id, status: "working", attempt, error: undefined, asking: false });
    // A revision is checked against the saved page, so what is typed reaches the server first.
    if (proposal.kind === "revise" && !(await saver?.flush())) {
      update({ id, status: "failed", error: unsaved });
      return;
    }
    const latest = find(id);
    if (!latest || latest.attempt !== attempt) return;
    const body = latest.kind === "revise" ? { ...request.body, from: latest.from } : request.body;
    const controller = new AbortController();
    running.set(id, controller);
    set({ working: running.size });
    try {
      const response = await fetchReader(request.url, { ...libraryJson("POST", { ...body, ...extra }), signal: controller.signal });
      const data: unknown = await response.json().catch(() => undefined);
      if (controller.signal.aborted || find(id)?.attempt !== attempt) return;
      if (response.ok) {
        const parsed = assistProposalSchema.safeParse(data);
        if (!parsed.success) throw new Error("Reader received an unexpected response. Try again.");
        const { text, issues, sources, mode } = parsed.data;
        update({ id, status: "ready", text, issues, sources, mode });
        if (sources.some(({ citekey }) => !options.papers().some((paper) => paper.citekey === citekey))) options.keysChanged();
        return;
      }
      const reply = typeof data === "object" && data !== null ? data as { error?: unknown; code?: unknown } : {};
      if (response.status === 403 && reply.code === ownTextConsentCode) {
        await loadProvider();
        if (find(id)?.attempt === attempt) update({ id, status: "consent" });
        return;
      }
      update({ id, status: "failed", error: typeof reply.error === "string" ? reply.error : "Reader could not complete the request." });
    } catch (error) {
      if (controller.signal.aborted || find(id)?.attempt !== attempt) return;
      update({ id, status: "failed", error: error instanceof Error ? error.message : "Reader could not complete the request." });
    } finally {
      if (running.get(id) === controller) {
        running.delete(id);
        set({ working: running.size });
      }
    }
  }

  async function loadProvider() {
    const response = await fetchReader(`${api}/own-text-consent`).catch(() => null);
    const parsed = ownTextConsentSchema.safeParse(await response?.json().catch(() => undefined));
    provider = parsed.success ? parsed.data.provider : null;
  }

  function start(proposal: Omit<Proposal, "id" | "attempt" | "status" | "text" | "issues" | "sources">, request: Request) {
    if (!view) return;
    counter += 1;
    const id = `proposal-${counter}`;
    requests.set(id, request);
    view.dispatch({
      effects: addProposal.of({ ...proposal, id, attempt: 0, status: "working", text: "", issues: [], sources: [] }),
      // A revision's selection is narrowed to the text sent, so the block under it is not drawn as selected.
      ...(proposal.kind === "revise" && { selection: { anchor: proposal.from, head: proposal.to } }),
    });
    void send(id);
  }

  async function keep(id: string) {
    if (!(await saver?.flush())) {
      update({ id, error: unsaved });
      return;
    }
    const proposal = find(id);
    if (!view || !proposal || proposal.status !== "ready") return;
    const text = view.state.doc.toString();
    let changes;
    if (proposal.kind === "revise") {
      if (text.slice(proposal.from, proposal.to) !== proposal.original) return;
      changes = { from: proposal.from, to: proposal.to, insert: proposal.text };
    } else {
      changes = keepChange(text, proposal.from, proposal.text);
    }
    requests.delete(id);
    saver?.markNext(proposal.kind === "revise" ? "before-replace" : "before-keep");
    view.dispatch({ changes, effects: removeProposal.of(id), userEvent: "input.paste", scrollIntoView: true });
    view.focus();
    void saver?.flush();
    const { planItem } = proposal;
    if (planItem) for (const listener of keptListeners) listener(planItem);
  }

  const actions: ProposalActions = {
    keep: (id) => void keep(id),
    discard(id) {
      stop(id);
      requests.delete(id);
      view?.dispatch({ effects: removeProposal.of(id) });
    },
    ask: (id, asking) => update({ id, asking }),
    retry(id, instructions) {
      const proposal = find(id);
      if (!proposal) return;
      const words = instructions.trim();
      void send(id, { ...proposal.text && { previous: proposal.text }, ...words && { instructions: words } });
    },
    cite(id, issue: ManuscriptIssue, key) {
      const proposal = find(id);
      if (!proposal) return;
      const text = citeInProposal(proposal.text, issue, key);
      const shift = text.length - proposal.text.length;
      const issues = proposal.issues.filter((other) => other !== issue && other.hash !== issue.hash)
        .map((other) => other.start >= issue.end ? { ...other, start: other.start + shift, end: other.end + shift } : other);
      update({ id, text, issues });
    },
    async allow(id) {
      const response = await fetchReader(`${api}/own-text-consent`, libraryJson("PUT", { allow: true })).catch(() => null);
      if (!response?.ok) {
        const reply = await response?.json().catch(() => undefined) as { error?: unknown } | undefined;
        update({ id, error: typeof reply?.error === "string" ? reply.error : "Reader could not save your permission." });
        return;
      }
      void send(id);
    },
    revise: () => assist.revise(),
    moved(editor: EditorState) {
      const { main } = editor.selection;
      const section = sectionAt(editor.doc.toString(), main.head);
      const selection = !main.empty;
      if (section !== state.section || selection !== state.selection) set({ section, selection });
    },
    papers: options.papers,
    provider: () => provider,
    proposalsChanged(proposals) {
      const planned = proposals.flatMap(({ id, planItem, status }) => planItem ? [{ itemId: planItem.itemId, proposalId: id, working: status === "working" }] : []);
      if (JSON.stringify(planned) !== JSON.stringify(state.planned)) set({ planned });
    },
  };

  const assist = {
    extension: proposalExtension(actions),
    state: () => state,
    subscribe(listener: () => void) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    attach(editor: EditorView, queue: ManuscriptSaver) {
      view = editor;
      saver = queue;
      actions.moved(editor.state);
    },
    /** Leaving Write drops every request under way; their answers are not shown later. */
    detach(editor: EditorView) {
      if (view !== editor) return;
      for (const id of [...running.keys()]) stop(id);
      requests.clear();
      view = null;
      saver = null;
      set({ planned: [] });
    },
    tick(kind: "note" | "paper", id: string, on: boolean) {
      const key = kind === "note" ? "noteIds" : "paperIds";
      const others = state[key].filter((known) => known !== id);
      set({ [key]: on ? [...others, id] : others });
    },
    /** Draft a paragraph for a section from the ticked notes and papers, or from the ones given. */
    draft(input?: { section: string | null; noteIds: string[]; paperIds: string[] }) {
      if (!view) return;
      const { section, noteIds, paperIds } = input ?? state;
      const at = sectionEnd(view.state.doc.toString(), section);
      start({ kind: "draft", from: at, to: at, original: "", section }, { url: `${api}/manuscript/draft`, body: { section, noteIds, paperIds } });
    },
    /** Revise the selected text, with the ticked notes as evidence. */
    revise() {
      if (!view) return;
      const { main } = view.state.selection;
      const selected = view.state.sliceDoc(main.from, main.to);
      // A triple click takes the line break too; spaces and line breaks around the selection stay as they are.
      const original = selected.trim();
      if (!original) return;
      const from = main.from + selected.length - selected.trimStart().length;
      const to = from + original.length;
      start({ kind: "revise", from, to, original, section: sectionAt(view.state.doc.toString(), from) },
        { url: `${api}/manuscript/revise`, body: { selection: original, noteIds: state.noteIds } });
    },
    /** Write next (M59): one paragraph of a section's plan, from that paragraph's notes only, at the end of its section. */
    writePlanItem(plan: { id: string; section: string }, itemId: string) {
      if (!view) return;
      const at = sectionEnd(view.state.doc.toString(), plan.section);
      start({ kind: "draft", from: at, to: at, original: "", section: plan.section, planItem: { planId: plan.id, itemId } },
        { url: `${api}/manuscript/plans/${plan.id}/items/${itemId}/draft`, body: {} });
    },
    /** Stop or discard Claude's paragraph for one item of a plan. */
    dropPlanItem(itemId: string) {
      for (const { proposalId } of state.planned.filter((entry) => entry.itemId === itemId)) actions.discard(proposalId);
    },
    /** Called when the owner keeps a paragraph written for a plan. */
    onKept(listener: (planItem: { planId: string; itemId: string }) => void) {
      keptListeners.add(listener);
      return () => { keptListeners.delete(listener); };
    },
    /** An Ask AI answer, its note links turned into citations, at the end of the page. */
    answer(answerId: string) {
      if (!view) return;
      const at = sectionEnd(view.state.doc.toString(), null);
      start({ kind: "answer", from: at, to: at, original: "", section: null }, { url: `${api}/ask/${answerId}/proposal`, body: {} });
    },
  };
  return assist;
}

export type Assist = ReturnType<typeof createAssist>;
