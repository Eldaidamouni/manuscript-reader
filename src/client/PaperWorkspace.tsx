import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, ChevronDown, ChevronUp, PanelRight, Pencil, Telescope } from "lucide-react";
import { useCallback, useEffect, useMemo, useRef, useState } from "react";
import type { ReactNode } from "react";
import type { AskInput } from "../shared/ai";
import { libraryHighlightSchema, paperSchema, readStatusSchema } from "../shared/library";
import type { LibraryHighlight, ReadStatus } from "../shared/library";
import { paperSummarySchema } from "../shared/projects";
import type { SummaryFieldKey } from "../shared/projects";
import { literatureSearchSchema } from "../shared/literature";
import type { LiteratureContext } from "../shared/literature";
import { searchTerms } from "../shared/search";
import { studyLabel } from "../shared/passages";
import { AttachPdf } from "./AddPaper";
import { visibleChat } from "./AiActivity";
import AiPanel from "./AiPanel";
import { readStatusLabels } from "./labels";
import LibraryReader from "./LibraryReader";
import type { RequestedHighlight, RequestedPage } from "./LibraryReader";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { literatureUrl } from "./literatureContext";
import { navigate } from "./navigation";
import NotesPanel from "./NotesPanel";
import { openedFrom } from "./openedFrom";
import { openTab, replaceTab } from "./openTabs";
import type { Passage } from "./passage";
import { useKept } from "./places";
import PaperDetails from "./PaperDetails";
import PaperSummary from "./PaperSummary";

const workspaceTabs = [
  { id: "notes", label: "Notes" },
  { id: "ai", label: "Ask AI" },
  { id: "summary", label: "Summary" },
] as const;
type WorkspaceTab = typeof workspaceTabs[number]["id"];

function StepLink({ label, from, paper, icon }: { label: string; from: string; paper?: { id: string; title: string }; icon: ReactNode }) {
  return paper
    ? <a className="icon-action" href={`/paper/${paper.id}`} aria-label={label} title={`${label}: ${paper.title}`}
        onClick={(event) => { if (!event.metaKey && !event.ctrlKey && !event.shiftKey) replaceTab(from, paper); }}>{icon}</a>
    : <span className="icon-action" aria-hidden="true" data-off>{icon}</span>;
}

const openedPage = (pageNumber: number, words?: string): RequestedPage => ({ pageNumber, passage: words ? { quotes: [], numbers: [], words: searchTerms(words) } : undefined });

export default function PaperWorkspace({ paperId, openChat, openPage, openWords, openEvidence, openHighlight, visit }: {
  paperId: string; openChat?: number; openPage?: number; /** Words of a library search to point out on the page. */ openWords?: string; /** A summary field and the position of its quotation. */ openEvidence?: string; openHighlight?: string;
  /** Changes whenever a link is followed, also to the paper that is already open. */
  visit: number;
}) {
  const queryClient = useQueryClient();
  const from = useMemo(() => openedFrom(paperId), [paperId]);
  const [activeHighlight, setActiveHighlight] = useState<RequestedHighlight>();
  const [requestedHighlight, setRequestedHighlight] = useState<LibraryHighlight | null>(null);
  const [jumpError, setJumpError] = useState("");
  const [activeTab, setActiveTab] = useKept<WorkspaceTab>(`tab:${paperId}`, "notes");
  const [askSelection, setAskSelection] = useState<NonNullable<AskInput["selection"]> | null>(null);
  const [requestedPage, setRequestedPage] = useState<RequestedPage | undefined>(openPage && !openEvidence ? openedPage(openPage, openWords) : undefined);
  const [panelOpen, setPanelOpen] = useState(() => localStorage.getItem("reader-panel") !== "closed");
  const [editing, setEditing] = useState(false);
  const tabs = useRef<Partial<Record<WorkspaceTab, HTMLButtonElement | null>>>({});
  const notesPane = useRef<HTMLDivElement>(null);
  const viewerPane = useRef<HTMLElement>(null);
  const paperQuery = useQuery({
    queryKey: ["paper", paperId],
    queryFn: ({ signal }) => libraryRequest(`/api/papers/${paperId}`, paperSchema, { signal }),
    retry: false,
  });
  const paper = paperQuery.data;
  const tabLabel = paper && studyLabel(paper);
  const tabTitle = paper?.title;
  useEffect(() => {
    if (tabLabel && tabTitle) openTab({ id: paperId, label: tabLabel, title: tabTitle });
  }, [paperId, tabLabel, tabTitle]);
  const similar = useMutation({
    mutationFn: () => libraryRequest(`/api/papers/${paperId}/similar`, literatureSearchSchema, libraryJson("POST", {})),
    onSuccess: (search) => navigate(literatureUrl({ paperId }, search.id)),
  });
  const setStatus = useMutation({
    mutationFn: (readStatus: ReadStatus) => libraryRequest(`/api/papers/${paperId}`, paperSchema, libraryJson("PATCH", { readStatus })),
    onSuccess: (saved) => {
      queryClient.setQueryData(["paper", paperId], saved);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
    },
  });
  function showPanel(open: boolean) {
    localStorage.setItem("reader-panel", open ? "open" : "closed");
    setPanelOpen(open);
  }
  useEffect(() => {
    if (openChat === undefined) return;
    setActiveTab("ai");
    setPanelOpen(true);
  }, [openChat]);
  const chatVisible = activeTab === "ai" && panelOpen;
  useEffect(() => {
    if (!chatVisible) return;
    visibleChat.paperId = paperId;
    return () => { visibleChat.paperId = null; };
  }, [chatVisible, paperId]);
  const finishNoteRequest = useCallback(() => setRequestedHighlight(null), []);

  function openHighlightNote(highlight: LibraryHighlight) {
    setRequestedHighlight(highlight);
    setActiveTab("notes");
    showPanel(true);
    if (window.matchMedia("(max-width: 65rem)").matches) {
      notesPane.current?.scrollIntoView({ block: "start" });
    }
  }

  function askAboutSelection(selection: NonNullable<AskInput["selection"]>) {
    setAskSelection(selection);
    setActiveTab("ai");
    showPanel(true);
    if (window.matchMedia("(max-width: 65rem)").matches) {
      notesPane.current?.scrollIntoView({ block: "start" });
    }
  }

  function openLiterature(source: Omit<LiteratureContext, "paperId">) {
    navigate(literatureUrl({ paperId, ...source }));
  }

  function jumpToPage(pageNumber: number, passage?: Passage) {
    setRequestedPage({ pageNumber, passage });
    if (window.matchMedia("(max-width: 65rem)").matches) {
      viewerPane.current?.scrollIntoView({ block: "start" });
    }
  }

  async function jumpToHighlight(highlightId: string, when: "always" | "ifHidden" = "always") {
    setJumpError("");
    const key = ["paper-highlights", paperId];
    try {
      const highlights = queryClient.getQueryData<LibraryHighlight[]>(key) ?? await queryClient.fetchQuery({
        queryKey: key,
        queryFn: () => libraryRequest(`/api/papers/${paperId}/highlights`, libraryHighlightSchema.array()),
      });
      const highlight = highlights?.find((item) => item.id === highlightId);
      if (!highlight) {
        setJumpError("This highlight is no longer available.");
        return;
      }
      setActiveHighlight({ ...highlight, onlyIfHidden: when === "ifHidden" });
      if (when === "always" && window.matchMedia("(max-width: 65rem)").matches) {
        viewerPane.current?.scrollIntoView({ block: "start" });
      }
    } catch {
      setJumpError("Could not load the note’s highlight.");
    }
  }

  const openedHighlight = useRef<string>(undefined);
  useEffect(() => {
    if (!openHighlight || openedHighlight.current === openHighlight) return;
    openedHighlight.current = openHighlight;
    void jumpToHighlight(openHighlight);
  });

  const lastVisit = useRef(visit);
  useEffect(() => {
    if (lastVisit.current === visit) return;
    lastVisit.current = visit;
    if (openPage && !openEvidence) setRequestedPage(openedPage(openPage, openWords));
  }, [visit, openPage, openWords, openEvidence]);

  const openedEvidence = useRef<string>(undefined);
  useEffect(() => {
    if (!openEvidence || !openPage || openedEvidence.current === openEvidence) return;
    openedEvidence.current = openEvidence;
    const [field, index] = openEvidence.split(".");
    void queryClient.fetchQuery({
      queryKey: ["paper-summary", paperId],
      queryFn: () => libraryRequest(`/api/papers/${paperId}/summary`, paperSummarySchema),
    }).then(({ fields }) => fields[field as SummaryFieldKey]?.evidence?.[Number(index)]?.quote, () => undefined)
      .then((quote) => jumpToPage(openPage, quote ? { quotes: [quote], numbers: [] } : undefined));
  });

  return (
    <main className="paper-workspace" data-panel={panelOpen ? "open" : "closed"}>
      {paperQuery.isPending && <p className="viewer-message" role="status">Loading paper…</p>}
      {paperQuery.isError && (
        <p className="viewer-message reading-error" role="alert">
          {paperQuery.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void paperQuery.refetch()}>Retry</button>
        </p>
      )}
      {paper && (
        <>
          <header className="paper-heading">
            <nav className="paper-nav" aria-label="Papers">
              <a href={from?.list.href ?? "/library"} aria-label={`Back to ${from?.list.label ?? "Library"}`} title={`Back to ${from?.list.label ?? "Library"}`}><ArrowLeft size={16} aria-hidden="true" /><span>{from?.list.label ?? "Library"}</span></a>
              {from && from.list.papers.length > 1 && (
                <>
                  <StepLink label="Previous paper" from={paperId} paper={from.list.papers[from.at - 1]} icon={<ChevronUp size={17} />} />
                  <small>{from.at + 1} of {from.list.papers.length}</small>
                  <StepLink label="Next paper" from={paperId} paper={from.list.papers[from.at + 1]} icon={<ChevronDown size={17} />} />
                </>
              )}
            </nav>
            <div className="paper-heading-text">
              <h1 title={paper.title}>{paper.title}</h1>
              <p className="paper-meta">
                {[paper.authors[0] && (paper.authors.length > 1 ? `${paper.authors[0]} and others` : paper.authors[0]),
                  paper.journal, paper.year, paper.doi && `DOI ${paper.doi}`, ...paper.tags].filter(Boolean).join(" · ")}
              </p>
              {paper.acceptedManuscript && (
                <p className="paper-manuscript">Accepted manuscript: its page numbers differ from the journal’s.</p>
              )}
            </div>
            {paper.pmid && (
              <button type="button" className="secondary-action" onClick={() => similar.mutate()} disabled={similar.isPending}>
                {similar.isPending ? "Searching…" : "Similar articles"}
              </button>
            )}
            <select className="status-label" data-status={paper.readStatus} aria-label="Read status" value={paper.readStatus}
              disabled={setStatus.isPending} onChange={(event) => setStatus.mutate(readStatusSchema.parse(event.target.value))}>
              {readStatusSchema.options.map((value) => <option value={value} key={value}>{readStatusLabels[value]}</option>)}
            </select>
            <a className="icon-action" href={literatureUrl({ paperId })} aria-label="PubMed searches for this paper" title="PubMed searches for this paper">
              <Telescope size={18} />
            </a>
            <button type="button" className="icon-action" aria-label="Paper details" title="Paper details" onClick={() => setEditing(true)}>
              <Pencil size={17} />
            </button>
            <button type="button" className="icon-action" aria-label={panelOpen ? "Hide notes panel" : "Show notes panel"} aria-expanded={panelOpen}
              title={panelOpen ? "Hide notes panel" : "Show notes panel"} onClick={() => showPanel(!panelOpen)}>
              <PanelRight size={18} />
            </button>
          </header>
          {(similar.error || setStatus.error) && (
            <p className="reading-error workspace-alert" role="alert">{similar.error?.message ?? setStatus.error?.message}</p>
          )}
          {editing && <PaperDetails paper={paper} close={() => setEditing(false)} />}
          <section className="reading-pane" aria-label="Paper viewer" ref={viewerPane}>
            {paper.fileSha256
              ? <LibraryReader key={paper.id} paper={paper} onNote={openHighlightNote} activeHighlight={activeHighlight}
                  onAsk={askAboutSelection} askDisabled={paper.aiPolicy === "no_ai"} requestedPage={requestedPage}
                  onLookup={openLiterature} />
              : <AttachPdf paper={paper} />}
          </section>
          <div className="notes-pane" ref={notesPane} hidden={!panelOpen}>
            {jumpError && <p role="alert" className="reading-error">{jumpError}</p>}
            <div className="workspace-tabs" role="tablist" aria-label="Paper workspace" onKeyDown={(event) => {
              const key = event.key;
              if (!["ArrowLeft", "ArrowRight", "Home", "End"].includes(key)) return;
              event.preventDefault();
              const current = workspaceTabs.findIndex(({ id }) => id === activeTab);
              const destination = key === "Home" ? 0 : key === "End" ? workspaceTabs.length - 1
                : (current + (key === "ArrowRight" ? 1 : -1) + workspaceTabs.length) % workspaceTabs.length;
              const next = workspaceTabs[destination].id;
              setActiveTab(next);
              tabs.current[next]?.focus();
            }}>
              {workspaceTabs.map(({ id, label }) => (
                <button type="button" role="tab" id={`workspace-${id}-tab`} key={id}
                  ref={(element) => { tabs.current[id] = element; }}
                  aria-selected={activeTab === id} aria-controls={`workspace-${id}`} tabIndex={activeTab === id ? 0 : -1}
                  onClick={() => setActiveTab(id)}>{label}</button>
              ))}
            </div>
            <div role="tabpanel" id="workspace-notes" aria-labelledby="workspace-notes-tab" hidden={activeTab !== "notes"}>
              <NotesPanel paperId={paper.id} requestedHighlight={requestedHighlight}
                onRequestHandled={finishNoteRequest} onJumpToHighlight={(id, when) => void jumpToHighlight(id, when)}
                onLookupHighlight={(highlightId, pageNumber) => openLiterature({ highlightId, pageNumber })} />
            </div>
            <div role="tabpanel" id="workspace-ai" aria-labelledby="workspace-ai-tab" hidden={activeTab !== "ai"}>
              <AiPanel paper={paper} active={chatVisible} selection={askSelection} onJumpToPage={jumpToPage} />
            </div>
            <div role="tabpanel" id="workspace-summary" aria-labelledby="workspace-summary-tab" hidden={activeTab !== "summary"}>
              <PaperSummary paper={paper} active={activeTab === "summary"} onJumpToPage={jumpToPage} />
            </div>
          </div>
        </>
      )}
    </main>
  );
}
