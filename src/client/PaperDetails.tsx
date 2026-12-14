import { useMutation, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { aiPolicySchema, paperSchema, paperUpdateSchema, readStatusSchema } from "../shared/library";
import type { AiPolicy, Paper, ReadStatus } from "../shared/library";
import Dialog from "./Dialog";
import { aiPolicyLabels, readStatusLabels } from "./labels";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { deletePaper, lacksDetails, lookUpDetails } from "./paperActions";
import { ReferenceFields, metadataDraft, parseMetadata } from "./References";

export default function PaperDetails({ paper, close }: { paper: Paper; close: () => void }) {
  const queryClient = useQueryClient();
  const [draft, setDraft] = useState(() => metadataDraft(paper));
  const [readStatus, setReadStatus] = useState<ReadStatus>(paper.readStatus);
  const [aiPolicy, setAiPolicy] = useState<AiPolicy>(paper.aiPolicy);
  const [tags, setTags] = useState(paper.tags.join(", "));
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: async ({ metadata, update }: { metadata: object; update: object }) => {
      await libraryRequest(`/api/references/${paper.id}`, paperSchema, libraryJson("PATCH", metadata));
      return libraryRequest(`/api/papers/${paper.id}`, paperSchema, libraryJson("PATCH", update));
    },
    onSuccess: (saved) => {
      queryClient.setQueryData(["paper", paper.id], saved);
      void queryClient.invalidateQueries({ queryKey: ["papers"] });
      close();
    },
  });

  const lookup = useMutation({
    mutationFn: () => lookUpDetails(queryClient, paper.id),
    onSuccess: ({ result, paper: found }) => {
      if (result !== "filled") return;
      // Keep anything typed in this form and fill only what is still blank.
      const filled = metadataDraft(found);
      setDraft((current) => ({
        ...current, authors: current.authors || filled.authors, journal: current.journal || filled.journal,
        year: current.year || filled.year, abstract: current.abstract || filled.abstract,
      }));
    },
  });
  const remove = useMutation({ mutationFn: () => deletePaper(queryClient, paper), onSuccess: close });
  const lookupMessage = lookup.data && {
    filled: "Details filled in from Crossref.",
    complete: "Nothing is missing.",
    no_doi: "Add a DOI first.",
    not_found: "Crossref doesn’t know this DOI.",
    different: `This DOI belongs to a different title: “${lookup.data.foundTitle}”. Check the DOI.`,
  }[lookup.data.result];

  return (
    <Dialog title="Paper details" close={close} busy={save.isPending || remove.isPending} wide>
      {paper.doi && lacksDetails(paper) && !lookup.data && (
        <p className="details-lookup">
          <span>Some details are missing.</span>
          <button type="button" className="secondary-action" disabled={lookup.isPending} onClick={() => lookup.mutate()}>
            {lookup.isPending ? "Looking up…" : "Fill in from DOI"}
          </button>
        </p>
      )}
      {lookupMessage && <p role="status" className="help-text details-lookup">{lookupMessage}</p>}
      {(lookup.error || remove.error) && <p role="alert" className="reading-error">{lookup.error?.message ?? remove.error?.message}</p>}
      <form className="reference-editor" onSubmit={(event) => {
        event.preventDefault();
        if (save.isPending) return;
        const metadata = parseMetadata(draft);
        if (metadata.error !== undefined) {
          setError(metadata.error);
          return;
        }
        const update = paperUpdateSchema.safeParse({
          readStatus, aiPolicy, tags: tags.split(",").map((tag) => tag.trim()).filter(Boolean),
        });
        if (!update.success) {
          setError("Use tags of no more than 100 characters each.");
          return;
        }
        setError("");
        save.mutate({ metadata: metadata.value, update: update.data });
      }}>
        <ReferenceFields draft={draft} disabled={save.isPending}
          change={(field, value) => { setDraft((current) => ({ ...current, [field]: value })); setError(""); }} />
        <label className="form-field">
          Read status
          <select value={readStatus} onChange={(event) => setReadStatus(readStatusSchema.parse(event.target.value))}>
            {readStatusSchema.options.map((value) => <option value={value} key={value}>{readStatusLabels[value]}</option>)}
          </select>
        </label>
        <label className="form-field">
          AI access
          <select value={aiPolicy} onChange={(event) => setAiPolicy(aiPolicySchema.parse(event.target.value))}>
            {aiPolicySchema.options.map((value) => <option value={value} key={value}>{aiPolicyLabels[value]}</option>)}
          </select>
        </label>
        <label className="form-field reference-full">
          Tags
          <input value={tags} placeholder="Separate tags with commas" onChange={(event) => setTags(event.target.value)} />
        </label>
        {paper.citekey && <p className="reference-meta reference-full">Citation key <code>{paper.citekey}</code></p>}
        {(error || save.error) && <p className="reading-error reference-full" role="alert">{error || save.error?.message}</p>}
        <div className="dialog-actions reference-full">
          <button type="button" className="text-action danger details-delete" disabled={save.isPending || remove.isPending}
            onClick={() => remove.mutate()}>Delete paper</button>
          <button type="button" className="secondary-action" disabled={save.isPending} onClick={close}>Cancel</button>
          <button type="submit" className="primary-action" disabled={save.isPending || !draft.title.trim()}>
            {save.isPending ? "Saving…" : "Save details"}
          </button>
        </div>
      </form>
    </Dialog>
  );
}
