import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import type { EvidenceRow } from "../shared/evidence";
import { libraryLink, pdfInboxStateSchema, type PdfInboxState } from "../shared/pdf-inbox";
import Dialog from "./Dialog";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { useLibraryLink } from "./ServiceSettings";

const inboxKey = ["pdf-inbox"];
const post = (path: string, body: object = {}) => libraryRequest(path, pdfInboxStateSchema, libraryJson("POST", body));

type Source = { kind: "free" | "library"; url: string } | { kind: "none"; reason: string };
/** A paper without a PDF, from the evidence table or a project's Papers tab (M66). */
export type WantedPaper = Pick<EvidenceRow, "paperId" | "study" | "title" | "doi" | "freeCopyUrl">;

/** Where the browser can get this paper's PDF: its free copy, else through the library by DOI. */
function sourceOf(row: WantedPaper, prefix: string | null): Source {
  if (row.freeCopyUrl) return { kind: "free", url: row.freeCopyUrl };
  if (row.doi && prefix) return { kind: "library", url: libraryLink(prefix, row.doi) };
  if (!row.doi) return { kind: "none", reason: "No DOI to look it up. Use Add PDF in the table." };
  return { kind: "none", reason: "Not free. Add your library link in Settings to open it through your library." };
}

/**
 * Get PDFs (M63): the owner's browser downloads each PDF, one paper per click, and Reader adds the PDFs that arrive in
 * Downloads while this is open. A PDF attaches by itself only when its DOI matches; any other is shown for the owner to decide.
 */
export function GetPdfs({ rows, close, first }: {
  rows: WantedPaper[]; close: () => void;
  /** A paper the owner just opened in the browser from its own link, so Get PDFs counts it as opened (M66). */
  first?: string;
}) {
  const queryClient = useQueryClient();
  const link = useLibraryLink();
  const prefix = link.data?.prefix ?? null;
  // The papers without a PDF when the dialog opened, in the table's order.
  const [papers] = useState(rows);
  const [opened, setOpened] = useState<string[]>(first ? [first] : []);
  const [choices, setChoices] = useState<Record<string, string>>({});
  const start = useMutation({
    mutationFn: (token: string) => post("/api/pdf-inbox/start", { paperIds: papers.map(({ paperId }) => paperId), token }),
  });
  useEffect(() => {
    const token = crypto.randomUUID();
    start.mutate(token, {
      onSuccess: (state) => {
        queryClient.setQueryData(inboxKey, state);
        if (first) void post("/api/pdf-inbox/expect", { paperId: first }).then((next) => queryClient.setQueryData(inboxKey, next)).catch(() => undefined);
      },
    });
    // Reader stops looking in Downloads when the dialog closes. The token keeps a remount from stopping the newer session.
    return () => { void post("/api/pdf-inbox/stop", { token }).catch(() => undefined); };
  }, []);

  const inbox = useQuery({
    queryKey: inboxKey,
    queryFn: () => post("/api/pdf-inbox/check"),
    enabled: start.isSuccess,
    // The browser is in front while the owner downloads, so Reader keeps looking in the background.
    refetchInterval: 1500,
    refetchIntervalInBackground: true,
    retry: false,
  });
  const state: PdfInboxState | undefined = inbox.data ?? start.data;
  const attachedIds = state?.attached.map(({ paperId }) => paperId) ?? [];
  const attachedCount = useRef(0);
  useEffect(() => {
    if (attachedIds.length === attachedCount.current) return;
    attachedCount.current = attachedIds.length;
    for (const name of ["evidence", "project", "papers", "paper"]) void queryClient.invalidateQueries({ queryKey: [name] });
  }, [attachedIds.length, queryClient]);

  const act = useMutation({
    mutationFn: ({ path, body }: { path: string; body: object }) => post(path, body),
    onSuccess: (next) => queryClient.setQueryData(inboxKey, next),
  });
  const open = (row: WantedPaper, url: string) => {
    window.open(url, "_blank", "noopener,noreferrer");
    setOpened((list) => list.includes(row.paperId) ? list : [...list, row.paperId]);
    act.mutate({ path: "/api/pdf-inbox/expect", body: { paperId: row.paperId } });
  };
  const waiting = papers.filter(({ paperId }) => !attachedIds.includes(paperId));
  const unopened = waiting.filter((row) => !opened.includes(row.paperId) && sourceOf(row, prefix).kind !== "none");
  const next = unopened[0];
  // Several at once, in the table's order (M75). Ten keeps the browser's tabs, and the publishers' robot checks, manageable.
  const batch = unopened.slice(0, 10);
  const openBatch = () => {
    for (const row of batch) window.open((sourceOf(row, prefix) as { url: string }).url, "_blank", "noopener,noreferrer");
    setOpened((list) => [...list, ...batch.map(({ paperId }) => paperId).filter((id) => !list.includes(id))]);
    act.mutate({ path: "/api/pdf-inbox/expect", body: { paperId: batch.at(-1)!.paperId } });
  };

  return (
    <Dialog title="Get PDFs" close={close} wide>
      <div className="dialog-form get-pdfs">
        <p>Open each paper in your browser and download its PDF. If the PDF opens in the browser instead, use the browser’s download button.
          While this window is open, Reader adds the PDFs you save to your Downloads folder, after checking each one’s DOI.</p>
        {state?.problem && <p role="alert" className="reading-error">{state.problem}</p>}
        {start.isError && <p role="alert" className="reading-error">{start.error.message}</p>}
        <p role="status" className="get-pdfs-count">Added {attachedIds.length} of {papers.length}.</p>

        {state && state.unsure.length > 0 && (
          <section className="get-pdfs-unsure" aria-label="PDFs to check">
            {state.unsure.map((file) => {
              // Only a paper still waiting can be chosen, so the menu and the button always name the same one (M65):
              // the paper opened last may have been added already.
              const isWaiting = (paperId: string | undefined) => waiting.some((row) => row.paperId === paperId);
              const chosen = [choices[file.id], file.expected?.paperId].find(isWaiting) ?? waiting[0]?.paperId ?? "";
              const study = waiting.find(({ paperId }) => paperId === chosen)?.study;
              return (
                <div key={file.id} className="get-pdfs-file">
                  <p><strong>{file.fileName}</strong> {file.doi
                    ? <>arrived with DOI {file.doi}, which is not the DOI of any paper here. Check its title before you add it.</>
                    : <>arrived, but Reader found no DOI in it.</>}
                    {file.title && <> Its title reads “{file.title.replace(/[\s.]+$/, "")}”.</>}</p>
                  <div className="form-actions">
                    {waiting.length > 1 && (
                      <select aria-label={`Paper for ${file.fileName}`} value={chosen}
                        onChange={(event) => setChoices((all) => ({ ...all, [file.id]: event.target.value }))}>
                        {waiting.map((row) => <option key={row.paperId} value={row.paperId}>{row.study}</option>)}
                      </select>
                    )}
                    {chosen && study && (
                      <button type="button" className="primary-action" disabled={act.isPending}
                        onClick={() => act.mutate({ path: "/api/pdf-inbox/attach", body: { fileId: file.id, paperId: chosen } })}>
                        Add to {study}
                      </button>
                    )}
                    <button type="button" className="secondary-action" disabled={act.isPending}
                      onClick={() => act.mutate({ path: "/api/pdf-inbox/ignore", body: { fileId: file.id } })}>Not this one</button>
                  </div>
                </div>
              );
            })}
          </section>
        )}
        {act.isError && <p role="alert" className="reading-error">{act.error.message}</p>}

        <ul className="get-pdfs-list" aria-label="Papers without a PDF">
          {papers.map((row) => {
            const added = state?.attached.find(({ paperId }) => paperId === row.paperId);
            const source = sourceOf(row, prefix);
            return (
              <li key={row.paperId}>
                <span className="get-pdfs-study">{row.study}<small>{row.title}</small></span>
                {added ? (
                  <span className="get-pdfs-added">Added{added.acceptedManuscript ? " · Accepted manuscript" : ""}</span>
                ) : source.kind === "none" ? (
                  <small className="get-pdfs-reason">{source.reason}</small>
                ) : (
                  <button type="button" className="secondary-action" aria-label={`${source.kind === "free" ? "Open free copy" : "Open through my library"}: ${row.study}`}
                    onClick={() => open(row, source.url)}>
                    {opened.includes(row.paperId) ? "Open again" : source.kind === "free" ? "Open free copy" : "Open through my library"}
                  </button>
                )}
              </li>
            );
          })}
        </ul>

        <div className="dialog-actions">
          <button type="button" className="secondary-action" onClick={close}>Done</button>
          {batch.length > 1 && (
            <button type="button" className="secondary-action" onClick={openBatch}>Open next {batch.length}</button>
          )}
          {next && (
            <button type="button" className="primary-action" onClick={() => open(next, (sourceOf(next, prefix) as { url: string }).url)}>
              Open next: {next.study}
            </button>
          )}
        </div>
      </div>
    </Dialog>
  );
}
