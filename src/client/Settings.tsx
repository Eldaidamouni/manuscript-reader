import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { aiConnectionResultSchema, aiSettingsSchema } from "../shared/ai";
import type { AiSettings } from "../shared/ai";
import { contactSchema } from "../shared/library";
import { useAccount } from "./account";
import { aiSettingsKey } from "./aiRequest";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { readerNavigationShortcuts } from "./keyboard";
import RecentlyDeleted from "./RecentlyDeleted";
import LocalModelSettings from "./LocalModelSettings";
import { CrossrefContact, LibraryLink, NcbiKey } from "./ServiceSettings";
import StorageSettings from "./StorageSettings";
import { readTheme, saveTheme, type Theme } from "./theme";
import "./ai.css";
import "./settings.css";

const api = "/api/ai/connection";
const contactKey = ["contact"];

function PubMedContact() {
  const queryClient = useQueryClient();
  const contact = useQuery({ queryKey: contactKey, queryFn: ({ signal }) => libraryRequest("/api/contact", contactSchema, { signal }), retry: false });
  const [typed, setTyped] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const save = useMutation({
    mutationFn: (email: string | null) => libraryRequest("/api/contact", contactSchema, libraryJson("PUT", { email })),
    onMutate: () => setMessage(""),
    onSuccess: (saved, email) => {
      queryClient.setQueryData(contactKey, saved);
      void queryClient.invalidateQueries({ queryKey: ["project-pdfs"] });
      setTyped(null);
      setMessage(email ? "Saved. You can search PubMed." : "Email removed.");
    },
  });
  if (!contact.data) return contact.isError ? <p role="alert" className="reading-error">{contact.error.message}</p> : null;
  const { email, source } = contact.data;
  const value = typed ?? email ?? "";
  return (
    <section className="ai-settings-card" aria-labelledby="pubmed-title">
      <div className="settings-title">
        <h2 id="pubmed-title">PubMed and free PDFs</h2>
        <span className="status-label" data-status={email ? "done" : "queued"}>{email ? "Ready" : "Needs an email"}</span>
      </div>
      <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (value.trim() && !save.isPending) save.mutate(value.trim()); }}>
        <label className="form-field">
          Your email
          <input type="email" autoComplete="email" maxLength={254} value={value} disabled={save.isPending} aria-describedby="pubmed-help"
            onChange={(event) => { setTyped(event.target.value); setMessage(""); save.reset(); }} />
        </label>
        <p id="pubmed-help" className="help-text">PubMed and Unpaywall ask for an email with each request, so they can contact you if something goes wrong. It is sent only to them.
          {source === "environment" && " This one comes from the .env file."}</p>
        <div className="form-actions">
          <button type="submit" className="primary-action" disabled={save.isPending || !value.trim() || value.trim() === email}>{save.isPending ? "Saving…" : "Save email"}</button>
          {source === "saved" && <button type="button" className="text-action danger" disabled={save.isPending} onClick={() => save.mutate(null)}>Remove email</button>}
        </div>
      </form>
      {save.isError && <p role="alert" className="reading-error">{save.error.message}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
      <NcbiKey />
    </section>
  );
}

function ClaudeConnection({ settings }: { settings: AiSettings }) {
  const account = useAccount();
  const queryClient = useQueryClient();
  const { source, keyHint, models, defaultModel, pricesCheckedOn, localModel, claudeModel } = settings.connection;
  const [apiKey, setApiKey] = useState("");
  const [model, setModel] = useState(claudeModel ?? defaultModel);
  const [message, setMessage] = useState("");
  const update = (saved: AiSettings) => queryClient.setQueryData(aiSettingsKey, saved);
  const key = apiKey.trim() || undefined;
  const test = useMutation({
    mutationFn: () => libraryRequest(`${api}/test`, aiConnectionResultSchema, libraryJson("POST", { apiKey: key })),
    onMutate: () => setMessage(""),
  });
  const save = useMutation({
    mutationFn: () => libraryRequest(api, aiSettingsSchema, libraryJson("PUT", { apiKey: key, model })),
    onMutate: () => { setMessage(""); test.reset(); },
    onSuccess: (saved) => { update(saved); setApiKey(""); setMessage(saved.connection.localModel ? "Saved. Reader uses the local model until you stop using it." : "Saved. Claude is ready to use."); },
  });
  const remove = useMutation({
    mutationFn: () => libraryRequest(api, aiSettingsSchema, { method: "DELETE" }),
    onMutate: () => { setMessage(""); test.reset(); },
    onSuccess: (saved) => { update(saved); setApiKey(""); setMessage("Key removed."); },
  });
  const busy = test.isPending || save.isPending || remove.isPending;
  const error = test.error ?? save.error ?? remove.error;
  const unavailable = test.data && !test.data.models.includes(model);

  return (
    <section className="ai-settings-card" aria-labelledby="claude-title">
      <div className="settings-title">
        <h2 id="claude-title">Claude</h2>
        <span className="status-label" data-status={localModel ? "queued" : settings.provider ? "done" : "queued"}>
          {localModel ? "Not in use" : settings.provider ? "Connected" : "Not connected"}</span>
      </div>
      {localModel && <p className="help-text">Reader uses the local model {localModel.model} instead. Choose Stop using it under Local AI model to go back to Claude.</p>}
      {source === "environment" ? (
        <p className="help-text">The <code>.env</code> file sets the provider to {settings.provider}{settings.model && `, model ${settings.model}`}.
          Remove <code>LLM_PROVIDER</code> there and restart Reader to use a key saved here.</p>
      ) : (
        <form className="connection-form" onSubmit={(event) => {
          event.preventDefault();
          if (!busy && (key || source === "saved")) save.mutate();
        }}>
          <label className="form-field">
            Anthropic API key
            <input type="password" autoComplete="off" spellCheck={false} value={apiKey} disabled={busy} maxLength={500}
              aria-describedby="claude-key-help" placeholder={keyHint ? `Saved key ending in ${keyHint}` : "sk-ant-…"}
              onChange={(event) => { setApiKey(event.target.value); test.reset(); save.reset(); setMessage(""); }} />
          </label>
          <p id="claude-key-help" className="help-text">Create a key in the <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">Claude Console</a>.
            {account ? " It’s encrypted on the server and left out of backups and archives. Only your own use is charged to it."
              : " It’s stored in a private file on this computer and left out of backups and archives."}</p>
          <label className="form-field">
            Model
            <select value={model} disabled={busy} onChange={(event) => { setModel(event.target.value); setMessage(""); }}>
              {!models.some(({ id }) => id === model) && <option value={model}>{model}</option>}
              {models.map(({ id, name, input, output }) => (
                <option value={id} key={id}>{name}: ${input} in, ${output} out per million tokens</option>
              ))}
            </select>
          </label>
          <p className="help-text">Prices checked {new Date(`${pricesCheckedOn}T12:00`).toLocaleDateString(undefined, { dateStyle: "medium" })}. A typical paper is a small fraction of a million tokens.</p>
          <div className="form-actions">
            <button type="submit" className="primary-action" disabled={busy || (!key && source !== "saved")}>{save.isPending ? "Saving…" : "Save"}</button>
            <button type="button" className="secondary-action" disabled={busy || (!key && source !== "saved")} onClick={() => { save.reset(); remove.reset(); test.mutate(); }}>
              {test.isPending ? "Testing…" : "Test connection"}
            </button>
            {source === "saved" && <button type="button" className="text-action danger" disabled={busy} onClick={() => remove.mutate()}>Remove key</button>}
          </div>
        </form>
      )}
      {error && <p role="alert" className="reading-error">{error.message}</p>}
      {unavailable && <p role="alert" className="reading-error">The key works, but it can’t use this model. Choose another.</p>}
      {test.data && !unavailable && <p role="status" className="reading-status">The key works.{key && " Choose Save to use it."}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
      <p className="help-text">When you ask about a paper, its text is sent to Anthropic. Papers set to “Local models only” or “Disable AI” are never sent.</p>
    </section>
  );
}

const themes: { value: Theme; label: string }[] = [
  { value: "system", label: /Mac/.test(navigator.platform) ? "Match my Mac" : "Match my computer" },
  { value: "light", label: "Light" },
  { value: "dark", label: "Dark" },
];

function Appearance() {
  const [theme, setTheme] = useState(readTheme);
  return (
    <section className="ai-settings-card" aria-labelledby="appearance-title">
      <h2 id="appearance-title">Appearance</h2>
      <div className="theme-choices" role="radiogroup" aria-label="Theme">
        {themes.map(({ value, label }) => (
          <label key={value}>
            <input type="radio" name="theme" value={value} checked={theme === value} onChange={() => { saveTheme(value); setTheme(value); }} />
            {label}
          </label>
        ))}
      </div>
      <p className="help-text">PDF pages keep their printed colors. To soften them at night, use Dim pages in a paper’s toolbar.</p>
    </section>
  );
}

const shortcutRows = [
  ...readerNavigationShortcuts.map(({ key, label }) => ({ keys: ["Alt", "Shift", key], label })),
  { keys: ["Ctrl or Command", "K"], label: "Search papers and screens" },
  { keys: ["Alt", "Shift", "F"], label: "Focus Library search" },
  { keys: ["Ctrl or Command", "Enter"], label: "Save an active note or draft" },
  { keys: ["Ctrl or Command", "Z"], label: "Undo a highlight change" },
  { keys: ["Shift", "Ctrl or Command", "Z"], label: "Redo a highlight change" },
  { keys: ["Page Up / Page Down"], label: "Previous or next page when the PDF pane is focused" },
  { keys: ["Home / End"], label: "First or last page when the PDF pane is focused" },
  { keys: ["F"], label: "Focus Find in PDF when the PDF pane is focused" },
];

function KeyboardGuide() {
  return (
    <section className="ai-settings-card" aria-labelledby="keyboard-title">
      <h2 id="keyboard-title">Keyboard shortcuts</h2>
      <dl className="keyboard-guide">
        {shortcutRows.map(({ keys, label }) => (
          <div key={label}>
            <dt>{label}</dt>
            <dd>{keys.map((key, index) => (
              <Fragment key={key}>{index > 0 && <span> + </span>}<kbd>{key}</kbd></Fragment>
            ))}</dd>
          </div>
        ))}
      </dl>
    </section>
  );
}

export default function Settings() {
  const account = useAccount();
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    retry: false,
  });

  return (
    <main className="library settings-page">
      <header className="page-heading"><h1>Settings</h1></header>
      <div className="settings-sections">
        {settings.isPending && <p role="status">Loading AI settings…</p>}
        {settings.isError && (
          <p role="alert" className="reading-error">
            {settings.error.message}{" "}
            <button type="button" className="text-action" onClick={() => void settings.refetch()}>Retry</button>
          </p>
        )}
        
        {settings.data && <ClaudeConnection settings={settings.data} />}
        {settings.data && !account && <LocalModelSettings settings={settings.data} />}
        <PubMedContact />
        <CrossrefContact />
        <LibraryLink />
        <Appearance />
        <StorageSettings />
        <RecentlyDeleted />
        <KeyboardGuide />
      </div>
    </main>
  );
}
