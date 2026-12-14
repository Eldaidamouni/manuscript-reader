import { useQuery } from "@tanstack/react-query";
import { ChevronRight, FileDown, Folder, Plus, Table2 } from "lucide-react";
import type { LucideIcon } from "lucide-react";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { evidenceRowSchema } from "../shared/evidence";
import { papersInProgress, stoppedPage } from "../shared/home";
import type { Paper } from "../shared/library";
import { noteEntrySchema } from "../shared/notes";
import { studyLabel } from "../shared/passages";
import { projectSchema } from "../shared/projects";
import { readView, valuesToConfirm } from "./evidenceView";
import { libraryRequest } from "./libraryRequest";
import { swatches } from "./MarkerTool";
import { rememberList } from "./openedFrom";
import { papersQuery } from "./Palette";
import { plainText } from "./plainText";
import "./home.css";

/** The top of the page where reading stopped. */
function PagePicture({ paper }: { paper: Paper }) {
  const canvas = useRef<HTMLCanvasElement>(null);
  const pageNumber = stoppedPage(paper);
  useEffect(() => {
    let shown = true;
    const width = 800;
    void import("./pagePicture").then(({ pagePicture }) => pagePicture(paper.id, pageNumber, width, width / 2)).then((picture) => {
      if (!shown || !canvas.current) return;
      [canvas.current.width, canvas.current.height] = [picture.width, picture.height];
      canvas.current.getContext("2d")?.drawImage(picture, 0, 0);
    }, () => undefined);
    return () => { shown = false; };
  }, [paper.id, pageNumber]);
  return <span className="home-page"><canvas ref={canvas} aria-hidden="true" /></span>;
}

function Line({ href, icon: Icon, title, detail }: { href: string; icon: LucideIcon; title: string; detail: string }) {
  return (
    <a className="home-line" href={href}>
      <Icon size={18} aria-hidden="true" /><span><b>{title}</b><small>{detail}</small></span><ChevronRight size={16} aria-hidden="true" />
    </a>
  );
}

function Part({ title, action, children }: { title: string; action?: ReactNode; children: ReactNode }) {
  return <section aria-label={title}><header><h2>{title}</h2>{action}</header>{children}</section>;
}

const counted = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

export default function Home() {
  const [{ columns, sort }] = useState(readView);
  const papers = useQuery(papersQuery(""));
  const notes = useQuery({
    queryKey: ["notes", "all"],
    queryFn: ({ signal }) => libraryRequest("/api/notes/all", noteEntrySchema.array(), { signal }),
    retry: false,
  });
  const projects = useQuery({
    queryKey: ["projects"],
    queryFn: ({ signal }) => libraryRequest("/api/projects", projectSchema.array(), { signal }),
    retry: false,
  });
  // The same request as on the Evidence table, so both show the same number.
  const evidence = useQuery({
    queryKey: ["evidence", `sort=${sort}`],
    queryFn: ({ signal }) => libraryRequest(`/api/evidence?sort=${sort}`, evidenceRowSchema.array(), { signal }),
    retry: false,
  });
  const all = papers.data ?? [];
  const started = papersInProgress(all);
  const reading = (started.length ? started : all.filter(({ fileSha256, readStatus }) => fileSha256 && readStatus !== "done")).slice(0, 3);
  const toConfirm = valuesToConfirm(evidence.data ?? [], columns).length;
  const withoutPdf = all.filter(({ fileSha256 }) => !fileSha256).length;
  const failed = [papers, notes, projects, evidence].find(({ isError }) => isError);

  return (
    <main className="library home">
      <header className="page-heading"><h1>Home</h1></header>
      {failed && (
        <p role="alert" className="reading-error">{failed.error?.message}{" "}
          <button type="button" className="text-action" onClick={() => void failed.refetch()}>Retry</button></p>
      )}
      {papers.data?.length === 0 && (
        <div className="empty-state">
          <h2>Your library is empty</h2>
          <p>Drop a PDF or Word file anywhere in this window, or choose Add paper in the sidebar.</p>
        </div>
      )}
      {reading.length > 0 && (
        <Part title={started.length ? "Continue reading" : "Start reading"}>
          <div className="home-reading" onClickCapture={() => rememberList({ label: "Home", href: "/", papers: reading })}>
            {reading.map((paper) => (
              <a href={`/paper/${paper.id}`} key={paper.id} title={paper.title}>
                <PagePicture paper={paper} />
                <b>{paper.title}</b>
                <small><span>{studyLabel(paper)}</span><span>Page {stoppedPage(paper)} of {paper.pageCount}</span></small>
                <i style={{ inlineSize: `${stoppedPage(paper) / Math.max(1, paper.pageCount) * 100}%` }} />
              </a>
            ))}
          </div>
        </Part>
      )}
      {papers.isSuccess && (all.length > 0 || !!notes.data?.length || !!projects.data?.length) && (
        <div className="home-columns">
          <Part title="Recent notes" action={!!notes.data?.length && <a href="/notes">All notes</a>}>
            {notes.data?.length === 0 && <p className="help-text">Select text in a paper and choose Note, or start with an idea of your own.</p>}
            <ul className="home-notes">
              {notes.data?.slice(0, 3).map((note) => (
                <li key={note.id} style={{ borderColor: note.color ? swatches[note.color] : undefined }}>
                  <a href={`/notes?note=${note.id}`}><span>{plainText(note.bodyMd)}</span>
                    <small>{[note.paper?.study ?? "No paper", note.pageNumber && `page ${note.pageNumber}`].filter(Boolean).join(", ")}</small></a>
                </li>
              ))}
            </ul>
            <a className="home-new" href="/notes?new"><Plus size={15} aria-hidden="true" />New note</a>
          </Part>
          <div>
            {!!projects.data?.length && (
              <Part title="Projects">
                {projects.data.map(({ id, name, paperCount = 0, targetJournal }) => (
                  <Line key={id} href={`/projects/${id}`} icon={Folder} title={name} detail={counted(paperCount, "paper", "papers") + (targetJournal ? `, for ${targetJournal}` : "")} />
                ))}
              </Part>
            )}
            {(toConfirm > 0 || withoutPdf > 0) && (
              <Part title="To finish">
                {toConfirm > 0 && <Line href="/evidence" icon={Table2} title={`${counted(toConfirm, "value", "values")} to confirm`} detail="Evidence table" />}
                {withoutPdf > 0 && <Line href="/library?status=no-pdf" icon={FileDown} title={`${counted(withoutPdf, "paper", "papers")} without a PDF`} detail="Library" />}
              </Part>
            )}
          </div>
        </div>
      )}
    </main>
  );
}
