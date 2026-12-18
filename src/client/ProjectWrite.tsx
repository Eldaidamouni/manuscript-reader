import { useQueryClient } from "@tanstack/react-query";
import { FileUp, History, Maximize2, Minimize2, NotebookPen, Quote, Sparkles, X } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from "react";
import { useFullscreen } from "./useFullscreen";
import { styleLook } from "../shared/citations";
import {
  manuscriptSchema, type Manuscript, type ManuscriptCheckKind, type ManuscriptIssue, type ProjectDetails, type StudySentence,
} from "../shared/projects";
import type { CitationClick, CitationContext, CitedPaper } from "./citationExtension";
import { CitationPopover, CitePicker } from "./CitationTools";
import { takeDraftRequest } from "./draftRequests";
import { fetchReader, libraryJson, libraryRequest } from "./libraryRequest";
import { createAssist, type Assist } from "./manuscriptAssist";
import ManuscriptEditor, { type ManuscriptEditorHandle } from "./ManuscriptEditor";
import { checkGroups, flipFor, pageMarks, studyGroups } from "./manuscriptChecks";
import ManuscriptHistory from "./ManuscriptHistory";
import { citedSentenceAt, type CitedSentence } from "./citedSentence";
import { leftoverDrafts } from "./manuscriptMarks";
import { createManuscriptSaver, type LocalCopy, type ManuscriptSaver, type SaveAnswer } from "./manuscriptSaver";
import ProjectNotes from "./ProjectNotes";
import ProjectReferences, { useProjectReferences } from "./ProjectReferences";
import StrongerEvidence from "./StrongerEvidence";
import { readUnsaved, writeUnsaved } from "./unsaved";
import WordUpload from "./WordUpload";

/**
 * One save queue per project for as long as this window is open, so a save still under way when the owner switches
 * tabs finishes, and Export can wait for it.
 */
const savers = new Map<string, ManuscriptSaver>();

/** Save what is typed in a project's manuscript now. True when nothing is left unsaved. */
export function flushManuscript(projectId: string) {
  return savers.get(projectId)?.flush() ?? Promise.resolve(true);
}

/** The checks on the saved page that are not yet marked "I checked this". */
export function openChecks(projectId: string) {
  return savers.get(projectId)?.state().manuscript.issues.filter(({ dismissed }) => !dismissed).length;
}

const localKey = (projectId: string) => `manuscript:${projectId}`;

function saverFor(projectId: string, manuscript: Manuscript) {
  const api = `/api/projects/${projectId}/manuscript`;
  const saver = createManuscriptSaver({
    manuscript,
    async send(body): Promise<SaveAnswer> {
      const response = await fetchReader(api, libraryJson("PUT", body));
      const data: unknown = await response.json().catch(() => undefined);
      if (response.ok) {
        const parsed = manuscriptSchema.safeParse(data);
        return parsed.success ? { ok: true, manuscript: parsed.data } : { ok: false, status: 0, error: "Reader received an unexpected response." };
      }
      const error = typeof data === "object" && data !== null && "error" in data && typeof data.error === "string" ? data.error : "Reader could not save the page.";
      return { ok: false, status: response.status, error };
    },
    load: () => libraryRequest(api, manuscriptSchema),
    local: {
      read: () => readUnsaved<LocalCopy>(localKey(projectId)),
      write: (copy) => writeUnsaved(localKey(projectId), copy),
    },
  });
  savers.set(projectId, saver);
  return saver;
}

const statusText = { saved: "Saved", waiting: "Saving…", saving: "Saving…", conflict: "Not saved", failed: "Not saved" };

/** What the Checks list asks of the page: take the cursor to a sentence, or store a choice and read the checks again. */
interface CheckActions {
  reveal: (group: { key: string; sentence: string; start: number }) => void;
  choose: (hash: string, choice: { method: "PUT"; kind: ManuscriptCheckKind } | { method: "DELETE" }) => void;
  busy: boolean;
}

function GoTo({ group, actions }: { group: { key: string; sentence: string; start: number }; actions: CheckActions }) {
  return (
    <button type="button" className="issue-sentence" aria-label={`Go to “${group.sentence}”`} onClick={() => actions.reveal(group)}>
      “{group.sentence}”
    </button>
  );
}

function Flip({ about, override, sentenceHash, actions }: { about: ManuscriptIssue["about"]; override: StudySentence["override"]; sentenceHash: string; actions: CheckActions }) {
  const flip = flipFor(about, override);
  if (!flip) return null;
  return (
    <button type="button" className="text-action issue-flip" disabled={actions.busy}
      title={flip.label === "About my study" ? "Your own study: no citation needed, and its numbers must be in your Methods or Results." : "Other papers: it needs a citation, and its numbers must be in the papers it cites."}
      onClick={() => actions.choose(sentenceHash, flip.method === "PUT" ? { method: "PUT", kind: flip.kind } : { method: "DELETE" })}>
      {flip.label}
    </button>
  );
}

/**
 * The checks on the saved page (M56). Each sentence with warnings once, as a quote that takes the cursor to it; under it
 * each warning with "I checked this", and in sections about other papers the other reading of the sentence. Warnings
 * marked as checked can be shown and brought back.
 */
function Checks({ manuscript, actions }: { manuscript: Manuscript; actions: CheckActions }) {
  const [showChecked, setShowChecked] = useState(false);
  const { open, checked } = useMemo(() => checkGroups(manuscript), [manuscript]);
  if (!open.length && !checked.length) return null;
  const hidden = checked.reduce((count, { warnings }) => count + warnings.length, 0);
  return (
    <section className="project-issues manuscript-checks" aria-label="Checks">
      <h2>Checks</h2>
      {open.length > 0 && (
        <ul aria-label="Manuscript checks">
          {open.map((group) => (
            <li key={group.key}>
              <GoTo group={group} actions={actions} />
              {group.warnings.map(({ hash, message }) => (
                <div key={hash} className="issue-warning">
                  <span className="issue-message">{message}</span>
                  <button type="button" className="text-action" disabled={actions.busy}
                    onClick={() => actions.choose(hash, { method: "PUT", kind: "checked" })}>I checked this</button>
                </div>
              ))}
              <Flip about={group.about} override={group.override} sentenceHash={group.sentenceHash} actions={actions} />
            </li>
          ))}
        </ul>
      )}
      {hidden > 0 && (
        <p className="manuscript-checked">
          <span>{hidden === 1 ? "1 checked warning hidden." : `${hidden} checked warnings hidden.`}</span>{" "}
          <button type="button" className="text-action" aria-expanded={showChecked} onClick={() => setShowChecked(!showChecked)}>
            {showChecked ? "Hide checked warnings" : "Show checked warnings"}
          </button>
        </p>
      )}
      {hidden > 0 && showChecked && (
        <ul aria-label="Checked warnings" className="manuscript-checked-list">
          {checked.map((group) => (
            <li key={group.key}>
              <GoTo group={group} actions={actions} />
              {group.warnings.map(({ hash, message }) => (
                <div key={hash} className="issue-warning">
                  <span className="issue-message">{message}</span>
                  <button type="button" className="text-action" disabled={actions.busy}
                    onClick={() => actions.choose(hash, { method: "DELETE" })}>Bring back</button>
                </div>
              ))}
            </li>
          ))}
        </ul>
      )}
    </section>
  );
}

/**
 * Sentences in Introduction or Discussion read as about the author's study (tinted in the page), and those the author
 * marked as about other papers, so either choice can be taken back after its warning has gone. Not a warning, so not
 * in the amber Checks.
 */
function StudySentences({ manuscript, actions }: { manuscript: Manuscript; actions: CheckActions }) {
  const sentences = useMemo(() => studyGroups(manuscript), [manuscript]);
  const study = sentences.filter(({ about }) => about === "study");
  const papers = sentences.filter(({ about }) => about === "papers");
  if (!sentences.length) return null;
  return (
    <section className="manuscript-study" aria-label="About your study">
      {study.length > 0 && (
        <>
          <h2>Sentences about your study</h2>
          <p>Tinted in the page. They need no citation, and their numbers must be in your Methods or Results.</p>
          <ul aria-label="Sentences about your study">
            {study.map((sentence) => (
              <li key={sentence.key}>
                <GoTo group={sentence} actions={actions} />
                <Flip about="study" override={sentence.override} sentenceHash={sentence.sentenceHash} actions={actions} />
              </li>
            ))}
          </ul>
        </>
      )}
      {papers.length > 0 && (
        <>
          <h2>Marked as about other papers</h2>
          <p>Reader read these as about your study; you chose other papers, so they need a citation.</p>
          <ul aria-label="Marked as about other papers">
            {papers.map((sentence) => (
              <li key={sentence.key}>
                <GoTo group={sentence} actions={actions} />
                <Flip about="papers" override={sentence.override} sentenceHash={sentence.sentenceHash} actions={actions} />
              </li>
            ))}
          </ul>
        </>
      )}
    </section>
  );
}

function LeftoverOffer({ project, add }: { project: ProjectDetails; add: (text: string) => void }) {
  const key = `drafts:${project.id}`;
  const [entries, setEntries] = useState(() => leftoverDrafts(readUnsaved<Record<string, string>>(key), project.nodes));
  if (!entries.length) return null;
  const done = () => {
    writeUnsaved(key, null);
    setEntries([]);
  };
  return (
    <section className="manuscript-notice" aria-label="Unsaved text from the old outline">
      <p><strong>Unsaved text from the old outline.</strong> You typed this in the outline and it was never saved. It is not in the page yet.</p>
      <ul>
        {entries.map(({ nodeId, title, text }) => <li key={nodeId}><span className="project-meta">{title}</span><p>{text}</p></li>)}
      </ul>
      <div className="project-actions">
        <button type="button" className="secondary-action" onClick={() => { add(entries.map(({ text }) => text.trim()).join("\n\n")); done(); }}>
          Add to the end of the page
        </button>
        <button type="button" className="text-action" onClick={done}>Discard</button>
      </div>
    </section>
  );
}

/** Full screen for writing (M71): the page and its tools, with the notes one click away. */
type WritingScreen = { on: boolean; enter: () => void; leave: () => void; notes: boolean; toggleNotes: () => void };

function Page({ project, saver, onSave, findEvidence, assist, screen }: {
  project: ProjectDetails;
  saver: ManuscriptSaver;
  onSave: (project: ProjectDetails) => void;
  findEvidence: (claim: CitedSentence) => void;
  assist: Assist;
  screen: WritingScreen;
}) {
  const queryClient = useQueryClient();
  const state = useSyncExternalStore(saver.subscribe, saver.state);
  const editor = useRef<ManuscriptEditorHandle>(null);
  const [historyOpen, setHistoryOpen] = useState(false);
  const [wordOpen, setWordOpen] = useState(false);
  const [choosing, setChoosing] = useState(false);
  const [problem, setProblem] = useState<string | null>(null);
  // The editor starts with the text it had, so coming back to Write keeps what was typed.
  const [initial] = useState(() => saver.state().text);
  const [citing, setCiting] = useState(false);
  const [showKeys, setShowKeys] = useState(false);
  const [opened, setOpened] = useState<CitationClick | null>(null);
  // The keys of the project's papers in Recently deleted come with the References list.
  const references = useProjectReferences(project, state.manuscript.version);
  const deletedList = (references.data?.entries ?? []).flatMap(({ citekey, deleted, paperId }) => deleted && paperId ? [`${citekey} ${paperId}`] : []).join("\n");
  const deleted = useMemo(() => new Map(deletedList ? deletedList.split("\n").map((line) => line.split(" ") as [string, string]) : []), [deletedList]);
  const citations = useMemo<CitationContext>(() => ({
    look: styleLook[project.cslStyle],
    papers: project.papers.map(({ id, title, citekey, authors, year }) => ({ id, title, citekey, authors, year })),
    deleted,
  }), [project.cslStyle, project.papers, deleted]);
  const onChange = useCallback((text: string) => {
    // A change to the text moves the citations, so their choices close.
    setOpened(null);
    setProblem(null);
    saver.change(text);
  }, [saver]);
  const onCite = useCallback(() => {
    const refused = editor.current?.citeProblem() ?? null;
    setProblem(refused);
    if (!refused) setCiting(true);
  }, []);
  // The page is out of reach while the Cite dialog is open, so the citation goes in once the dialog has closed.
  const chosen = useRef<(CitedPaper & { citekey: string }) | null>(null);
  const wasCiting = useRef(false);
  useEffect(() => {
    if (citing) {
      wasCiting.current = true;
      return;
    }
    if (!wasCiting.current) return;
    wasCiting.current = false;
    const paper = chosen.current;
    chosen.current = null;
    if (paper) editor.current?.cite(paper);
    else editor.current?.focus();
  }, [citing]);
  const closeCitation = useCallback(() => setOpened(null), []);

  // The underlines and tints follow each saved page; the editor takes them only while it holds that page's text.
  const marks = useMemo(() => pageMarks(state.manuscript), [state.manuscript]);
  useEffect(() => {
    editor.current?.setChecks(state.manuscript.markdown, marks);
  }, [state.manuscript.markdown, marks]);

  const [deciding, setDeciding] = useState(false);
  const checkActions = useMemo<CheckActions>(() => ({
    busy: deciding,
    reveal({ key, sentence, start }) {
      setProblem(editor.current?.reveal(key, sentence, start) === false ? "This sentence is no longer in the page." : null);
    },
    choose(hash, choice) {
      setDeciding(true);
      setProblem(null);
      void (async () => {
        try {
          // The choice is about the saved sentence, so the page is saved first and the checks read for that version.
          if (!(await saver.flush())) throw new Error("Your latest changes are not saved yet, so nothing was changed. See the message above the page.");
          const address = `/api/projects/${project.id}/manuscript/checks/${hash}`;
          const response = await fetchReader(address, choice.method === "PUT" ? libraryJson("PUT", { kind: choice.kind }) : { method: "DELETE" });
          if (!response.ok) throw new Error("Reader could not keep your choice. Try again.");
          saver.refresh(await libraryRequest(`/api/projects/${project.id}/manuscript`, manuscriptSchema));
        } catch (error) {
          setProblem(error instanceof Error ? error.message : "Reader could not keep your choice. Try again.");
        } finally {
          setDeciding(false);
        }
      })();
    },
  }), [deciding, project.id, saver]);
  // The sentence at the cursor, when it cites a paper: "Find stronger evidence" looks for stronger studies for it.
  const [cursor, setCursor] = useState<number | null>(null);
  const claim = useMemo(() => cursor === null ? null : citedSentenceAt(state.text, cursor, project.papers), [state.text, cursor, project.papers]);
  const assistState = useSyncExternalStore(assist.subscribe, assist.state);

  // Claude in the page (M57). A yes given on another screen ("Draft a paragraph from this note?") starts here.
  useEffect(() => {
    const view = editor.current?.view();
    if (!view) return;
    assist.attach(view, saver);
    const request = takeDraftRequest(project.id);
    if (request?.kind === "note") {
      assist.tick("note", request.noteId, true);
      assist.draft({ section: request.section, noteIds: [request.noteId], paperIds: [] });
    } else if (request?.kind === "answer") assist.answer(request.answerId);
    return () => assist.detach(view);
  }, [assist, saver, project.id]);

  // Leaving Write, or the window, saves at once.
  useEffect(() => {
    const leave = () => { void saver.flush(); };
    const hidden = () => { if (document.visibilityState === "hidden") leave(); };
    window.addEventListener("pagehide", leave);
    document.addEventListener("visibilitychange", hidden);
    return () => {
      window.removeEventListener("pagehide", leave);
      document.removeEventListener("visibilitychange", hidden);
      leave();
    };
  }, [saver]);

  async function choose(action: () => Promise<unknown>) {
    setChoosing(true);
    setProblem(null);
    try {
      await action();
    } catch (error) {
      setProblem(error instanceof Error ? error.message : "Reader could not complete the request.");
    } finally {
      setChoosing(false);
    }
  }

  async function restore(versionId: string) {
    if (!(await saver.flush())) throw new Error("Your latest changes are not saved yet, so nothing was restored. Close History and see the message above the page.");
    const restored = await libraryRequest(`/api/projects/${project.id}/manuscript/restore`, manuscriptSchema,
      libraryJson("POST", { versionId, expectedVersion: saver.state().manuscript.version }));
    saver.adopt(restored);
    editor.current?.replace(restored.markdown);
    void queryClient.invalidateQueries({ queryKey: ["manuscript-versions", project.id] });
    setHistoryOpen(false);
  }

  /**
   * Add from Word (M58): save the page first, then write the new text with a copy of the old page in History.
   * False when the text would not change. A page changed in another window gets nothing.
   */
  async function addFromWord(build: (saved: string) => string) {
    if (!(await saver.flush())) throw new Error("Your latest changes are not saved yet, so nothing was added. Close this and see the message above the page.");
    const saved = saver.state().manuscript;
    const markdown = build(saved.markdown);
    if (markdown === saved.markdown) return false;
    const api = `/api/projects/${project.id}/manuscript`;
    const response = await fetchReader(api, libraryJson("PUT", { markdown, expectedVersion: saved.version, snapshot: "before-upload" }));
    if (response.status === 409) throw new Error("The page was changed in another window, so nothing was added. Reload the page, then add the file again.");
    const parsed = manuscriptSchema.safeParse(await response.json().catch(() => undefined));
    if (!response.ok || !parsed.success) throw new Error("Reader could not add the text. Nothing was changed.");
    saver.adopt(parsed.data);
    // One change in the editor, so Undo takes it back.
    editor.current?.replace(parsed.data.markdown);
    void queryClient.invalidateQueries({ queryKey: ["manuscript-versions", project.id] });
    return true;
  }

  return (
    <div className="manuscript-page">
      <div className="manuscript-bar">
        <span className="manuscript-status" role="status" data-status={state.status}>{statusText[state.status]}</span>
        <button type="button" className="secondary-action" onClick={() => setWordOpen(true)}><FileUp size={16} aria-hidden="true" />Add from Word</button>
        <label className="manuscript-keys">
          <input type="checkbox" checked={showKeys} onChange={(event) => setShowKeys(event.target.checked)} />Show citation keys
        </label>
        <button type="button" className="secondary-action" title="Cite a paper of this project (⌘⇧C)" onClick={onCite}>
          <Quote size={16} aria-hidden="true" />Cite
        </button>
        <button type="button" className="secondary-action" disabled={!claim}
          title={claim ? "Look for stronger studies for the sentence at the cursor" : "Put the cursor in a sentence that cites a paper"}
          onClick={() => { if (claim) findEvidence(claim); }}>Find stronger evidence</button>
        <button type="button" className="secondary-action" disabled={!assistState.selection} title="Select text first (⌘J)"
          onMouseDown={(event) => event.preventDefault()} onClick={() => assist.revise()}><Sparkles size={16} aria-hidden="true" />Revise with Claude</button>
        <button type="button" className="secondary-action" onClick={() => setHistoryOpen(true)}><History size={16} aria-hidden="true" />History</button>
        {screen.on && (
          <button type="button" className="secondary-action" aria-pressed={screen.notes} onClick={screen.toggleNotes}>
            <NotebookPen size={16} aria-hidden="true" />Notes
          </button>
        )}
        {screen.on
          ? <button type="button" className="secondary-action" title="Esc" onClick={screen.leave}><Minimize2 size={16} aria-hidden="true" />Leave full screen</button>
          : <button type="button" className="secondary-action" onClick={screen.enter}><Maximize2 size={16} aria-hidden="true" />Full screen</button>}
      </div>
      {state.status === "conflict" && (
        <div className="manuscript-alert" role="alert">
          <p><strong>Changed elsewhere.</strong> This page was saved in another window after you started typing here. Reload shows the saved page and drops what you typed here. Keep mine saves your text and keeps the other in History.</p>
          <div className="project-actions">
            <button type="button" className="secondary-action" disabled={choosing}
              onClick={() => void choose(async () => editor.current?.replace(await saver.reload()))}>Reload</button>
            <button type="button" className="primary-action" disabled={choosing} onClick={() => void choose(() => saver.keepMine())}>Keep mine</button>
          </div>
        </div>
      )}
      {state.status === "failed" && (
        <div className="manuscript-alert" role="alert">
          <p><strong>Not saved.</strong> {state.error} Your text stays in this browser until it is saved.</p>
          <div className="project-actions">
            <button type="button" className="secondary-action" onClick={() => void saver.flush()}>Try again</button>
          </div>
        </div>
      )}
      {problem && <p className="reading-error" role="alert">{problem}</p>}
      <LeftoverOffer project={project} add={(text) => editor.current?.append(text)} />
      <section className="manuscript-sheet" aria-label="Manuscript">
        <ManuscriptEditor ref={editor} initial={initial} citations={citations} showKeys={showKeys}
          onChange={onChange} onCite={onCite} onCitation={setOpened} onCursor={setCursor}
          extensions={assist.extension} />
      </section>
      {citing && <CitePicker project={project} close={() => setCiting(false)} cite={(paper) => {
        chosen.current = paper;
        // The project keeps the paper's new key, so the number stays when the project is drawn again.
        if (project.papers.some(({ id, citekey }) => id === paper.id && citekey !== paper.citekey)) {
          onSave({ ...project, papers: project.papers.map((each) => each.id === paper.id ? { ...each, citekey: paper.citekey } : each) });
        }
      }} />}
      {opened && (
        <CitationPopover project={project} click={opened} deleted={deleted} onSave={onSave} close={closeCitation}
          remove={(key) => editor.current?.removeFromCitation(opened.span.from, key)} />
      )}
      <Checks manuscript={state.manuscript} actions={checkActions} />
      <StudySentences manuscript={state.manuscript} actions={checkActions} />
      <ProjectReferences project={project} version={state.manuscript.version} />
      {historyOpen && <ManuscriptHistory project={project} close={() => setHistoryOpen(false)} restore={restore} />}
      {wordOpen && <WordUpload projectId={project.id} page={() => saver.state().text} write={addFromWord} close={() => setWordOpen(false)} />}
    </div>
  );
}

/**
 * The Write tab: the project's one manuscript as a page that saves itself. Headings show without "##", citations as
 * chips, and History keeps whole-page copies. The project's notes stay beside the page to read.
 */
export default function ProjectWrite({ project, onSave }: { project: ProjectDetails; onSave: (project: ProjectDetails) => void }) {
  const [saver, setSaver] = useState<ManuscriptSaver | null>(() => {
    const existing = savers.get(project.id);
    // A queue with nothing left to save starts again from the server, so the page shows changes made elsewhere.
    if (existing && existing.state().status === "saved") savers.delete(project.id);
    return savers.get(project.id) ?? null;
  });
  const [error, setError] = useState<string | null>(null);
  const [attempt, setAttempt] = useState(0);
  const [evidenceFor, setEvidenceFor] = useState<CitedSentence | null>(null);
  const queryClient = useQueryClient();
  const papers = useRef(project.papers);
  useEffect(() => { papers.current = project.papers; }, [project.papers]);
  // Claude's citation keys are given out when it drafts, so the page asks for the project again to name them.
  const [assist] = useState(() => createAssist(project.id, {
    papers: () => papers.current,
    keysChanged: () => void queryClient.invalidateQueries({ queryKey: ["project", project.id] }),
  }));

  useEffect(() => {
    if (saver) return;
    const controller = new AbortController();
    setError(null);
    libraryRequest(`/api/projects/${project.id}/manuscript`, manuscriptSchema, { signal: controller.signal })
      .then((manuscript) => setSaver(savers.get(project.id) ?? saverFor(project.id, manuscript)))
      .catch((failure: unknown) => {
        if (!controller.signal.aborted) setError(failure instanceof Error ? failure.message : "Reader could not open the manuscript.");
      });
    return () => controller.abort();
  }, [project.id, saver, attempt]);

  const fullscreen = useFullscreen("writingFullscreen");
  // In full screen the notes start hidden, a click away; leaving full screen shows them again.
  const [notes, setNotes] = useState(false);
  const screen: WritingScreen = {
    on: fullscreen.on, enter: () => { setNotes(false); fullscreen.enter(); }, leave: fullscreen.leave, notes, toggleNotes: () => setNotes(!notes),
  };

  return (
    <div className="project-write" data-panel={evidenceFor ? "evidence" : "notes"} data-notes={fullscreen.on && !notes ? "hidden" : "shown"}>
      <div className="project-editor" data-keep-scroll="write">
        {saver ? <Page project={project} saver={saver} onSave={onSave} findEvidence={setEvidenceFor} assist={assist} screen={screen} /> : error ? (
          <p className="reading-error" role="alert">
            {error}{" "}<button type="button" className="text-action" onClick={() => setAttempt(attempt + 1)}>Retry</button>
          </p>
        ) : <p role="status">Loading the manuscript…</p>}
      </div>
      {evidenceFor
        ? <StrongerEvidence key={evidenceFor.sentence} project={project} claim={evidenceFor} close={() => setEvidenceFor(null)} saved={() => flushManuscript(project.id)} />
        : <ProjectNotes project={project} assist={saver ? assist : undefined} />}
      {/* Over a narrow page the notes cover the bar's Notes button, so they carry their own. */}
      {fullscreen.on && notes && !evidenceFor && (
        <button type="button" className="icon-action write-notes-hide" aria-label="Hide notes" title="Hide notes" onClick={() => setNotes(false)}>
          <X size={16} aria-hidden="true" />
        </button>
      )}
    </div>
  );
}
