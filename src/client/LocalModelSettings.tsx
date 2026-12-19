import { useMutation, useQueryClient } from "@tanstack/react-query";
import Brief from "./More";
import { useState } from "react";
import { aiConnectionResultSchema, aiSettingsSchema, defaultLocalModelUrl, type AiSettings } from "../shared/ai";
import { aiSettingsKey } from "./aiRequest";
import { libraryJson, libraryRequest } from "./libraryRequest";

const api = "/api/ai/local-model";

/** A model on this computer, such as one from Ollama. While it is on, Reader uses it instead of Claude. */
export default function LocalModelSettings({ settings }: { settings: AiSettings }) {
  const queryClient = useQueryClient();
  const saved = settings.connection.localModel;
  const [baseUrl, setBaseUrl] = useState(saved?.baseUrl ?? defaultLocalModelUrl);
  const [model, setModel] = useState(saved?.model ?? "");
  const [message, setMessage] = useState("");
  const update = (next: AiSettings) => queryClient.setQueryData(aiSettingsKey, next);
  const find = useMutation({
    mutationFn: () => libraryRequest(`${api}/test`, aiConnectionResultSchema, libraryJson("POST", { baseUrl: baseUrl.trim() })),
    onMutate: () => setMessage(""),
    onSuccess: ({ models }) => { if (models.length && !models.includes(model)) setModel(models[0]); },
  });
  const save = useMutation({
    mutationFn: () => libraryRequest(api, aiSettingsSchema, libraryJson("PUT", { baseUrl: baseUrl.trim(), model: model.trim() })),
    onMutate: () => setMessage(""),
    onSuccess: (next) => { update(next); find.reset(); setMessage(`Reader now uses ${model.trim()}.`); },
  });
  const remove = useMutation({
    mutationFn: () => libraryRequest(api, aiSettingsSchema, { method: "DELETE" }),
    onMutate: () => { setMessage(""); find.reset(); },
    onSuccess: (next) => { update(next); setMessage("Reader no longer uses the local model."); },
  });
  const busy = find.isPending || save.isPending || remove.isPending;
  const error = find.error ?? save.error ?? remove.error;
  const models = find.data?.models;
  const changed = !saved || saved.baseUrl !== baseUrl.trim() || saved.model !== model.trim();

  return (
    <section className="ai-settings-card" aria-labelledby="local-model-title">
      <div className="settings-title">
        <h2 id="local-model-title">Local AI model</h2>
        <span className="status-label" data-status={saved ? "done" : "queued"}>{saved ? "In use" : "Off"}</span>
      </div>
      <Brief more={<>
        For example through <a href="https://ollama.com" target="_blank" rel="noreferrer">Ollama</a>. Papers set to “Local models only” can use it.
        While it’s on, Reader uses it instead of Claude, and a saved Claude key stays saved. A local model can take minutes to answer about a whole paper,
        and small models make more mistakes: check answers against the page they cite.</>}>
        A model on this Mac reads papers without sending them anywhere.
      </Brief>
      {settings.connection.source === "environment" ? (
        <p className="help-text">The <code>.env</code> file sets the AI provider. Remove <code>LLM_PROVIDER</code> there and restart Reader to choose a local model here.</p>
      ) : (
        <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (!busy && model.trim() && baseUrl.trim()) save.mutate(); }}>
          <label className="form-field">
            Address
            <input value={baseUrl} disabled={busy} maxLength={500} spellCheck={false} aria-describedby="local-address-help"
              onChange={(event) => { setBaseUrl(event.target.value); find.reset(); save.reset(); setMessage(""); }} />
          </label>
          <p id="local-address-help" className="help-text">Ollama’s address is filled in. Other model apps show theirs in their settings.</p>
          <label className="form-field">
            Model
            {models?.length ? (
              <select value={model} disabled={busy} onChange={(event) => { setModel(event.target.value); setMessage(""); }}>
                {models.map((name) => <option value={name} key={name}>{name}</option>)}
              </select>
            ) : (
              <input value={model} disabled={busy} maxLength={200} spellCheck={false} placeholder="Choose Find models, or type its name"
                onChange={(event) => { setModel(event.target.value); save.reset(); setMessage(""); }} />
            )}
          </label>
          <div className="form-actions">
            <button type="submit" className="primary-action" disabled={busy || !model.trim() || !baseUrl.trim() || !changed}>{save.isPending ? "Saving…" : "Use this model"}</button>
            <button type="button" className="secondary-action" disabled={busy || !baseUrl.trim()} onClick={() => { save.reset(); find.mutate(); }}>
              {find.isPending ? "Looking…" : "Find models"}
            </button>
            {saved && <button type="button" className="text-action danger" disabled={busy} onClick={() => remove.mutate()}>Stop using it</button>}
          </div>
        </form>
      )}
      {error && <p role="alert" className="reading-error">{error.message}</p>}
      {models && <p role="status" className="reading-status">{models.length
        ? `Found ${models.length === 1 ? "1 model" : `${models.length} models`}. Choose one, then Use this model.`
        : "No models are installed at this address yet. In Ollama, download one, then choose Find models again."}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
    </section>
  );
}
