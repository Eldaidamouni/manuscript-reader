import { Facet, Prec, StateEffect, StateField, type EditorState, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, keymap, type DecorationSet } from "@codemirror/view";
import type { AssistMode } from "../shared/manuscript-assist";
import type { ManuscriptIssue } from "../shared/projects";
import { chipLabel, citationSpans, headingMark } from "./manuscriptMarks";
import { consentQuestion } from "./ownTextWording";

type CitedPaper = { citekey: string | null; authors: string[]; year: number | null };

/**
 * Claude's text waiting on the page (M57): a new paragraph (draft, or an Ask AI answer) at a place in a section, or a
 * revision of a selected range. It is drawn as a block beside the text and is never part of the text until Keep or
 * Replace, so the page's autosave cannot save it.
 */
export interface Proposal {
  id: string;
  kind: "draft" | "revise" | "answer";
  status: "working" | "ready" | "failed" | "consent";
  /** Where a new paragraph goes, or the start of the revised range. */
  from: number;
  /** The end of the revised range; equal to `from` for a new paragraph. */
  to: number;
  /** The selected text when the revision was asked for. */
  original: string;
  section: string | null;
  text: string;
  issues: ManuscriptIssue[];
  sources: { citekey: string; authors: string[]; year: number | null }[];
  mode?: AssistMode;
  error?: string;
  /** The owner is saying what to change before trying again. */
  asking?: boolean;
  /** The selected text was changed since the revision was asked for, so Replace is off. */
  stale?: boolean;
  /** Counts requests, so an answer to an earlier one is ignored. */
  attempt: number;
  /** The paragraph of a section's plan this was written for (M59). */
  planItem?: { planId: string; itemId: string };
}

/** What the buttons in a proposal do. The page's controller supplies them. */
export interface ProposalActions {
  keep: (id: string) => void;
  discard: (id: string) => void;
  ask: (id: string, asking: boolean) => void;
  retry: (id: string, instructions: string) => void;
  cite: (id: string, issue: ManuscriptIssue, key: string) => void;
  allow: (id: string) => void;
  revise: () => void;
  moved: (state: EditorState) => void;
  papers: () => CitedPaper[];
  /** The AI provider in use, as the consent route names it, for the permission question. */
  provider: () => string | null;
  /** The waiting proposals changed: one was added, answered, kept or discarded. */
  proposalsChanged?: (proposals: Proposal[]) => void;
}

const unescaped = (text: string) => text.replace(/\\(.)/gu, "$1").replace(/\s+/gu, " ").trim().toLowerCase();
const headingTitle = (line: string, marker: number) => line.slice(marker).replace(/[ \t]+#+[ \t\r]*$/u, "").trim();

/** The "## " section a place in the text belongs to. A deeper heading belongs to the section above it; "# " ends one. */
export function sectionAt(text: string, position: number): string | null {
  let section: string | null = null;
  let offset = 0;
  for (const line of text.split("\n")) {
    if (offset > position) break;
    const heading = headingMark(line);
    if (heading?.level === 1) section = null;
    else if (heading?.level === 2) section = headingTitle(line, heading.marker);
    offset += line.length + 1;
  }
  return section;
}

/** Where a new paragraph for a section goes: after the section's last text, or after its heading when it is empty. */
export function sectionEnd(text: string, section: string | null): number {
  const end = text.trimEnd().length;
  if (section === null) return end;
  const wanted = unescaped(section);
  let offset = 0;
  let found: { start: number; headingEnd: number } | null = null;
  for (const line of text.split("\n")) {
    const heading = headingMark(line);
    if (found && heading && heading.level <= 2) return found.start + text.slice(found.start, offset).trimEnd().length;
    if (!found && heading?.level === 2 && unescaped(headingTitle(line, heading.marker)) === wanted) {
      found = { start: offset, headingEnd: offset + line.length };
    }
    offset += line.length + 1;
  }
  return found ? found.start + text.slice(found.start).trimEnd().length : end;
}

/** The change that keeps a new paragraph: its own paragraph at its place, with a blank line before and after it. */
export function keepChange(text: string, position: number, insert: string) {
  const before = position > 0 ? "\n\n" : "";
  const rest = text.slice(position);
  const breaks = /^\n*/u.exec(rest)?.[0].length ?? 0;
  // Pandoc needs a blank line before a heading, so text on the next line would otherwise swallow it.
  const after = rest.trim() ? "\n".repeat(Math.max(0, 2 - breaks)) : "";
  return { from: position, insert: before + insert + after };
}

/** "Cite Author Year": the citation goes before the sentence's closing punctuation, in the proposal only. */
export function citeInProposal(text: string, range: { start: number; end: number }, key: string) {
  const sentence = text.slice(range.start, range.end);
  const closing = /[.!?]+["'”’)\]]*\s*$/u.exec(sentence);
  const at = range.start + (closing ? closing.index : sentence.trimEnd().length);
  return text.slice(0, at) + ` [@${key}]` + text.slice(at);
}

export const addProposal = StateEffect.define<Proposal>();
export const updateProposal = StateEffect.define<Partial<Proposal> & { id: string }>();
export const removeProposal = StateEffect.define<string>();

export const proposalsField = StateField.define<Proposal[]>({
  create: () => [],
  update(proposals, transaction) {
    let next = proposals;
    // Restore and Reload put in a whole page: a waiting paragraph has no place in it any more.
    if (transaction.isUserEvent("input.replace")) next = [];
    else if (transaction.docChanged) {
      next = next.map((proposal) => {
        // Text typed at a waiting paragraph's place goes before it. A revised range takes in edits that touch its ends,
        // so any edit of the selected text, even one the browser reports as a wider change, marks it changed.
        const revising = proposal.kind === "revise";
        let from = transaction.changes.mapPos(proposal.from, revising ? -1 : 1);
        let to = Math.max(from, transaction.changes.mapPos(proposal.to, revising ? 1 : -1));
        // The browser may report one typed letter as a change of the rest of the line, its line break included, so the
        // range is narrowed again to the text without the spaces and line breaks around it.
        const range = transaction.state.sliceDoc(from, to);
        if (revising && range.trim() === proposal.original) {
          from += range.length - range.trimStart().length;
          to = from + proposal.original.length;
        }
        const stale = revising && transaction.state.sliceDoc(from, to) !== proposal.original;
        return from === proposal.from && to === proposal.to && stale === !!proposal.stale ? proposal : { ...proposal, from, to, stale };
      });
    }
    for (const effect of transaction.effects) {
      if (effect.is(addProposal)) next = [...next, effect.value];
      else if (effect.is(updateProposal)) next = next.map((proposal) => proposal.id === effect.value.id ? { ...proposal, ...effect.value } : proposal);
      else if (effect.is(removeProposal)) next = next.filter(({ id }) => id !== effect.value);
    }
    return next;
  },
});

export const proposalActions = Facet.define<ProposalActions, ProposalActions | null>({ combine: (values) => values.at(-1) ?? null });

function element<Tag extends keyof HTMLElementTagNameMap>(tag: Tag, className: string, text?: string) {
  const node = document.createElement(tag);
  if (className) node.className = className;
  if (text !== undefined) node.textContent = text;
  return node;
}

function button(label: string, className: string, run: () => void, disabled = false) {
  const node = element("button", className, label);
  node.type = "button";
  node.disabled = disabled;
  node.addEventListener("click", (event) => {
    event.preventDefault();
    run();
  });
  return node;
}

/** The proposal's text with its citations drawn as on the page. */
function textWithCitations(text: string, papers: CitedPaper[]) {
  const node = element("p", "cm-proposal-text");
  let position = 0;
  for (const span of citationSpans(text)) {
    node.append(text.slice(position, span.from));
    const { label, unknown } = chipLabel(span.keys, papers);
    const chip = element("span", "cm-citation-chip", label);
    chip.title = text.slice(span.from, span.to);
    if (unknown.length) chip.dataset.unknown = "true";
    node.append(chip);
    position = span.to;
  }
  node.append(text.slice(position));
  return node;
}

const familyOf = (author: string) => author.includes(",") ? author.split(",")[0].trim() : author.trim().split(/\s+/u).at(-1) ?? author;

function citeLabel(key: string, sources: Proposal["sources"], papers: CitedPaper[]) {
  const paper = sources.find(({ citekey }) => citekey === key) ?? papers.find(({ citekey }) => citekey === key);
  return paper?.authors[0] ? `Cite ${familyOf(paper.authors[0])} ${paper.year ?? "n.d."}` : `Cite @${key}`;
}

class ProposalWidget extends WidgetType {
  constructor(readonly proposal: Proposal) { super(); }

  /** A block that only moved is not drawn again, so a half-typed "What to change" keeps its text. */
  eq(other: ProposalWidget) {
    const content = (proposal: Proposal) => JSON.stringify({ ...proposal, from: 0, to: 0 });
    return content(this.proposal) === content(other.proposal);
  }

  toDOM(view: EditorView) {
    const proposal = this.proposal;
    const actions = view.state.facet(proposalActions);
    const papers = actions?.papers() ?? [];
    const revising = proposal.kind === "revise";
    const box = element("div", "cm-proposal");
    box.setAttribute("role", "group");
    box.setAttribute("aria-label", revising ? "Claude's revision" : "Claude's paragraph");
    box.dataset.status = proposal.status;
    const where = proposal.section ? ` for ${proposal.section}` : "";
    const heading = proposal.status === "working"
      ? (revising ? "Claude is revising the selection…" : `Claude is writing a paragraph${where}…`)
      : revising ? (proposal.mode === "reword" ? "Claude's rewording" : "Claude's revision")
        : proposal.kind === "answer" ? "Answer from Ask AI" : `Claude's paragraph${where}`;
    box.append(element("p", "cm-proposal-label", heading));
    if (proposal.status === "working") box.querySelector("p")?.setAttribute("role", "status");

    if ((proposal.status === "ready" || (proposal.status === "failed" && proposal.text)) && proposal.text) {
      box.append(textWithCitations(proposal.text, [...papers, ...proposal.sources]));
    }
    const selectionChanged = revising && !!proposal.stale;
    const blocking = revising && proposal.mode === "reword" ? proposal.issues : [];

    if (proposal.status === "ready" && proposal.issues.length) {
      const list = element("ul", "cm-proposal-issues");
      list.setAttribute("aria-label", "Checks on Claude's text");
      for (const issue of proposal.issues) {
        const item = element("li", "");
        const sentence = proposal.text.slice(issue.start, issue.end).trim();
        if (sentence && issue.code !== "changed-number" && issue.code !== "changed-citation") item.append(element("span", "issue-sentence", `“${sentence}” `));
        item.append(issue.message);
        for (const key of issue.suggestedKeys ?? []) {
          item.append(" ", button(citeLabel(key, proposal.sources, papers), "text-action", () => actions?.cite(proposal.id, issue, key)));
        }
        list.append(item);
      }
      box.append(list);
    }
    if (proposal.status === "ready" && blocking.length) {
      box.append(element("p", "cm-proposal-note", "Claude may only reword your own sections, so Replace is off. Try again or discard."));
    }
    if (proposal.status === "ready" && selectionChanged) {
      box.append(element("p", "cm-proposal-note", "The selected text changed since you asked. Select it again and ask again."));
    }
    if (proposal.error) {
      const error = element("p", "reading-error", proposal.error);
      error.setAttribute("role", "alert");
      box.append(error);
    }
    if (proposal.status === "consent") {
      box.append(element("p", "cm-proposal-note",
        `${consentQuestion(actions?.provider() ?? null)} You can turn this off in Edit project.`));
    }

    const row = element("div", "cm-proposal-actions");
    if (proposal.asking) {
      const label = element("label", "form-field", "What to change (optional)");
      const input = element("input", "");
      input.type = "text";
      input.maxLength = 2000;
      label.append(input);
      input.addEventListener("keydown", (event) => {
        if (event.key === "Enter") {
          event.preventDefault();
          actions?.retry(proposal.id, input.value);
        }
        if (event.key === "Escape") actions?.ask(proposal.id, false);
      });
      box.append(label);
      row.append(
        button(revising ? "Revise again" : "Draft again", "primary-action", () => actions?.retry(proposal.id, input.value)),
        button("Cancel", "text-action", () => actions?.ask(proposal.id, false)),
      );
      requestAnimationFrame(() => input.focus());
    } else if (proposal.status === "working") {
      row.append(button("Stop", "secondary-action", () => actions?.discard(proposal.id)));
    } else if (proposal.status === "consent") {
      row.append(
        button("Allow and continue", "primary-action", () => actions?.allow(proposal.id)),
        button("Not now", "text-action", () => actions?.discard(proposal.id)),
      );
    } else {
      if (proposal.status === "ready") {
        row.append(button(revising ? "Replace" : "Keep", "primary-action", () => actions?.keep(proposal.id), blocking.length > 0 || selectionChanged));
      }
      row.append(
        button("Try again", "secondary-action", () => actions?.ask(proposal.id, true)),
        button("Discard", "text-action", () => actions?.discard(proposal.id)),
      );
    }
    box.append(row);
    return box;
  }

  /** The block handles its own clicks and typing; the page's text is not changed from inside it. */
  ignoreEvent() { return true; }
}

const proposalDecorations = EditorView.decorations.compute([proposalsField], (state): DecorationSet => {
  const marks: Range<Decoration>[] = [];
  for (const proposal of state.field(proposalsField)) {
    const at = state.doc.lineAt(Math.min(proposal.to, state.doc.length)).to;
    marks.push(Decoration.widget({ widget: new ProposalWidget(proposal), block: true, side: 1 }).range(at));
  }
  return Decoration.set(marks, true);
});

/** A revision's selected range, shaded while Claude's version waits under it. */
const revisedRanges = EditorView.decorations.compute([proposalsField], (state): DecorationSet => {
  const marks = state.field(proposalsField).flatMap((proposal) => proposal.kind === "revise" && proposal.to > proposal.from
    ? [Decoration.mark({ class: "cm-proposal-range" }).range(proposal.from, proposal.to)] : []);
  return Decoration.set(marks, true);
});

/** Claude in the page: waiting proposals, ⌘J to revise the selection, and the cursor's section for the panel beside the page. */
export function proposalExtension(actions: ProposalActions) {
  return [
    proposalActions.of(actions),
    proposalsField,
    proposalDecorations,
    revisedRanges,
    Prec.high(keymap.of([{ key: "Mod-j", run: () => { actions.revise(); return true; } }])),
    EditorView.updateListener.of((update) => {
      if (update.docChanged || update.selectionSet || update.focusChanged) actions.moved(update.state);
      const proposals = update.state.field(proposalsField);
      if (proposals !== update.startState.field(proposalsField)) actions.proposalsChanged?.(proposals);
    }),
  ];
}
