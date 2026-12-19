import { useQuery } from "@tanstack/react-query";
import {
  ChevronLeft, ChevronRight, CircleUser, FileText, Folder, House, Library as LibraryIcon, NotebookPen, PanelLeft, Plus, Search, Settings, Telescope,
} from "lucide-react";
import { useEffect, useState, type ReactNode } from "react";
import { aiSettingsSchema } from "../shared/ai";
import { findWords, searchTerms } from "../shared/search";
import { projectSchema } from "../shared/projects";
import { signOut, useAccount } from "./account";
import AddPaper, { paperFiles } from "./AddPaper";
import AiActivity from "./AiActivity";
import { aiSettingsKey } from "./aiRequest";
import Dialog from "./Dialog";
import { libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import { go, navigate, useBackForward } from "./navigation";
import { MatchText, placeName, placeUrl, shortLead, usePaperMatches } from "./paperMatches";
import { newTabEvent, usePaperTabs } from "./openTabs";
import Palette, { papersQuery, type Choice } from "./Palette";
import { projectUrl, sectionUrl } from "./places";
import Toaster from "./Toaster";
import { showToast } from "./toasts";

const pages = [
  { path: "/", label: "Home", icon: House },
  { path: "/library", label: "Library", icon: LibraryIcon },
  { path: "/literature", label: "Find papers", icon: Telescope },
  { path: "/projects", label: "Projects", icon: Folder },
  { path: "/notes", label: "Notes", icon: NotebookPen },
  { path: "/settings", label: "Settings", icon: Settings },
] as const;

function acceptFiles(files: FileList) {
  const { accepted, error } = paperFiles(files);
  return { kind: "add" as const, files: accepted, error };
}

const narrowWindow = "(max-width: 52rem)";

/** Search papers and screens, or only papers when a new tab asked for it. */
function SearchDialog({ newTab, addPaper, close }: { newTab: boolean; addPaper: () => void; close: () => void }) {
  const tabs = usePaperTabs();
  const [query, setQuery] = useState("");
  const papers = useQuery(papersQuery(query.trim()));
  const found = usePaperMatches(query);
  function open(url: string) {
    close();
    navigate(url);
  }
  const choices: Choice[] = [
    ...pages.filter(({ label }) => !newTab && query.trim() && label.toLowerCase().includes(query.trim().toLowerCase()))
      .map(({ path, label, icon }) => ({ key: path, label, detail: "Go to", icon, choose: () => open(path) })),
    ...(papers.data ?? []).filter(({ id }) => !newTab || window.location.pathname !== `/paper/${id}`).slice(0, newTab ? 12 : 8).map((paper) => {
      // A match in the text opens its page. Otherwise the paper opens where reading stopped.
      const inTitle = searchTerms(query).length > 0 && findWords(paper.title, searchTerms(query)).length > 0;
      const place = inTitle ? undefined : found.get(paper.id)?.places[0];
      return {
        key: paper.id, label: paper.title, icon: FileText, choose: () => open(place ? placeUrl(paper.id, place, query) : `/paper/${paper.id}`),
        extra: place && <em>{placeName(place)} <MatchText parts={shortLead(place.parts)} /></em>,
        detail: newTab && tabs.some(({ id }) => id === paper.id) ? "Already open" : [paper.authors[0], paper.year].filter(Boolean).join(", "),
      };
    }),
  ];
  return (
    <Dialog title={newTab ? "Open another paper" : "Search"} close={close}>
      <Palette label={newTab ? "Search papers" : "Search papers and screens"} query={query} setQuery={setQuery} choices={choices} loaded={papers.isSuccess} />
      {newTab && <button type="button" className="text-action palette-add" onClick={addPaper}><Plus size={15} aria-hidden="true" />Add a new paper</button>}
    </Dialog>
  );
}

export default function Shell({ path, children }: { path: string; children: ReactNode }) {
  const reading = path.startsWith("/paper/");
  const [preference, setPreference] = useState(() => localStorage.getItem("reader-sidebar"));
  const [narrow, setNarrow] = useState(() => window.matchMedia(narrowWindow).matches);
  // The sidebar starts closed while reading or in a narrow window. Opening it there lasts until the next screen.
  const temporary = reading || narrow;
  const [openForNow, setOpenForNow] = useState(false);
  const collapsed = temporary ? !openForNow : preference === "collapsed";
  const account = useAccount();
  const steps = useBackForward();
  const [dialog, setDialog] = useState<{ kind: "search"; newTab?: boolean } | { kind: "add"; files?: File[]; error?: string } | null>(null);
  const papers = useQuery(papersQuery(""));
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => libraryRequest("/api/projects", projectSchema.array(), { signal }),
    retry: false,
  });
  const ai = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    retry: false,
  });

  useEffect(() => setOpenForNow(false), [path]);
  useEffect(() => {
    const query = window.matchMedia(narrowWindow);
    const update = () => setNarrow(query.matches);
    query.addEventListener("change", update);
    return () => query.removeEventListener("change", update);
  }, []);
  useEffect(() => {
    function handleKey(event: KeyboardEvent) {
      if ((event.metaKey || event.ctrlKey) && !event.altKey && !event.shiftKey && event.key.toLowerCase() === "k"
        && !document.querySelector("dialog[open]")) {
        event.preventDefault();
        setDialog({ kind: "search" });
      }
    }
    const openAnother = () => setDialog({ kind: "search", newTab: true });
    window.addEventListener("keydown", handleKey);
    window.addEventListener(newTabEvent, openAnother);
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener(newTabEvent, openAnother);
    };
  }, []);

  function toggle() {
    if (temporary) {
      setOpenForNow(collapsed);
      return;
    }
    const next = collapsed ? "open" : "collapsed";
    localStorage.setItem("reader-sidebar", next);
    setPreference(next);
  }

  const counts: Partial<Record<string, string | number>> = {
    "/library": papers.data?.length || undefined,
    // This month's AI cost, which the Usage entry showed before Usage moved into Settings (M86).
    "/settings": ai.data && (ai.data.costMicros > 0 ? formatCost(ai.data.costMicros) : undefined),
  };
  // Leaving a paper for another screen keeps it open behind the Library entry.
  const openPaper = reading ? undefined : papers.data?.find(({ id }) => sectionUrl("/library", path) === `/paper/${id}`);
  const isCurrent = (page: string) => page === path || (page === "/library" && (reading || path === "/references"));

  return (
    <div className="app" data-collapsed={collapsed} data-reading={reading}
      onDragOver={(event) => { if (event.dataTransfer.types.includes("Files")) event.preventDefault(); }}
      onDrop={(event) => {
        const files = event.dataTransfer.files;
        if (!files.length) return;
        event.preventDefault();
        setDialog(acceptFiles(files));
      }}>
      <aside className="sidebar" aria-label="Reader">
        <div className="sidebar-top">
          <a className="wordmark" href="/" aria-label="Reader home"><span className="wordmark-icon" aria-hidden="true" /><span className="sidebar-text">Reader</span></a>
          <div className="back-forward">
            <button type="button" className="icon-action" aria-label="Back" title="Back (⌘[)" disabled={!steps.back} onClick={() => go("back")}>
              <ChevronLeft size={18} aria-hidden="true" />
            </button>
            <button type="button" className="icon-action" aria-label="Forward" title="Forward (⌘])" disabled={!steps.forward} onClick={() => go("forward")}>
              <ChevronRight size={18} aria-hidden="true" />
            </button>
          </div>
          <button type="button" className="icon-action sidebar-toggle" onClick={toggle} aria-expanded={!collapsed}
            aria-label={collapsed ? "Show sidebar" : "Hide sidebar"} title={collapsed ? "Show sidebar" : "Hide sidebar"}>
            <PanelLeft size={18} />
          </button>
        </div>
        <button type="button" className="sidebar-search" title="Search" aria-label="Search" onClick={() => setDialog({ kind: "search" })}>
          <Search size={17} aria-hidden="true" /><span className="sidebar-text">Search</span><kbd className="sidebar-text">⌘K</kbd>
        </button>
        <button type="button" className="sidebar-add" title="Add paper" aria-label="Add paper" onClick={() => setDialog({ kind: "add" })}>
          <Plus size={18} aria-hidden="true" /><span className="sidebar-text">Add paper</span>
        </button>
        <nav className="sidebar-nav" aria-label="Screens">
          {pages.map(({ path: page, label, icon: Icon }) => (
            <a href={sectionUrl(page, path)} key={page} title={page === "/library" && openPaper ? `Back to “${openPaper.title}”` : label} aria-label={label} aria-current={isCurrent(page) ? "page" : undefined}>
              <Icon size={18} aria-hidden="true" /><span className="sidebar-text">{label}</span>
              {counts[page] !== undefined && <small className="sidebar-text">{counts[page]}</small>}
            </a>
          ))}
        </nav>
        {!!projects.data?.length && (
          <nav className="sidebar-nav sidebar-projects sidebar-text" aria-label="Your projects">
            <h2>Projects</h2>
            {projects.data.map(({ id, name, paperCount }) => (
              <a href={projectUrl(id, path)} key={id} aria-label={name} aria-current={path === `/projects/${id}` ? "page" : undefined}>
                <span>{name}</span>{!!paperCount && <small>{paperCount}</small>}
              </a>
            ))}
          </nav>
        )}
        <AiActivity />
        {account && (
          <details className="menu account-menu">
            <summary title={account.name} aria-label={`Account: ${account.name}`}><CircleUser size={18} aria-hidden="true" /><span className="sidebar-text">{account.name}</span></summary>
            <nav aria-label="Account">
              {account.owner && <a href="/people" target="_self">People</a>}
              <a href="/account" target="_self">Password</a>
              <button type="button" onClick={() => void signOut().catch((error: Error) => showToast({ title: error.message, tone: "problem" }))}>Sign out</button>
            </nav>
          </details>
        )}
      </aside>
      <div className="app-content">{children}</div>
      <Toaster />
      {dialog?.kind === "search" && <SearchDialog newTab={!!dialog.newTab} addPaper={() => setDialog({ kind: "add" })} close={() => setDialog(null)} />}
      {dialog?.kind === "add" && <AddPaper close={() => setDialog(null)} initialFiles={dialog.files} initialError={dialog.error} />}
    </div>
  );
}
