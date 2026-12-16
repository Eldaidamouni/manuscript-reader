import { defaultKeymap, history, historyKeymap, isolateHistory } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Compartment, EditorState, StateEffect, StateField, type Extension, type Range } from "@codemirror/state";
import {
  Decoration, EditorView, ViewPlugin, drawSelection, highlightSpecialChars, keymap,
  type DecorationSet, type ViewUpdate,
} from "@codemirror/view";
import { forwardRef, useEffect, useImperativeHandle, useRef } from "react";
import { citeAt, removeFromCitation } from "./citationEdits";
import { citationClicks, citationContext, citationNumbers, type CitationClick, type CitationContext, type CitedPaper } from "./citationExtension";
import type { PageMark } from "./manuscriptChecks";
import { citationSpans, headingMark } from "./manuscriptMarks";

const hiddenMarker = Decoration.replace({});

/**
 * Headings show as headings without their "##"; the marks show while the cursor is on the line, so they can be
 * edited. Only regular expressions are used: no syntax tree, no new dependency.
 */
const headingMarks = ViewPlugin.fromClass(class {
  decorations: DecorationSet;
  constructor(view: EditorView) {
    this.decorations = this.build(view);
  }
  update(update: ViewUpdate) {
    if (update.docChanged || update.selectionSet || update.focusChanged || update.viewportChanged) {
      this.decorations = this.build(update.view);
    }
  }
  build(view: EditorView) {
    const { state } = view;
    const focused = view.hasFocus;
    const cursors = state.selection.ranges;
    const touches = (from: number, to: number) => focused && cursors.some((range) => range.from <= to && range.to >= from);
    const marks: Range<Decoration>[] = [];
    for (const { from, to } of view.visibleRanges) {
      for (let position = from; position <= to;) {
        const line = state.doc.lineAt(position);
        const heading = headingMark(line.text);
        if (heading) {
          marks.push(Decoration.line({ class: `cm-md-heading cm-md-h${heading.level}` }).range(line.from));
          if (!touches(line.from, line.to)) marks.push(hiddenMarker.range(line.from, line.from + heading.marker));
        }
        position = line.to + 1;
      }
    }
    return Decoration.set(marks, true);
  }
}, { decorations: (plugin) => plugin.decorations });

/** New underlines and tints, made for the saved text. */
const setChecks = StateEffect.define<{ text: string; marks: PageMark[] }>();

function markSet(marks: PageMark[], length: number) {
  return Decoration.set(marks.filter(({ from, to }) => from < to && to <= length).map(({ from, to, kind, key, title }) => Decoration.mark({
    class: kind === "check" ? "cm-check" : "cm-own-study",
    attributes: { title, "data-check": key },
    key,
  }).range(from, to)), true);
}

/**
 * The checks in the page (M56): an underline under each sentence with open warnings, and a tint on sentences about the
 * author's study. They follow the text as it is typed. New checks are taken when the page holds exactly the text they
 * were made for: at once, or as soon as it does, as after Reload, where the checks come before the text.
 */
const checkMarks = StateField.define<{ marks: DecorationSet; waiting: { text: string; marks: PageMark[] } | null }>({
  create: () => ({ marks: Decoration.none, waiting: null }),
  update({ marks, waiting }, transaction) {
    let next = marks.map(transaction.changes);
    for (const effect of transaction.effects) if (effect.is(setChecks)) waiting = effect.value;
    const { doc } = transaction.state;
    if (waiting && (transaction.docChanged || transaction.effects.some((effect) => effect.is(setChecks)))
      && doc.length === waiting.text.length && doc.toString() === waiting.text) {
      next = markSet(waiting.marks, doc.length);
      waiting = null;
    }
    return { marks: next, waiting };
  },
  provide: (field) => EditorView.decorations.from(field, ({ marks }) => marks),
});

export interface ManuscriptEditorHandle {
  /** Put new text in the page as one change that Undo can take back, as Restore and Reload do. */
  replace: (text: string) => void;
  /** Add text at the end of the page. */
  append: (text: string) => void;
  /** Cite a paper at the cursor, as one change; the paper is numbered at once, before the project is read again. */
  cite: (paper: CitedPaper & { citekey: string }) => void;
  /** Take one paper out of a citation, found again by where it starts, as one change. */
  removeFromCitation: (from: number, key: string) => void;
  focus: () => void;
  /** Show the checks made for `text`, once the page holds exactly that text: elsewhere they would point at other words. */
  setChecks: (text: string, marks: PageMark[]) => void;
  /**
   * Select a sentence of the checks and bring it into view: where its marks are now, or else the same words nearest to
   * where they were saved. False when the sentence is no longer in the page.
   */
  reveal: (key: string, sentence: string, start: number) => boolean;
  /** Why the cursor's place cannot take a citation, or null. A heading line cannot: the citation would end the heading. */
  citeProblem: () => string | null;
  /** The editor itself, for Claude's proposals on the page (M57). */
  view: () => EditorView | null;
}

const ManuscriptEditor = forwardRef<ManuscriptEditorHandle, {
  initial: string;
  citations: CitationContext;
  showKeys: boolean;
  onChange: (text: string) => void;
  onCite: () => void;
  onCitation: (click: CitationClick) => void;
  /** More behaviour for the page, fixed when it opens, such as Claude's proposals. */
  extensions?: Extension;
  /** Where the cursor is, after each move or change. */
  onCursor?: (position: number) => void;
}>(function ManuscriptEditor({ initial, citations, showKeys, onChange, onCite, onCitation, onCursor, extensions = [] }, ref) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<EditorView | null>(null);
  const context = useRef(new Compartment());
  const numbers = useRef(new Compartment());
  const initialText = useRef(initial);
  const initialCitations = useRef(citations);
  const initialShowKeys = useRef(showKeys);
  const current = useRef(citations);
  const change = useRef(onChange);
  const cite = useRef(onCite);
  const click = useRef(onCitation);
  const moved = useRef(onCursor);
  const extra = useRef(extensions);

  useEffect(() => {
    change.current = onChange;
    cite.current = onCite;
    click.current = onCitation;
    moved.current = onCursor;
  }, [onChange, onCite, onCitation, onCursor]);

  useEffect(() => {
    if (!container.current) return;
    const view = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: initialText.current,
        extensions: [
          markdown(),
          drawSelection(),
          highlightSpecialChars(),
          history(),
          keymap.of([{ key: "Mod-Shift-c", run: () => { cite.current(); return true; } }, ...defaultKeymap, ...historyKeymap]),
          EditorView.lineWrapping,
          context.current.of(citationContext.of(initialCitations.current)),
          citationClicks.of((opened) => click.current(opened)),
          numbers.current.of(initialShowKeys.current ? [] : citationNumbers),
          headingMarks,
          checkMarks,
          extra.current,
          EditorView.contentAttributes.of({ "aria-label": "Manuscript text", "aria-multiline": "true", spellcheck: "true" }),
          EditorView.updateListener.of((update) => {
            if (update.docChanged) change.current(update.state.doc.toString());
            if (update.docChanged || update.selectionSet) moved.current?.(update.state.selection.main.head);
          }),
        ],
      }),
    });
    instance.current = view;
    return () => { view.destroy(); instance.current = null; };
  }, []);

  useEffect(() => {
    current.current = citations;
    instance.current?.dispatch({ effects: context.current.reconfigure(citationContext.of(citations)) });
  }, [citations]);

  useEffect(() => {
    instance.current?.dispatch({ effects: numbers.current.reconfigure(showKeys ? [] : citationNumbers) });
  }, [showKeys]);

  useImperativeHandle(ref, () => ({
    replace(text) {
      const view = instance.current;
      if (!view || view.state.doc.toString() === text) return;
      view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: text }, userEvent: "input.replace" });
    },
    append(text) {
      const view = instance.current;
      if (!view) return;
      const end = view.state.doc.length;
      const before = view.state.doc.toString().endsWith("\n") ? "\n" : "\n\n";
      view.dispatch({ changes: { from: end, insert: before + text + "\n" }, userEvent: "input.paste" });
    },
    cite(paper) {
      const view = instance.current;
      if (!view) return;
      const { change: edit, cursor } = citeAt(view.state.doc.toString(), view.state.selection.main.to, paper.citekey);
      const known = current.current.papers.some(({ id, citekey }) => id === paper.id && citekey === paper.citekey);
      if (!known) {
        current.current = { ...current.current, papers: [...current.current.papers.filter(({ id }) => id !== paper.id), paper] };
      }
      view.dispatch({
        ...(edit && { changes: edit }),
        selection: { anchor: cursor },
        effects: known ? [] : context.current.reconfigure(citationContext.of(current.current)),
        userEvent: "input",
        // Its own step in Undo, never joined with typing or another citation change just before.
        annotations: isolateHistory.of("full"),
        scrollIntoView: true,
      });
      view.focus();
    },
    focus() {
      instance.current?.focus();
    },
    setChecks(text, marks) {
      instance.current?.dispatch({ effects: setChecks.of({ text, marks }) });
    },
    reveal(key, sentence, start) {
      const view = instance.current;
      if (!view) return false;
      let found: { from: number; to: number } | undefined;
      view.state.field(checkMarks).marks.between(0, view.state.doc.length, (from, to, mark) => {
        if (found || mark.spec.key !== key) return;
        found = { from, to };
      });
      if (!found && sentence) {
        const text = view.state.doc.toString();
        for (let at = text.indexOf(sentence); at !== -1; at = text.indexOf(sentence, at + 1)) {
          if (!found || Math.abs(at - start) < Math.abs(found.from - start)) found = { from: at, to: at + sentence.length };
        }
      }
      if (!found) return false;
      view.dispatch({ selection: { anchor: found.from, head: found.to }, effects: EditorView.scrollIntoView(found.from, { y: "center" }) });
      view.focus();
      return true;
    },
    citeProblem() {
      const view = instance.current;
      if (!view) return "The page is not ready yet.";
      const line = view.state.doc.lineAt(view.state.selection.main.to);
      return headingMark(line.text) ? "Click in a sentence first, then cite." : null;
    },
    removeFromCitation(from, key) {
      const view = instance.current;
      if (!view) return;
      const text = view.state.doc.toString();
      const span = citationSpans(text).find((each) => each.from === from && each.keys.includes(key));
      if (span) view.dispatch({ changes: removeFromCitation(text, span, key), userEvent: "delete", annotations: isolateHistory.of("full") });
      view.focus();
    },
    view: () => instance.current,
  }), []);

  return <div className="markdown-field manuscript-field" ref={container} />;
});

export default ManuscriptEditor;
