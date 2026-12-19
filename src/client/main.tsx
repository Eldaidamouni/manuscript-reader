import { MutationCache, QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Component, lazy, Suspense, useEffect } from "react";
import type { ReactNode } from "react";
import { createRoot } from "react-dom/client";
import { prepareBrowser } from "./account";
import { aiSettingsKey } from "./aiRequest";
import Home from "./Home";
import Library from "./Library";
import { useReaderShortcuts } from "./keyboard";
import { fetchReader } from "./libraryRequest";
import { redirect, replaceAddress, useBackForwardControls, useReaderLocation } from "./navigation";
import PaperTabs from "./PaperTabs";
import Shell from "./Shell";
import { followTheme } from "./theme";
import "@fontsource-variable/inter/index.css";
import "./styles.css";
import "./library-shell.css";

const PdfReader = lazy(() => import("./PdfReader"));
const PaperWorkspace = lazy(() => import("./PaperWorkspace"));
const Notes = lazy(() => import("./Notes"));
const Settings = lazy(() => import("./Settings"));

/** The old Usage address opens Settings' "AI and usage" tab with the details shown (M86). */
function UsageMoved() {
  // After this render is committed: on a first load the app starts listening for address changes only after its children.
  useEffect(() => {
    const timer = setTimeout(() => redirect("/settings?tab=ai&usage=details"));
    return () => clearTimeout(timer);
  }, []);
  return null;
}
const Literature = lazy(() => import("./Literature"));
const Projects = lazy(() => import("./Projects"));
const queryClient: QueryClient = new QueryClient({
  // Any action may have used AI, so refresh the running cost in the sidebar.
  mutationCache: new MutationCache({ onSettled: () => { void queryClient.invalidateQueries({ queryKey: aiSettingsKey }); } }),
});

class ReaderErrorBoundary extends Component<{ children: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  componentDidCatch() {
    // A screen also fails to load when a shared session has ended. This leads to sign-in if so.
    void fetchReader("/api/account").catch(() => undefined);
  }

  render() {
    if (!this.state.failed) return this.props.children;
    return (
      <main className="library">
        <section className="library-empty" role="alert" aria-labelledby="reader-error-title">
          <h1 id="reader-error-title">Could not open this screen</h1>
          <button type="button" className="primary-action" onClick={() => window.location.reload()}>Reload Reader</button>
          <a className="header-link" href="/library">Return to Library</a>
        </section>
      </main>
    );
  }
}

// The Library was the first page before M36. Its old addresses carry filters, and Home has none.
if (window.location.pathname === "/" && window.location.search) replaceAddress(`/library${window.location.search}`);

/** The evidence table had its own screen before M45. It now lives in each project. */
function evidenceAddress(search: string) {
  const projectId = new URLSearchParams(search).get("projectId");
  return projectId && /^[A-Z0-9]{26}$/i.test(projectId) ? `/projects/${projectId}?tab=evidence` : "/projects";
}
const oldEvidence = (path: string) => path.replace(/\/$/, "") === "/evidence";
if (oldEvidence(window.location.pathname)) replaceAddress(evidenceAddress(window.location.search));

function App() {
  useReaderShortcuts();
  useBackForwardControls();
  const { path, search, visit, returned } = useReaderLocation();
  const paperId = /^\/paper\/([A-Z0-9]{26})$/i.exec(path)?.[1];
  const projectId = /^\/projects\/([A-Z0-9]{26})$/i.exec(path)?.[1];
  // Back, or a remembered place, can still lead to the old address.
  useEffect(() => { if (oldEvidence(path)) redirect(evidenceAddress(search)); }, [path, search]);

  // Retained for the highlight geometry check. It is not linked from the app.
  if (path === "/spike") {
    return (
      <main className="spike">
        <Suspense fallback={<p className="viewer-message" role="status">Loading viewer…</p>}><PdfReader /></Suspense>
      </main>
    );
  }

  // Any other address, such as /references, belongs to the Library.
  let screen = path === "/" ? <Home /> : <Library key={visit} />;
  // Back or Forward to a paper returns to where reading stopped, not to the passage its link asked for.
  const asked = new URLSearchParams(returned ? "" : search);
  if (paperId) screen = (
    <div className="paper-screen">
      <PaperTabs paperId={paperId} />
      <PaperWorkspace key={paperId} paperId={paperId} openChat={new URLSearchParams(search).has("chat") ? visit : undefined}
        openPage={Number(asked.get("page")) || undefined}
        openWords={asked.get("words") ?? undefined} visit={visit}
        openEvidence={asked.get("evidence") ?? undefined}
        openHighlight={asked.get("highlight") ?? undefined} />
    </div>
  );
  if (path === "/notes") screen = <Notes key={visit} />;
  // Usage is a part of Settings since M86: its old address opens it there, with its details.
  if (path === "/settings") screen = <Settings tab={new URLSearchParams(search).get("tab")} showUsage={new URLSearchParams(search).has("usage")} />;
  if (path === "/usage") screen = <UsageMoved />;
  if (path === "/literature") screen = <Literature key={search} />;
  if (path === "/projects" || oldEvidence(path) || projectId) screen = <Projects projectId={projectId} tab={new URLSearchParams(search).get("tab")} />;

  return (
    <Shell path={path}>
      <ReaderErrorBoundary key={path}>
        <Suspense fallback={<p className="viewer-message" role="status">Loading…</p>}>{screen}</Suspense>
      </ReaderErrorBoundary>
    </Shell>
  );
}

const root = document.getElementById("root");
if (!root) throw new Error("Application root is missing.");

await prepareBrowser();
followTheme();
createRoot(root).render(
  <QueryClientProvider client={queryClient}>
    <App />
  </QueryClientProvider>,
);
