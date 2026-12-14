import { defaultKeymap, history, historyKeymap } from "@codemirror/commands";
import { markdown } from "@codemirror/lang-markdown";
import { Annotation, Compartment, EditorState, Transaction } from "@codemirror/state";
import { EditorView, drawSelection, highlightSpecialChars, keymap, placeholder as emptyText } from "@codemirror/view";
import { useEffect, useRef } from "react";

const externalValue = Annotation.define<boolean>();

export default function MarkdownEditor({ value, onChange, disabled, label = "Note text", placeholder = "", autoFocus = true }: {
  value: string;
  onChange: (value: string) => void;
  disabled: boolean;
  label?: string;
  placeholder?: string;
  autoFocus?: boolean;
}) {
  const container = useRef<HTMLDivElement>(null);
  const instance = useRef<EditorView | null>(null);
  const editability = useRef(new Compartment());
  const initialValue = useRef(value);
  const change = useRef(onChange);

  useEffect(() => { change.current = onChange; }, [onChange]);

  useEffect(() => {
    if (!container.current) return;
    const view = new EditorView({
      parent: container.current,
      state: EditorState.create({
        doc: initialValue.current,
        // Writing goes on where the text ends.
        selection: { anchor: autoFocus ? initialValue.current.length : 0 },
        extensions: [
          markdown(),
          drawSelection(),
          highlightSpecialChars(),
          history(),
          keymap.of([
            { key: "Mod-Enter", run: () => {
              container.current?.closest("form")?.requestSubmit();
              return true;
            } },
            ...defaultKeymap,
            ...historyKeymap,
          ]),
          EditorView.lineWrapping,
          placeholder ? emptyText(placeholder) : [],
          EditorView.contentAttributes.of({ "aria-label": label, "aria-multiline": "true" }),
          editability.current.of(EditorView.editable.of(true)),
          EditorView.updateListener.of((update) => {
            if (update.docChanged && !update.transactions.every((transaction) => transaction.annotation(externalValue))) {
              change.current(update.state.doc.toString());
            }
          }),
        ],
      }),
    });
    instance.current = view;
    if (autoFocus) view.focus();
    return () => { view.destroy(); instance.current = null; };
  }, [autoFocus, label, placeholder]);

  useEffect(() => {
    const view = instance.current;
    if (!view || view.state.doc.toString() === value) return;
    view.dispatch({
      changes: { from: 0, to: view.state.doc.length, insert: value },
      annotations: [externalValue.of(true), Transaction.addToHistory.of(false)],
    });
  }, [value]);

  useEffect(() => {
    instance.current?.dispatch({ effects: editability.current.reconfigure(EditorView.editable.of(!disabled)) });
  }, [disabled]);

  return <div className="markdown-field" ref={container} />;
}
