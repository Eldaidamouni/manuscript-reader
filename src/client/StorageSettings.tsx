import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import Brief from "./More";
import { useEffect, useRef, useState } from "react";
import { readerStorageSchema, type ReaderStorage } from "../shared/storage";
import { useAccount } from "./account";
import { libraryJson, libraryRequest } from "./libraryRequest";

const storageKey = ["reader-storage"];
const api = "/api/storage";

function RestoreDialog({ file, pending, error, directory, onCancel, onRestore }: {
  file: File;
  pending: boolean;
  error?: string;
  directory: string;
  onCancel: () => void;
  onRestore: () => void;
}) {
  const dialog = useRef<HTMLDialogElement>(null);
  useEffect(() => { dialog.current?.showModal(); }, []);

  return (
    <dialog ref={dialog} className="import-dialog" aria-labelledby="restore-title" onCancel={(event) => {
      event.preventDefault();
      if (!pending) onCancel();
    }}>
      <h2 id="restore-title">Restore library archive</h2>
      <p className="import-filename">{file.name}</p>
      <p>Restore imports the archive into the empty library at <code>{directory}</code>.</p>
      {error && <p role="alert" className="reading-error">{error}</p>}
      <div className="dialog-actions">
        <button type="button" className="secondary-action" disabled={pending} onClick={onCancel}>Cancel</button>
        <button type="button" className="primary-action" disabled={pending} onClick={onRestore}>
          {pending ? "Restoring…" : "Confirm restore"}
        </button>
      </div>
    </dialog>
  );
}

/** The Mac app offers its own folder picker. In a browser, the folder is typed. */
type ReaderApp = { chooseFolder?: () => Promise<string | null> };
const readerApp = () => (window as unknown as { readerApp?: ReaderApp }).readerApp;

function ArchiveFolder({ archives, busy, onChange }: {
  archives: ReaderStorage["archives"];
  busy: boolean;
  onChange: (saved: ReaderStorage, message: string) => void;
}) {
  const [typing, setTyping] = useState(false);
  const [typed, setTyped] = useState("");
  const choose = useMutation({
    mutationFn: (directory: string | null) =>
      libraryRequest(`${api}/archive-folder`, readerStorageSchema, libraryJson("PUT", { directory })),
    onSuccess: (saved, directory) => {
      setTyping(false);
      onChange(saved, directory ? "Archive folder saved." : "Weekly archive turned off.");
    },
  });
  const pending = busy || choose.isPending;
  async function pick() {
    choose.reset();
    const picker = readerApp()?.chooseFolder;
    if (!picker) { setTyped(archives?.directory ?? ""); setTyping(true); return; }
    const folder = await picker();
    if (folder) choose.mutate(folder);
  }
  return (
    <div className="archive-folder">
      {archives?.source === "environment"
        ? <p className="ai-source">The archive folder is set in the .env file.</p>
        : (
          <div className="storage-actions">
            <button type="button" className="secondary-action" disabled={pending} onClick={() => void pick()}>
              {archives ? "Change archive folder" : "Choose archive folder"}
            </button>
            {archives && (
              <button type="button" className="text-action danger" disabled={pending} onClick={() => choose.mutate(null)}>
                Turn off weekly archive
              </button>
            )}
          </div>
        )}
      {typing && (
        <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (typed.trim()) choose.mutate(typed.trim()); }}>
          <label className="form-field">
            Archive folder
            <input value={typed} disabled={pending} placeholder="/Users/you/Library/Mobile Documents/com~apple~CloudDocs/Reader Archives"
              onChange={(event) => { setTyped(event.target.value); choose.reset(); }} />
          </label>
          <div className="form-actions">
            <button type="submit" className="primary-action" disabled={pending || !typed.trim()}>{choose.isPending ? "Saving…" : "Save folder"}</button>
            <button type="button" className="text-action" disabled={pending} onClick={() => setTyping(false)}>Cancel</button>
          </div>
        </form>
      )}
      {!archives && <Brief more="Reader keeps the newest 4. A folder that iCloud Drive or Dropbox syncs keeps a copy off this Mac.">Reader can save a complete copy of your library to a second folder every week.</Brief>}
      {choose.isError && <p role="alert" className="reading-error">{choose.error.message}</p>}
    </div>
  );
}

export default function StorageSettings() {
  const queryClient = useQueryClient();
  const picker = useRef<HTMLInputElement>(null);
  const [file, setFile] = useState<File | null>(null);
  const [message, setMessage] = useState("");
  const storage = useQuery({
    queryKey: storageKey,
    queryFn: ({ signal }) => libraryRequest(api, readerStorageSchema, { signal }),
    retry: false,
  });
  const backup = useMutation({
    mutationFn: () => libraryRequest(`${api}/backup`, readerStorageSchema, libraryJson("POST", {})),
    onSuccess: (saved) => {
      queryClient.setQueryData(storageKey, saved);
      setMessage("Backup saved.");
    },
  });
  const saveArchive = useMutation({
    mutationFn: () => libraryRequest(`${api}/archive`, readerStorageSchema, libraryJson("POST", {})),
    onSuccess: (saved) => {
      queryClient.setQueryData(storageKey, saved);
      setMessage(saved.warning ? "" : "Archive saved.");
    },
  });
  const restore = useMutation({
    mutationFn: (archive: File) => {
      const form = new FormData();
      form.set("file", archive);
      return libraryRequest(`${api}/restore`, readerStorageSchema, { method: "POST", body: form });
    },
    onSuccess: async (saved) => {
      queryClient.setQueryData(storageKey, saved);
      setFile(null);
      setMessage("Library restored.");
      await queryClient.invalidateQueries();
    },
  });
  const account = useAccount();
  const current = storage.data;
  const busy = backup.isPending || saveArchive.isPending || restore.isPending;

  return (
    <section className="ai-settings-card storage-settings" aria-labelledby="storage-title">
      <h2 id="storage-title">Storage</h2>
      {storage.isPending && <p role="status">Loading storage…</p>}
      {storage.isError && (
        <p className="reading-error" role="alert">
          {storage.error.message}{" "}
          <button type="button" className="text-action" onClick={() => void storage.refetch()}>Retry</button>
        </p>
      )}
      {current && (
        <>
          <dl className="ai-settings-values">
            {!account && <div><dt>Data folder</dt><dd><code>{current.dataDirectory}</code></dd></div>}
            {current.archives ? (
              <div><dt>Weekly full archive</dt><dd>
                {current.archives.entries[0]
                  ? `Last saved ${new Date(current.archives.entries[0].createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
                  : "Not saved yet"}<br /><code>{current.archives.directory}</code>
              </dd></div>
            ) : !account && <div><dt>Weekly full archive</dt><dd>Off</dd></div>}
            <div><dt>Pandoc</dt><dd>{current.pandoc.available ? current.pandoc.version ?? "Available" : "Unavailable"}</dd></div>
          </dl>
          {!account && (
            <ArchiveFolder archives={current.archives} busy={busy} onChange={(saved, text) => {
              queryClient.setQueryData(storageKey, saved);
              setMessage(text);
            }} />
          )}
          {current.warning && <p role="alert" className="reading-error">{current.warning}</p>}
          <div className="storage-actions">
            <button type="button" className="secondary-action" disabled={busy}
              onClick={() => { setMessage(""); backup.mutate(); }}>
              {backup.isPending ? "Backing up…" : "Backup now"}
            </button>
            {current.archives && (
              <button type="button" className="secondary-action" disabled={busy}
                onClick={() => { setMessage(""); saveArchive.mutate(); }}>
                {saveArchive.isPending ? "Saving archive…" : "Save archive now"}
              </button>
            )}
            <a className="secondary-action" href={`${api}/archive`} download aria-disabled={busy || undefined}
              onClick={(event) => { if (busy) event.preventDefault(); }}>
              Download library archive
            </a>
            <input type="file" hidden aria-label="Library archive" accept=".gz,application/gzip" ref={picker}
              disabled={!current.restoreAvailable || busy} onChange={(event) => {
                const chosen = event.target.files?.[0];
                event.target.value = "";
                if (!chosen) return;
                setMessage("");
                restore.reset();
                setFile(chosen);
              }} />
            <button type="button" className="secondary-action" disabled={!current.restoreAvailable || busy}
              onClick={() => picker.current?.click()}>Restore library</button>
          </div>
          {!current.restoreAvailable && <p className="ai-source">Restore is available only in an empty library.</p>}
          {message && <p role="status" className="reading-status">{message}</p>}
          {saveArchive.isError && <p role="alert" className="reading-error">{saveArchive.error.message}</p>}
          {backup.isError && <p role="alert" className="reading-error">{backup.error.message}</p>}
          <details className="storage-backups">
            <summary>Daily backups · {current.backups.length} saved</summary>
            {current.backups.length > 0 ? (
              <ul>
                {current.backups.map((entry) => (
                  <li key={entry.name}>
                    <code>{entry.name}</code>
                    <span>{new Date(entry.createdAt).toLocaleString()} · {entry.bytes.toLocaleString()} bytes</span>
                  </li>
                ))}
              </ul>
            ) : <p>No backups are available yet.</p>}
            <p className="ai-source">Reader keeps the newest 14 daily SQLite backups.</p>
          </details>
          {file && (
            <RestoreDialog file={file} directory={current.dataDirectory} pending={restore.isPending}
              error={restore.error?.message} onCancel={() => setFile(null)}
              onRestore={() => { if (!restore.isPending) restore.mutate(file); }} />
          )}
        </>
      )}
    </section>
  );
}
