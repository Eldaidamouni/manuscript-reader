import { useMutation, useQueryClient } from "@tanstack/react-query";
import { BookMarked, FileUp, Fingerprint, PencilLine } from "lucide-react";
import { useRef, useState } from "react";
import { aiPolicySchema, paperSchema } from "../shared/library";
import type { AiPolicy, Paper } from "../shared/library";
import Dialog from "./Dialog";
import { aiPolicyLabels } from "./labels";
import { fetchReader, libraryRequest, ReaderRequestError } from "./libraryRequest";
import { navigate } from "./navigation";
import { completeNewPaper } from "./paperActions";
import { ReferenceEditor, ResolveReference, ZoteroImport } from "./References";

export const accepted = ".pdf,.docx,.doc,application/pdf,application/vnd.openxmlformats-officedocument.wordprocessingml.document";
const isWord = (file: File) => /\.docx?$/i.test(file.name);
const isPaper = (file: File) => file.type === "application/pdf" || /\.(pdf|docx?)$/i.test(file.name);

function ImportFile({ file, cancel, paper }: { file: File; cancel: () => void; paper?: Pick<Paper, "id" | "aiPolicy"> }) {
  const queryClient = useQueryClient();
  const [aiPolicy, setAiPolicy] = useState<AiPolicy>(paper?.aiPolicy ?? "local_only");
  const action = `${paper ? "Attach" : "Import"} ${isWord(file) ? "Word document" : "PDF"}`;
  const upload = useMutation({
    /** anyway: the owner read the warning that the DOIs differ and attaches the file to this paper (M75). */
    mutationFn: (anyway: boolean = false) => {
      const form = new FormData();
      form.set("file", file);
      form.set("aiPolicy", aiPolicy);
      if (paper) form.set("paperId", paper.id);
      if (paper && anyway) form.set("allowOtherDoi", "1");
      return libraryRequest("/api/papers/import", paperSchema, { method: "POST", body: form });
    },
    onSuccess: async (saved) => {
      await queryClient.invalidateQueries({ queryKey: ["papers"] });
      queryClient.setQueryData(["paper", saved.id], saved);
      // A project's evidence table and coverage line show which papers have a PDF.
      if (paper) void queryClient.invalidateQueries({ queryKey: ["evidence"] });
      cancel();
      void completeNewPaper(queryClient, saved);
      if (!paper) navigate(`/paper/${saved.id}`);
    },
  });

  return (
    <Dialog title={action} close={cancel} busy={upload.isPending}>
      <form className="dialog-form" onSubmit={(event) => { event.preventDefault(); if (!upload.isPending) upload.mutate(false); }}>
        <p className="import-filename">{file.name}</p>
        {isWord(file) && (
          <p className="help-text">Reader makes a PDF copy on this computer so you can highlight it. Pages may break differently than in Word.
            Tracked changes appear as accepted, and comments are left out.</p>
        )}
        <label className="form-field">
          AI access
          <select aria-describedby="policy-help" disabled={upload.isPending} value={aiPolicy}
            onChange={(event) => setAiPolicy(aiPolicySchema.parse(event.target.value))}>
            {aiPolicySchema.options.map((value) => <option value={value} key={value}>{aiPolicyLabels[value]}</option>)}
          </select>
        </label>
        <p id="policy-help" className="help-text">Keep confidential papers, such as manuscripts under review, local or disabled.
          Asking Claude about this paper needs “Cloud or local”.</p>
        {upload.isError && <p role="alert" className="reading-error">{upload.error.message}</p>}
        {paper && upload.error instanceof ReaderRequestError && upload.error.code === "doi_differs" && (
          <button type="button" className="secondary-action" disabled={upload.isPending} onClick={() => upload.mutate(true)}>Attach anyway</button>
        )}
        <div className="dialog-actions">
          <button type="button" className="secondary-action" disabled={upload.isPending} onClick={cancel}>Cancel</button>
          <button type="submit" className="primary-action" disabled={upload.isPending}>
            {upload.isPending ? (paper ? "Attaching…" : "Importing…") : action}
          </button>
        </div>
      </form>
    </Dialog>
  );
}

/** Sort chosen files into those Reader can import and an explanation of the rest. */
export function paperFiles(files: FileList | File[]) {
  const all = [...files];
  const accepted = all.filter(isPaper);
  const skipped = all.length - accepted.length;
  return {
    accepted,
    error: !skipped ? "" : accepted.length ? `${skipped} ${skipped === 1 ? "file was" : "files were"} skipped. Reader imports PDF and Word files.`
      : "Choose PDF or Word files.",
  };
}

type FileResult = { state: "waiting" | "working" | "added" | "completed" | "known" | "failed"; message?: string; paper?: Paper };
const resultLabels = { waiting: "Waiting", working: "Importing…", added: "Added", completed: "PDF added", known: "Already in your library", failed: "Not imported" };

/** Import files one by one. With a project, they are matched to its articles that have no PDF yet. */
export function ImportFiles({ files, close, note, project }: {
  files: File[]; close: () => void; note: string; project?: { id: string; papers: Paper[] };
}) {
  const queryClient = useQueryClient();
  const [aiPolicy, setAiPolicy] = useState<AiPolicy>("local_only");
  const [results, setResults] = useState<FileResult[]>(() => files.map(() => ({ state: "waiting" })));
  const [phase, setPhase] = useState<"ready" | "running" | "done">("ready");

  async function run() {
    setPhase("running");
    // One at a time keeps the order and avoids starting many Word conversions together.
    for (const [index, file] of files.entries()) {
      const set = (result: FileResult) => setResults((previous) => previous.map((known, at) => at === index ? result : known));
      set({ state: "working" });
      try {
        const form = new FormData();
        form.set("file", file);
        // An article of the project keeps the AI access it already has.
        if (!project) form.set("aiPolicy", aiPolicy);
        const response = await fetchReader("/api/papers/import", { method: "POST", body: form });
        const body: unknown = await response.json().catch(() => null);
        if (!response.ok) throw new Error((body as { error?: string } | null)?.error ?? "Reader could not import this file.");
        const paper = paperSchema.parse(body);
        const created = response.status === 201;
        const completed = !created && response.headers.get("X-Reader-File-Added") === "1";
        const stranger = project && !project.papers.some(({ id }) => id === paper.id);
        set({
          state: created ? "added" : completed ? "completed" : "known", paper,
          message: stranger ? `${created ? "Added to your library, but it" : "This"} doesn’t match an article in this project` : undefined,
        });
        queryClient.setQueryData(["paper", paper.id], paper);
        void queryClient.invalidateQueries({ queryKey: ["papers"] });
        if (response.status === 201) await completeNewPaper(queryClient, paper);
      } catch (error) {
        set({ state: "failed", message: error instanceof Error ? error.message : undefined });
      }
    }
    setPhase("done");
    if (project) void queryClient.invalidateQueries({ queryKey: ["project", project.id] });
  }

  const added = results.filter(({ state }) => state === "added" || state === "completed").length;
  const things = project ? "PDFs" : "papers";
  const all = files.length === 1 ? (project ? "1 PDF" : "1 paper") : `${files.length} ${things}`;
  return (
    <Dialog title={phase === "done" ? `${added} of ${all} added` : `${project ? "Add" : "Import"} ${all}`} close={close} busy={phase === "running"} wide>
      <div className="dialog-form">
        {note && <p className="help-text">{note}</p>}
        {project && phase === "ready" && <p className="help-text">Reader matches each file to its article by DOI, then by title and year.</p>}
        {!project && phase === "ready" && (
          <>
            <label className="form-field">
              AI access for all of them
              <select value={aiPolicy} onChange={(event) => setAiPolicy(aiPolicySchema.parse(event.target.value))}>
                {aiPolicySchema.options.map((value) => <option value={value} key={value}>{aiPolicyLabels[value]}</option>)}
              </select>
            </label>
            <p className="help-text">You can change this for each paper later. Asking Claude about a paper needs “Cloud or local”.</p>
          </>
        )}
        <ul className="import-list" aria-label="Files">
          {files.map((file, index) => {
            const { state, message, paper } = results[index];
            return (
              <li key={`${index}-${file.name}`} data-state={state}>
                <span>{paper ? <a href={`/paper/${paper.id}`} onClick={close}>{paper.title}</a> : file.name}</span>
                <small>{message ?? (phase === "ready" ? "" : resultLabels[state])}</small>
              </li>
            );
          })}
        </ul>
        <div className="dialog-actions">
          {phase === "ready" && <button type="button" className="secondary-action" onClick={close}>Cancel</button>}
          {phase === "done"
            ? <button type="button" className="primary-action" onClick={close}>Done</button>
            : <button type="button" className="primary-action" disabled={phase === "running"} onClick={() => void run()}>
                {phase === "running" ? `${project ? "Adding" : "Importing"} ${Math.min(files.length, results.filter(({ state }) => state !== "waiting").length)} of ${files.length}…` : `${project ? "Add" : "Import"} ${all}`}
              </button>}
        </div>
      </div>
    </Dialog>
  );
}

type Step = "choose" | "lookup" | "manual" | "zotero";

export default function AddPaper({ close, initialFiles = [], initialError = "" }: {
  close: () => void;
  initialFiles?: File[];
  initialError?: string;
}) {
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [chosen, setChosen] = useState(initialFiles);
  const [step, setStep] = useState<Step>("choose");
  const [error, setError] = useState(initialError);

  function choose(files: FileList | null) {
    if (!files?.length) return;
    const { accepted, error } = paperFiles(files);
    setError(error);
    setChosen(accepted);
  }
  function added(paper: Paper) {
    queryClient.setQueryData(["paper", paper.id], paper);
    void queryClient.invalidateQueries({ queryKey: ["papers"] });
    void completeNewPaper(queryClient, paper);
    close();
    navigate(`/paper/${paper.id}`);
  }

  if (chosen.length === 1) return <ImportFile file={chosen[0]} cancel={close} />;
  if (chosen.length) return <ImportFiles files={chosen} close={close} note={error} />;
  const titles = { choose: "Add paper", lookup: "Look up a paper", manual: "Enter paper details", zotero: "Import from Zotero" };
  return (
    <Dialog title={titles[step]} close={close} wide={step === "manual"} key={step}>
      {step === "choose" && (
        <>
          <input hidden multiple type="file" accept={accepted} aria-label="PDF or Word file" ref={picker}
            onChange={(event) => { choose(event.target.files); event.target.value = ""; }} />
          <button type="button" className="drop-zone" onClick={() => picker.current?.click()}
            onDragOver={(event) => event.preventDefault()}
            onDrop={(event) => { event.preventDefault(); event.stopPropagation(); choose(event.dataTransfer.files); }}>
            <FileUp size={26} aria-hidden="true" />
            <strong>Choose PDF or Word files</strong>
            <span>or drop them here</span>
          </button>
          {error && <p role="alert" className="reading-error">{error}</p>}
          <div className="choice-list">
            <button type="button" onClick={() => setStep("lookup")}><Fingerprint size={18} aria-hidden="true" />Look up a DOI or PMID</button>
            <button type="button" onClick={() => setStep("manual")}><PencilLine size={18} aria-hidden="true" />Enter details yourself</button>
            <button type="button" onClick={() => setStep("zotero")}><BookMarked size={18} aria-hidden="true" />Import from Zotero</button>
          </div>
          <p className="help-text">Don’t import files with patient-level data.</p>
        </>
      )}
      {step === "lookup" && <ResolveReference resolved={added} />}
      {step === "manual" && <ReferenceEditor done={added} close={() => setStep("choose")} />}
      {step === "zotero" && <ZoteroImport />}
    </Dialog>
  );
}

export function AttachPdf({ paper }: { paper: Paper }) {
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  return (
    <div className="empty-state">
      <FileUp size={28} aria-hidden="true" />
      <h2>No document attached</h2>
      <p>Attach a PDF or Word file to read and highlight this paper.</p>
      <input hidden type="file" accept={accepted} aria-label="PDF or Word file" ref={picker} onChange={(event) => {
        const candidate = event.target.files?.[0];
        event.target.value = "";
        if (!candidate) return;
        setError(isPaper(candidate) ? "" : "Choose a PDF or Word file.");
        if (isPaper(candidate)) setFile(candidate);
      }} />
      <button type="button" className="primary-action" onClick={() => picker.current?.click()}>Attach file</button>
      {error && <p role="alert" className="reading-error">{error}</p>}
      {file && <ImportFile file={file} paper={paper} cancel={() => setFile(null)} />}
    </div>
  );
}

/**
 * Add a PDF to one paper from a list: click to choose a file, or drop it on the button.
 * Only a drop on the button counts, so a near miss never reaches the general import, which would ask for AI access again.
 */
export function AddPdfButton({ paper, label }: { paper: Pick<Paper, "id" | "aiPolicy">; label: string }) {
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [error, setError] = useState("");
  function take(candidate: File | undefined) {
    if (!candidate) return;
    setError(isPaper(candidate) ? "" : "Choose a PDF or Word file.");
    if (isPaper(candidate)) setFile(candidate);
  }
  return (
    <>
      <input hidden type="file" accept={accepted} aria-label={`PDF or Word file for ${label}`} ref={picker} onChange={(event) => {
        take(event.target.files?.[0]);
        event.target.value = "";
      }} />
      <button type="button" className="text-action" title="Choose a file, or drop it here" onClick={() => picker.current?.click()}
        onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
        onDrop={(event) => { event.preventDefault(); event.stopPropagation(); take(event.dataTransfer.files[0]); }}>
        Add PDF
      </button>
      {error && <span role="alert" className="reading-error">{error}</span>}
      {file && <ImportFile file={file} paper={paper} cancel={() => setFile(null)} />}
    </>
  );
}
