import { Facet, StateField, type EditorState, type Extension, type Range } from "@codemirror/state";
import { Decoration, EditorView, WidgetType, type DecorationSet } from "@codemirror/view";
import type { CitationLook } from "../shared/citations";
import type { Paper } from "../shared/library";
import { citationLabels, shownRange } from "./citationEdits";
import { citationName, citationSpans, type CitationSpan } from "./manuscriptMarks";

export type CitedPaper = Pick<Paper, "id" | "title" | "citekey" | "authors" | "year">;

/** What the page needs to number citations: the project's style, its papers, and its keys in Recently deleted. */
export interface CitationContext {
  look: CitationLook;
  papers: CitedPaper[];
  /** Keys of the project's papers in Recently deleted, with the paper's id. */
  deleted: ReadonlyMap<string, string>;
}

/** A click on a drawn citation: the citation, and where it is on screen. */
export interface CitationClick { span: CitationSpan; rect: DOMRect }

const emptyContext: CitationContext = { look: "superscript", papers: [], deleted: new Map() };
export const citationContext = Facet.define<CitationContext, CitationContext>({ combine: (values) => values.at(-1) ?? emptyContext });
export const citationClicks = Facet.define<(click: CitationClick) => void, ((click: CitationClick) => void) | undefined>({
  combine: (values) => values.at(-1),
});

/** One citation drawn on the page. */
interface Drawn { span: CitationSpan; from: number; to: number }

/** A citation as Word will print it: a raised number for AMA, "(n)" for Vancouver, a red "?" without a reference. */
class CitationNumber extends WidgetType {
  constructor(
    readonly label: string, readonly look: CitationLook, readonly unknown: boolean, readonly description: string, readonly spaced: boolean,
  ) { super(); }
  eq(other: CitationNumber) {
    return other.label === this.label && other.look === this.look && other.unknown === this.unknown
      && other.description === this.description && other.spaced === this.spaced;
  }
  toDOM(view: EditorView) {
    const number = document.createElement(this.look === "superscript" ? "sup" : "span");
    number.className = "cm-citation";
    number.dataset.look = this.look;
    if (this.unknown) number.dataset.unknown = "true";
    number.textContent = this.label;
    number.setAttribute("aria-label", this.description);
    number.title = this.description;
    // The press would move the cursor into the page; the click opens the citation's choices.
    number.addEventListener("mousedown", (event) => event.preventDefault());
    number.addEventListener("click", (event) => {
      event.preventDefault();
      const position = view.posAtDOM(number);
      const drawn = view.state.field(citationField, false)?.drawn.find(({ from, to }) => position >= from && position <= to);
      const open = view.state.facet(citationClicks);
      if (drawn && open) open({ span: drawn.span, rect: number.getBoundingClientRect() });
    });
    if (!this.spaced) return number;
    // "(n)" keeps one space before it, drawn outside the number so only the number is clickable.
    const spaced = document.createElement("span");
    spaced.append(" ", number);
    return spaced;
  }
  ignoreEvent() { return true; }
}

function describe(keys: string[], label: string, unknown: string[], context: CitationContext) {
  const names = keys.map((key) => {
    const paper = context.papers.find(({ citekey }) => citekey === key);
    if (paper && !unknown.includes(key)) return citationName(paper);
    return context.deleted.has(key) ? `${key} is in Recently deleted` : `${key} is not a paper in this project`;
  });
  const numbered = unknown.length < keys.length;
  return `Citation${numbered ? " " + label : ""}: ${names.join("; ")}`;
}

function draw(state: EditorState): { drawn: Drawn[]; decorations: DecorationSet } {
  const context = state.facet(citationContext);
  const text = state.doc.toString();
  const spans = citationSpans(text);
  const keys = context.papers.flatMap(({ citekey }) => citekey ? [citekey] : []);
  const labels = citationLabels(text, spans, keys, context.look);
  const drawn: Drawn[] = [];
  const marks: Range<Decoration>[] = [];
  spans.forEach((span, index) => {
    const { label, unknown } = labels[index];
    const { from, to } = shownRange(text, span);
    drawn.push({ span, from, to });
    const spaced = context.look === "parentheses" && from < span.from;
    const widget = new CitationNumber(label, context.look, unknown.length > 0, describe(span.keys, label, unknown, context), spaced);
    marks.push(Decoration.replace({ widget }).range(from, to));
  });
  return { drawn, decorations: Decoration.set(marks, true) };
}

const citationField = StateField.define<{ drawn: Drawn[]; decorations: DecorationSet }>({
  create: draw,
  update(value, transaction) {
    if (transaction.docChanged || transaction.startState.facet(citationContext) !== transaction.state.facet(citationContext)) {
      return draw(transaction.state);
    }
    return value;
  },
  provide: (field) => [
    EditorView.decorations.from(field, (value) => value.decorations),
    // The cursor steps over a citation in one move, and one Backspace or Delete takes the whole of it.
    EditorView.atomicRanges.of((view) => view.state.field(field, false)?.decorations ?? Decoration.none),
  ],
});

/** Citations drawn as numbers. Left out, the page shows the citation keys as they are stored. */
export const citationNumbers: Extension = citationField;

