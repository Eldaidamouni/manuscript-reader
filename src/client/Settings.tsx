import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { aiConnectionResultSchema, aiSettingsSchema } from "../shared/ai";
import type { AiSettings } from "../shared/ai";
import { contactSchema } from "../shared/library";
import { readerStorageSchema } from "../shared/storage";
import { useAccount } from "./account";
import { aiSettingsKey } from "./aiRequest";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost } from "./money";
import Brief from "./More";
import { readerNavigationShortcuts } from "./keyboard";
import RecentlyDeleted from "./RecentlyDeleted";
import LocalModelSettings from "./LocalModelSettings";
import { CrossrefContact, LibraryLink, NcbiKey, useLibraryLink, useServices, useSave } from "./ServiceSettings";
import StorageSettings from "./StorageSettings";
import { readTheme, saveTheme, type Theme } from "./theme";
import { UsagePanel } from "./Usage";
import "./ai.css";
import "./settings.css";

const api = "/api/ai/connection";
const contactKey = ["contact"];

/**
 * One email for the literature services (M86). PubMed and Unpaywall need it; Crossref is optional and gets it only when
 * the owner ticks it, as a separate Crossref email was before. A different Crossref email already saved is kept and shown.
 */
function YourEmail() {
  const queryClient = useQueryClient();
  const contact = useQuery({ queryKey: contactKey, queryFn: ({ signal }) => libraryRequest("/api/contact", contactSchema, { signal }), retry: false });
  const services = useServices();
  const saveCrossref = useSave("/api/contact/crossref", (email: string | null) => ({ email }));
  const [typed, setTyped] = useState<string | null>(null);
  const [withCrossref, setWithCrossref] = useState<boolean | null>(null);
  const [message, setMessage] = useState("");
  const save = useMutation({
    mutationFn: (email: string | null) => libraryRequest("/api/contact", contactSchema, libraryJson("PUT", { email })),
    onMutate: () => setMessage(""),
  });
  if (!contact.data || !services.data) {
    const error = contact.error ?? services.error;
    return error ? <p role="alert" className="reading-error">{error.message}</p> : null;
  }
  const { email, source } = contact.data;
  const crossref = services.data.crossref;
  const shared = !!email && crossref.email === email;
  const separate = !!crossref.email && crossref.email !== email;
  const crossrefToo = withCrossref ?? shared;
  const value = typed ?? email ?? "";
  const busy = save.isPending || saveCrossref.isPending;
  const changed = value.trim() !== (email ?? "") || crossrefToo !== shared;
  async function store(next: string | null) {
    const saved = await save.mutateAsync(next).catch(() => null);
    if (!saved) return;
    queryClient.setQueryData(contactKey, saved);
    void queryClient.invalidateQueries({ queryKey: ["project-pdfs"] });
    // Crossref follows the box: the same email when ticked, none when unticked, unless it has its own.
    if (!separate && crossref.source !== "environment") {
      const target = next && crossrefToo ? next : null;
      if (target !== crossref.email) await saveCrossref.mutateAsync(target).catch(() => null);
    }
    setTyped(null);
    setWithCrossref(null);
    setMessage(next ? "Saved. You can search PubMed." : "Email removed.");
  }
  return (
    <section className="ai-settings-card" aria-labelledby="email-title">
      <div className="settings-title">
        <h2 id="email-title">Your email</h2>
        <span className="status-label" data-status={email ? "done" : "queued"}>{email ? "Ready" : "Needs an email"}</span>
      </div>
      <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (value.trim() && !busy) void store(value.trim()); }}>
        <label className="form-field">
          Email for PubMed and free PDFs
          <input type="email" autoComplete="email" maxLength={254} value={value} disabled={busy} aria-describedby="pubmed-help"
            onChange={(event) => { setTyped(event.target.value); setMessage(""); save.reset(); }} />
        </label>
        <Brief id="pubmed-help" more={<>So they can contact you if something goes wrong, PubMed and Unpaywall ask for an email with each request. It is sent only to them
          {crossrefToo ? " and to Crossref" : ""}.{source === "environment" && " This one comes from the .env file."}</>}>
          PubMed and Unpaywall ask for it with each request.
        </Brief>
        {!separate && crossref.source !== "environment" && (
          <label className="check-field">
            <input type="checkbox" checked={crossrefToo} disabled={busy} onChange={(event) => { setWithCrossref(event.target.checked); setMessage(""); }} />
            Give it to Crossref too, for faster paper details from DOIs (optional)
          </label>
        )}
        <div className="form-actions">
          <button type="submit" className="primary-action" disabled={busy || !value.trim() || !changed}>{busy ? "Saving…" : "Save email"}</button>
          {source === "saved" && <button type="button" className="text-action danger" disabled={busy} onClick={() => void store(null)}>Remove email</button>}
        </div>
      </form>
      {(save.error ?? saveCrossref.error) && <p role="alert" className="reading-error">{(save.error ?? saveCrossref.error)!.message}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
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
          <Brief id="claude-key-help" more={account ? "It’s encrypted on the server and left out of backups and archives. Only your own use is charged to it."
            : "It’s stored in a private file on this computer and left out of backups and archives."}>
            Create a key in the <a href="https://platform.claude.com/settings/keys" target="_blank" rel="noreferrer">Claude Console</a>.
          </Brief>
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
      <Brief more="Papers set to “Local models only” or “Disable AI” are never sent.">When you ask about a paper, its text is sent to Anthropic.</Brief>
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

export const settingsTabs = [
  { id: "ai", label: "AI and usage" },
  { id: "literature", label: "Literature" },
  { id: "data", label: "Library and data" },
  { id: "keys", label: "Appearance and keys" },
] as const;
type SettingsTab = (typeof settingsTabs)[number]["id"];

const day = (iso: string) => {
  const then = new Date(iso);
  const days = Math.round((new Date().setHours(0, 0, 0, 0) - new Date(then).setHours(0, 0, 0, 0)) / 86_400_000);
  return days === 0 ? "today" : days === 1 ? "yesterday" : then.toLocaleDateString(undefined, { month: "short", day: "numeric" });
};

/** Whether everything is set up, at a glance; each part leads to its tab (M86). */
function SettingsStatus({ settings }: { settings: AiSettings | undefined }) {
  const contact = useQuery({ queryKey: contactKey, queryFn: ({ signal }) => libraryRequest("/api/contact", contactSchema, { signal }), retry: false });
  const link = useLibraryLink();
  const storage = useQuery({ queryKey: ["reader-storage"], queryFn: ({ signal }) => libraryRequest("/api/storage", readerStorageSchema, { signal }), retry: false });
  const model = settings?.connection.models.find(({ id }) => id === settings.model)?.name ?? settings?.model;
  const latest = storage.data?.backups.map(({ createdAt }) => createdAt).sort().at(-1);
  // ok: set up; false: needs doing; null: optional and not set.
  const parts: { ok: boolean | null; text: string; tab: SettingsTab }[] = [];
  if (settings) parts.push(settings.connection.localModel ? { ok: true, text: `Local model ${settings.connection.localModel.model}`, tab: "ai" }
    : settings.provider ? { ok: true, text: `Claude connected${model ? ` (${model})` : ""}`, tab: "ai" } : { ok: false, text: "Claude not connected", tab: "ai" });
  if (contact.data) parts.push(contact.data.email ? { ok: true, text: "PubMed ready", tab: "literature" } : { ok: false, text: "PubMed needs an email", tab: "literature" });
  if (link.data) parts.push({ ok: link.data.prefix ? true : null, text: link.data.prefix ? "Library link set" : "No library link", tab: "literature" });
  if (storage.data) parts.push(latest ? { ok: true, text: `Last backup ${day(latest)}`, tab: "data" } : { ok: false, text: "No backup yet", tab: "data" });
  if (!parts.length) return null;
  return (
    <ul className="settings-status" aria-label="Setup">
      {parts.map(({ ok, text, tab }) => (
        <li key={text} data-ok={ok ?? "optional"}><a href={`/settings?tab=${tab}`}><span aria-hidden="true">●</span> {text}</a></li>
      ))}
    </ul>
  );
}

/**
 * Settings (M86): four tabs, a line saying whether everything is set up, and Usage inside "AI and usage".
 * The tab is in the address, so Back returns to it and a link can name it.
 */
export default function Settings({ tab: asked, showUsage = false }: { tab: string | null; showUsage?: boolean }) {
  const account = useAccount();
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    retry: false,
  });
  const tab = settingsTabs.find(({ id }) => id === asked)?.id ?? "ai";
  const label = settingsTabs.find(({ id }) => id === tab)!.label;
  const cost = settings.data && settings.data.costMicros > 0 ? formatCost(settings.data.costMicros) : null;

  return (
    <main className="library settings-page">
      <header className="page-heading"><h1>Settings</h1></header>
      <SettingsStatus settings={settings.data} />
      <div className="settings-layout">
        <nav className="settings-tabs" aria-label="Settings sections">
          {settingsTabs.map(({ id, label: name }) => (
            <a key={id} href={`/settings?tab=${id}`} aria-current={id === tab ? "page" : undefined}>
              <span>{name}</span>{id === "ai" && cost && <small>{cost}</small>}
            </a>
          ))}
        </nav>
        <div className="settings-sections" role="region" aria-label={label}>
          {tab === "ai" && (
            <>
              {settings.isPending && <p role="status">Loading AI settings…</p>}
              {settings.isError && (
                <p role="alert" className="reading-error">
                  {settings.error.message}{" "}
                  <button type="button" className="text-action" onClick={() => void settings.refetch()}>Retry</button>
                </p>
              )}
              {settings.data && <ClaudeConnection settings={settings.data} />}
              <UsagePanel showDetails={showUsage} />
              {settings.data && !account && <LocalModelSettings settings={settings.data} />}
            </>
          )}
          {tab === "literature" && (
            <>
              <YourEmail />
              <section className="ai-settings-card" aria-labelledby="ncbi-title">
                <div className="settings-title"><h2 id="ncbi-title">NCBI key</h2><span className="status-label" data-status="queued">Optional</span></div>
                <NcbiKey />
              </section>
              <SeparateCrossref />
              <LibraryLink />
            </>
          )}
          {tab === "data" && (
            <>
              <StorageSettings />
              <RecentlyDeleted />
            </>
          )}
          {tab === "keys" && (
            <>
              <Appearance />
              <KeyboardGuide />
            </>
          )}
        </div>
      </div>
    </main>
  );
}

/** Crossref's own card, only when it has an email of its own, different from the one above (set before M86 or in .env). */
function SeparateCrossref() {
  const contact = useQuery({ queryKey: contactKey, queryFn: ({ signal }) => libraryRequest("/api/contact", contactSchema, { signal }), retry: false });
  const services = useServices();
  if (!contact.data || !services.data) return null;
  const { crossref } = services.data;
  const separate = (!!crossref.email && crossref.email !== contact.data.email) || crossref.source === "environment";
  return separate ? <CrossrefContact /> : null;
}
