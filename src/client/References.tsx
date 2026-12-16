import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { paperSchema } from "../shared/library";
import type { Paper } from "../shared/library";
import {
  referenceMetadataSchema,
  referenceResolveSchema,
  zoteroCollectionsSchema,
  zoteroImportResultSchema,
} from "../shared/references";
import type { ReferenceDetailField, ReferenceMetadata, ReferenceResolve, ZoteroCollection } from "../shared/references";
import { libraryJson, libraryRequest } from "./libraryRequest";
import "./references.css";

const api = "/api/references";

export function ResolveReference({ resolved }: { resolved: (paper: Paper) => void }) {
  const [source, setSource] = useState<"doi" | "pmid">("doi");
  const [identifier, setIdentifier] = useState("");
  const resolve = useMutation({
    mutationFn: (input: ReferenceResolve) =>
      libraryRequest(`${api}/resolve`, paperSchema, libraryJson("POST", input)),
    onSuccess: resolved,
  });

  return (
    <section aria-label="Look up a reference">
      <p className="help-text">A DOI is looked up in Crossref and a PMID in PubMed. Only the identifier is sent.</p>
      <form className="reference-resolve-form" onSubmit={(event) => {
        event.preventDefault();
        if (resolve.isPending) return;
        const input = referenceResolveSchema.safeParse({ source, identifier });
        if (input.success) resolve.mutate(input.data);
      }}>
        <label className="form-field">
          Identifier type
          <select value={source} disabled={resolve.isPending}
            onChange={(event) => { setSource(event.target.value === "pmid" ? "pmid" : "doi"); resolve.reset(); }}>
            <option value="doi">DOI</option>
            <option value="pmid">PMID</option>
          </select>
        </label>
        <label className="form-field">
          Identifier
          <input data-first-field value={identifier} disabled={resolve.isPending} maxLength={500} required
            onChange={(event) => { setIdentifier(event.target.value); resolve.reset(); }} />
        </label>
        <button className="primary-action" type="submit" disabled={!identifier.trim() || resolve.isPending}>
          {resolve.isPending ? "Resolving…" : "Resolve reference"}
        </button>
      </form>
      {resolve.isError && <p className="reading-error" role="alert">{resolve.error.message}</p>}
    </section>
  );
}

// The form does not show volume, issue, pages or the journal abbreviation, so saving it keeps them as they are.
type MetadataDraft = Record<Exclude<keyof ReferenceMetadata, ReferenceDetailField>, string>;

export function ReferenceFields({ draft, disabled, change }: {
  draft: MetadataDraft;
  disabled: boolean;
  change: (field: keyof MetadataDraft, value: string) => void;
}) {
  return (
    <>
      <label className="form-field reference-full">
        Title
        <input data-first-field required value={draft.title} maxLength={1000} disabled={disabled}
          onChange={(event) => change("title", event.target.value)} />
      </label>
      <label className="form-field reference-full">
        Authors
        <textarea rows={3} value={draft.authors} placeholder="One author per line, in citation order"
          disabled={disabled} onChange={(event) => change("authors", event.target.value)} />
      </label>
      <label className="form-field">
        Journal
        <input value={draft.journal} maxLength={1000} disabled={disabled}
          onChange={(event) => change("journal", event.target.value)} />
      </label>
      <label className="form-field">
        Year
        <input type="number" inputMode="numeric" min="1" max="9999" value={draft.year} disabled={disabled}
          onChange={(event) => change("year", event.target.value)} />
      </label>
      <label className="form-field reference-full">
        DOI
        <input value={draft.doi} maxLength={500} disabled={disabled}
          onChange={(event) => change("doi", event.target.value)} />
      </label>
      <label className="form-field">
        PMID
        <input value={draft.pmid} maxLength={16} disabled={disabled}
          onChange={(event) => change("pmid", event.target.value)} />
      </label>
      <label className="form-field">
        PMCID
        <input value={draft.pmcid} maxLength={32} disabled={disabled}
          onChange={(event) => change("pmcid", event.target.value)} />
      </label>
      <label className="form-field reference-full">
        Abstract
        <textarea rows={5} value={draft.abstract} maxLength={500_000} disabled={disabled}
          onChange={(event) => change("abstract", event.target.value)} />
      </label>
    </>
  );
}

export function parseMetadata(draft: MetadataDraft): { value: ReferenceMetadata; error?: undefined } | { error: string } {
  const input = referenceMetadataSchema.safeParse({
    ...draft,
    authors: draft.authors.split("\n").map((author) => author.trim()).filter(Boolean),
    journal: draft.journal.trim() || null,
    year: draft.year ? Number(draft.year) : null,
    doi: draft.doi.trim() || null,
    pmid: draft.pmid.trim() || null,
    pmcid: draft.pmcid.trim() || null,
    abstract: draft.abstract.trim() ? draft.abstract : null,
  });
  if (input.success) return { value: input.data };
  const first = input.error.issues[0];
  return { error: `Check ${String(first.path[0] ?? "the reference")}. ${first.message}` };
}

export function metadataDraft(paper?: Paper): MetadataDraft {
  return {
    title: paper?.title ?? "",
    authors: paper?.authors.join("\n") ?? "",
    journal: paper?.journal ?? "",
    year: paper?.year ? String(paper.year) : "",
    doi: paper?.doi ?? "",
    pmid: paper?.pmid ?? "",
    pmcid: paper?.pmcid ?? "",
    abstract: paper?.abstract ?? "",
  };
}

export function ReferenceEditor({ done, close }: { done: (paper: Paper) => void; close: () => void }) {
  const [draft, setDraft] = useState(() => metadataDraft());
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: (metadata: ReferenceMetadata) => (
      libraryRequest(
        api,
        paperSchema,
        libraryJson("POST", metadata),
      )
    ),
    onSuccess: done,
  });

  function change(field: keyof MetadataDraft, value: string) {
    setDraft((current) => ({ ...current, [field]: value }));
    if (error) setError("");
    if (save.isError) save.reset();
  }

  return (
    <section aria-label="Paper details">
      <form className="reference-editor" onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending) return;
        const metadata = parseMetadata(draft);
        if (metadata.error !== undefined) {
          setError(metadata.error);
          return;
        }
        setError("");
        save.mutate(metadata.value);
      }}>
        <ReferenceFields draft={draft} disabled={save.isPending} change={change} />
        <div className="reference-actions reference-full">
          <button type="button" className="secondary-action" disabled={save.isPending} onClick={close}>Back</button>
          <button type="submit" className="primary-action" disabled={save.isPending || !draft.title.trim()}>
            {save.isPending ? "Saving…" : "Save reference"}
          </button>
        </div>
      </form>
      {(error || save.error) && <p className="reading-error" role="alert">{error || save.error?.message}</p>}
    </section>
  );
}

function collectionName(collection: ZoteroCollection, collections: Map<string, ZoteroCollection>) {
  const parts = [collection.name];
  const parents = new Set([collection.key]);
  for (let current = collection; current.parentKey && !parents.has(current.parentKey);) {
    const parent = collections.get(current.parentKey);
    if (!parent) break;
    parts.unshift(parent.name);
    parents.add(parent.key);
    current = parent;
  }
  return parts.join(" / ");
}

export function ZoteroImport() {
  const queryClient = useQueryClient();
  const [collectionKey, setCollectionKey] = useState("");
  const collections = useQuery({
    queryKey: ["zotero-collections"],
    queryFn: ({ signal }) => libraryRequest(`${api}/zotero/collections`, zoteroCollectionsSchema, { signal }),
    retry: false,
  });
  const run = useMutation({
    mutationFn: () => libraryRequest(
      `${api}/zotero/import`, zoteroImportResultSchema, libraryJson("POST", { collectionKey }),
    ),
    onSuccess: () => { void queryClient.invalidateQueries({ queryKey: ["papers"] }); },
  });
  const lookup = new Map(collections.data?.collections.map((collection) => [collection.key, collection]));
  const options = collections.data?.collections.map((collection) => ({
    key: collection.key, name: collectionName(collection, lookup),
  })).sort((a, b) => a.name.localeCompare(b.name));

  return (
    <section className="reference-card" aria-label="Zotero import">
      <div className="reference-section-heading">
        <p className="help-text">Reader copies citations and PDFs from Zotero on this computer.</p>
        <button type="button" className="text-action" disabled={collections.isFetching || run.isPending}
          onClick={() => void collections.refetch()}>Refresh Zotero</button>
      </div>
      {collections.isPending && <p role="status" className="reference-meta">Checking Zotero…</p>}
      {collections.isError && <p role="alert" className="reading-error">{collections.error.message}</p>}
      {collections.data?.available === false && (
        <p role="status" className="reference-meta">{collections.data.message ?? "Zotero is unavailable."}</p>
      )}
      {collections.data?.available && options?.length === 0 && <p className="reference-meta">No collections found.</p>}
      {collections.data?.available && !!options?.length && (
        <form className="zotero-form" onSubmit={(event) => {
          event.preventDefault();
          if (lookup.has(collectionKey) && !run.isPending) run.mutate();
        }}>
          <label className="form-field">
            Zotero collection
            <select value={lookup.has(collectionKey) ? collectionKey : ""} disabled={run.isPending}
              onChange={(event) => { setCollectionKey(event.target.value); run.reset(); }}>
              <option value="">Choose a collection</option>
              {options.map(({ key, name }) => <option value={key} key={key}>{name}</option>)}
            </select>
          </label>
          <button type="submit" className="primary-action" disabled={run.isPending || !lookup.has(collectionKey)}>
            {run.isPending ? "Importing…" : "Import collection"}
          </button>
        </form>
      )}
      {run.isError && <p role="alert" className="reading-error">{run.error.message}</p>}
      {run.data && (
        <p role="status" className="reading-status">
          Imported {run.data.imported} · Matched {run.data.matched} · PDFs {run.data.pdfs} · Skipped {run.data.skipped}
        </p>
      )}
    </section>
  );
}
