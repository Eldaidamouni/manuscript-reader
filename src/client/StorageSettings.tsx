import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef, useState } from "react";
import { readerStorageSchema } from "../shared/storage";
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
            {current.archives && (
              <div><dt>Weekly full archive</dt><dd>
                {current.archives.entries[0]
                  ? `Last saved ${new Date(current.archives.entries[0].createdAt).toLocaleString(undefined, { dateStyle: "medium", timeStyle: "short" })}`
                  : "Not saved yet"}<br /><code>{current.archives.directory}</code>
              </dd></div>
            )}
            <div><dt>Pandoc</dt><dd>{current.pandoc.available ? current.pandoc.version ?? "Available" : "Unavailable"}</dd></div>
          </dl>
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
