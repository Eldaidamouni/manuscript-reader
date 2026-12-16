import { FileUp } from "lucide-react";
import { useRef, useState } from "react";
import { manuscriptLimit } from "../shared/projects";
import { wordPreviewSchema, type WordPreview } from "../shared/word-upload";
import Dialog from "./Dialog";
import { libraryRequest } from "./libraryRequest";
import { ConsentQuestion, useOwnTextConsent } from "./OwnTextConsent";
import { applyWordParts, defaultTargets, pageSections, type PageSection, type WordMode, type WordTarget } from "./wordMapping";
import "./word-upload.css";

const targetValue = (target: WordTarget) => target.to === "section" ? `section:${target.index}` : target.to;
function targetOf(value: string): WordTarget {
  if (value === "new" || value === "skip") return { to: value };
  return { to: "section", index: Number(value.slice("section:".length)) };
}

const raised = "⁰¹²³⁴⁵⁶⁷⁸⁹";

/** The start of a part's text without Markdown marks, for the preview. A raised number shows raised: "kg/m²". */
function excerpt(markdown: string) {
  const text = markdown.replace(/\^(\d+)\^/gu, (_marker, digits: string) => [...digits].map((digit) => raised[Number(digit)]).join(""))
    .replace(/^#{1,6}\s+/gmu, "").replace(/^[|+:=\- ]+$/gmu, " ").replace(/[|*_^`\\]+/gu, " ")
    .replace(/\s+/gu, " ").trim();
  return text.length > 240 ? text.slice(0, 240).replace(/\s+\S*$/u, "") + "…" : text;
}

const count = (value: number, one: string, many: string) => `${value} ${value === 1 ? one : many}`;
const names = (list: string[]) => list.length < 2 ? list.join("") : `${list.slice(0, -1).join(", ")} and ${list.at(-1)}`;

/** The headings of the page in a list, telling apart two sections of the same name. */
function sectionLabels(sections: PageSection[]) {
  return sections.map(({ heading }, index) => {
    const before = sections.slice(0, index).filter((other) => other.heading === heading).length;
    const label = heading || "Untitled section";
    return before ? `${label} (${before + 1})` : label;
  });
}

function Preview({ preview, sections, targets, setTarget, mode, setMode }: {
  preview: WordPreview;
  sections: PageSection[];
  targets: WordTarget[];
  setTarget: (index: number, target: WordTarget) => void;
  mode: WordMode;
  setMode: (mode: WordMode) => void;
}) {
  const labels = sectionLabels(sections);
  const replaced = mode === "replace"
    ? [...new Set(targets.flatMap((target) => target.to === "section" && sections[target.index]?.text.trim() ? [target.index] : []))]
    : [];
  const left = [
    preview.imageCount ? `${count(preview.imageCount, "picture is", "pictures are")} left out.` : null,
    preview.tableCount ? `${count(preview.tableCount, "table is", "tables are")} kept as text.` : null,
    preview.references.length
      ? `The file's own reference list (${count(preview.references.length, "entry", "entries")}) is left out, so Word gets one References list.`
      : null,
    preview.title ? `The title “${preview.title}” is left out.` : null,
  ].filter(Boolean);

  return (
    <>
      <ul className="word-parts" aria-label="Parts of the file">
        {preview.sections.map((part, index) => {
          const numbers = [...new Set(preview.unlinkedReferences.filter(({ section }) => section === index).flatMap(({ numbers: listed }) => listed))];
          return (
            <li key={index}>
              <div className="word-part-heading">
                <strong>{part.heading ?? "Text before the first heading"}</strong>
                <label>
                  Goes to
                  <select value={targetValue(targets[index])} onChange={(event) => setTarget(index, targetOf(event.target.value))}>
                    {labels.map((label, section) => <option key={section} value={`section:${section}`}>{label}</option>)}
                    {part.heading !== null && <option value="new">A new section</option>}
                    <option value="skip">Leave it out</option>
                  </select>
                </label>
              </div>
              <p className="word-part-text">{excerpt(part.markdown) || "No text under this heading."}</p>
              {numbers.length > 0 && (
                <p className="project-meta">
                  {numbers.length === 1
                    ? `Numbered citation ${numbers[0]} is marked as an unlinked reference and listed in Checks.`
                    : `Numbered citations ${names(numbers.map(String))} are marked as unlinked references and listed in Checks.`}
                </p>
              )}
            </li>
          );
        })}
      </ul>
      {left.map((line) => <p className="project-meta" key={line}>{line}</p>)}
      <fieldset className="word-mode">
        <legend>Under the headings</legend>
        <label><input type="radio" name="word-mode" checked={mode === "replace"} onChange={() => setMode("replace")} />Replace the text under these headings</label>
        <label><input type="radio" name="word-mode" checked={mode === "below"} onChange={() => setMode("below")} />Add below the text already there</label>
      </fieldset>
      {replaced.length > 0 && (
        <p className="word-replaced">
          {names(replaced.map((index) => labels[index]))} {replaced.length === 1 ? "has" : "have"} text now. A copy of the whole page is kept in History first.
        </p>
      )}
    </>
  );
}

/**
 * "Add from Word": the owner's .docx is converted on this Mac, each part shown with where it goes, and nothing is
 * stored until Replace or Add below. Then the page gets the new text with a copy of the old page in History, and the
 * consent question is asked once for the project.
 */
export default function WordUpload({ projectId, page, write, close }: {
  projectId: string;
  /** The text of the page now. */
  page: () => string;
  /** Saves the page, then writes the text the function makes from the saved page, keeping a copy in History. */
  write: (build: (saved: string) => string) => Promise<boolean>;
  close: () => void;
}) {
  const picker = useRef<HTMLInputElement>(null);
  const [step, setStep] = useState<"choose" | "reading" | "preview" | "writing" | "done" | "unchanged">("choose");
  const [error, setError] = useState<string | null>(null);
  const [preview, setPreview] = useState<WordPreview | null>(null);
  const [sections, setSections] = useState<PageSection[]>([]);
  const [targets, setTargets] = useState<WordTarget[]>([]);
  const [mode, setMode] = useState<WordMode>("replace");
  // Asked early, so the question is ready when the text is in the page.
  useOwnTextConsent(projectId);
  const busy = step === "reading" || step === "writing";

  async function read(file: File) {
    setStep("reading");
    setError(null);
    try {
      const form = new FormData();
      form.set("file", file);
      const found = await libraryRequest(`/api/projects/${projectId}/word-preview`, wordPreviewSchema, { method: "POST", body: form });
      const current = pageSections(page());
      setPreview(found);
      setSections(current);
      setTargets(defaultTargets(found.sections.map(({ heading }) => heading), current));
      setStep("preview");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Reader could not read the file.");
      setStep(preview ? "preview" : "choose");
    }
  }

  async function put() {
    if (!preview) return;
    setStep("writing");
    setError(null);
    try {
      const parts = preview.sections.map((part, index) => ({ ...part, target: targets[index] }));
      const changed = await write((saved) => {
        const next = applyWordParts(saved, parts, mode);
        if (next.length > manuscriptLimit) throw new Error("The page would be longer than Reader can keep. Leave some parts out.");
        return next;
      });
      setStep(changed ? "done" : "unchanged");
    } catch (failure) {
      setError(failure instanceof Error ? failure.message : "Reader could not add the text.");
      setStep("preview");
    }
  }

  const placed = targets.some((target) => target.to !== "skip");
  return (
    <Dialog title="Add from Word" close={close} busy={busy} wide>
      <div className="dialog-form word-upload">
        <input hidden type="file" accept=".docx,application/vnd.openxmlformats-officedocument.wordprocessingml.document"
          aria-label="Word file" ref={picker} onChange={(event) => {
            const file = event.target.files?.[0];
            event.target.value = "";
            if (file) void read(file);
          }} />
        {step === "done" || step === "unchanged" ? (
          <>
            {step === "done"
              ? <p role="status">Added to the page. A copy of the page from before is in History.</p>
              : <p role="status">The page already has this text, so nothing changed.</p>}
            {step === "done" && <ConsentQuestion projectId={projectId} />}
            <div className="project-actions">
              <button type="button" className="secondary-action" onClick={close}>Done</button>
            </div>
          </>
        ) : (
          <>
            <p className="help-text">
              Add your own Methods and Results. Reader converts the file on this Mac. You see each part of the file and where it goes before anything changes.
            </p>
            <div className="project-actions">
              <button type="button" className={preview ? "secondary-action" : "primary-action"} disabled={busy} onClick={() => picker.current?.click()}>
                <FileUp size={16} aria-hidden="true" />{preview ? "Choose another file" : "Choose a Word file"}
              </button>
              {step === "reading" && <span role="status">Reading the file…</span>}
            </div>
            {error && <p role="alert" className="reading-error">{error}</p>}
            {preview && (step === "preview" || step === "writing") && (
              <>
                {preview.sections.length
                  ? <Preview preview={preview} sections={sections} targets={targets} mode={mode} setMode={setMode}
                      setTarget={(index, target) => setTargets(targets.map((old, at) => at === index ? target : old))} />
                  : <p>Reader found no text in this file.</p>}
                {preview.sections.length > 0 && !placed && <p className="project-meta">Every part is left out. Choose where at least one goes.</p>}
                <div className="project-actions">
                  <button type="button" className="primary-action" disabled={busy || !placed} onClick={() => void put()}>
                    {step === "writing" ? "Adding…" : mode === "replace" ? "Replace" : "Add below"}
                  </button>
                  <button type="button" className="text-action" disabled={busy} onClick={close}>Cancel</button>
                </div>
              </>
            )}
          </>
        )}
      </div>
    </Dialog>
  );
}
