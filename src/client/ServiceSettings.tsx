import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { serviceSettingsSchema, type ServiceSettings } from "../shared/library";
import { useAccount } from "./account";
import { libraryJson, libraryRequest } from "./libraryRequest";

const servicesKey = ["contact-services"];

function useServices() {
  return useQuery({ queryKey: servicesKey, queryFn: ({ signal }) => libraryRequest("/api/contact/services", serviceSettingsSchema, { signal }), retry: false });
}

function useSave<Value>(path: string, body: (value: Value) => object) {
  const queryClient = useQueryClient();
  return useMutation({
    mutationFn: (value: Value) => libraryRequest(path, serviceSettingsSchema, libraryJson("PUT", body(value))),
    onSuccess: (saved: ServiceSettings) => queryClient.setQueryData(servicesKey, saved),
  });
}

/** The key is never sent back to the page. Settings learns only whether one is saved. */
export function NcbiKey() {
  const account = useAccount();
  const services = useServices();
  const [typed, setTyped] = useState("");
  const [message, setMessage] = useState("");
  const save = useSave("/api/contact/ncbi-key", (apiKey: string | null) => ({ apiKey }));
  if (!services.data) return services.isError ? <p role="alert" className="reading-error">{services.error.message}</p> : null;
  const { source } = services.data.ncbiKey;
  const key = typed.trim();
  const store = (apiKey: string | null) => save.mutate(apiKey, {
    onSuccess: () => { setTyped(""); setMessage(apiKey ? "Key saved. PubMed now answers Reader faster." : "Key removed."); },
  });
  return (
    <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (key && !save.isPending) store(key); }}>
      <label className="form-field">
        NCBI API key (optional)
        <input type="password" autoComplete="off" spellCheck={false} maxLength={200} value={typed} disabled={save.isPending}
          aria-describedby="ncbi-key-help" placeholder={source === "saved" ? "A key is saved" : source === "environment" ? "A key is set in the .env file" : ""}
          onChange={(event) => { setTyped(event.target.value); setMessage(""); save.reset(); }} />
      </label>
      <p id="ncbi-key-help" className="help-text">With a free key from your NCBI account, PubMed answers up to 10 requests a second instead of 3, so long searches finish sooner.
        Create one under Account settings at <a href="https://www.ncbi.nlm.nih.gov/account/settings/" target="_blank" rel="noreferrer">ncbi.nlm.nih.gov</a>.
        {account ? " It’s encrypted on the server and sent only to NCBI." : " It’s kept in a private file on this computer, left out of backups and archives, and sent only to NCBI."}
        {source === "environment" && " A key saved here replaces the one in the .env file."}</p>
      <div className="form-actions">
        <button type="submit" className="secondary-action" disabled={save.isPending || !key}>{save.isPending ? "Saving…" : "Save key"}</button>
        {source === "saved" && <button type="button" className="text-action danger" disabled={save.isPending} onClick={() => store(null)}>Remove key</button>}
      </div>
      {save.isError && <p role="alert" className="reading-error">{save.error.message}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
    </form>
  );
}

export function CrossrefContact() {
  const services = useServices();
  const [typed, setTyped] = useState<string | null>(null);
  const [message, setMessage] = useState("");
  const save = useSave("/api/contact/crossref", (email: string | null) => ({ email }));
  if (!services.data) return services.isError ? <p role="alert" className="reading-error">{services.error.message}</p> : null;
  const { email, source } = services.data.crossref;
  const value = typed ?? email ?? "";
  const store = (next: string | null) => save.mutate(next, {
    onSuccess: () => { setTyped(null); setMessage(next ? "Saved." : "Email removed."); },
  });
  return (
    <section className="ai-settings-card" aria-labelledby="crossref-title">
      <div className="settings-title">
        <h2 id="crossref-title">Crossref</h2>
        <span className="status-label" data-status={email ? "done" : "queued"}>{email ? "Ready" : "Optional"}</span>
      </div>
      <form className="connection-form" onSubmit={(event) => { event.preventDefault(); if (value.trim() && !save.isPending) store(value.trim()); }}>
        <label className="form-field">
          Your email
          <input type="email" autoComplete="email" maxLength={254} value={value} disabled={save.isPending} aria-describedby="crossref-help"
            onChange={(event) => { setTyped(event.target.value); setMessage(""); save.reset(); }} />
        </label>
        <p id="crossref-help" className="help-text">Crossref fills in a paper’s title, authors, and journal from its DOI. With your email, it answers from a faster service kept for people who say who they are. It is sent only to Crossref.
          {source === "environment" && " This one comes from the .env file."}</p>
        <div className="form-actions">
          <button type="submit" className="primary-action" disabled={save.isPending || !value.trim() || value.trim() === email}>{save.isPending ? "Saving…" : "Save email"}</button>
          {source === "saved" && <button type="button" className="text-action danger" disabled={save.isPending} onClick={() => store(null)}>Remove email</button>}
        </div>
      </form>
      {save.isError && <p role="alert" className="reading-error">{save.error.message}</p>}
      {message && <p role="status" className="reading-status">{message}</p>}
    </section>
  );
}
