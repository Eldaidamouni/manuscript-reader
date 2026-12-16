import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { useState } from "react";
import { ownTextConsentSchema } from "../shared/projects";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { consentQuestion, providerLabel } from "./ownTextWording";

/**
 * Whether Claude may read the owner's own Methods and Results in a project (M57, M58): one switch in Edit project and
 * one question, asked once after the owner's own text first comes into the page. Claude's block on the page and Plan
 * a section ask with the same words when a request needs it. The server checks it on every request that would send
 * that text, and a yes holds only for the AI provider it was given to.
 */

const consentKey = (projectId: string) => ["own-text-consent", projectId];

/** The project's answer, and a way to change it. */
export function useOwnTextConsent(projectId: string) {
  const queryClient = useQueryClient();
  const route = `/api/projects/${projectId}/own-text-consent`;
  const consent = useQuery({
    queryKey: consentKey(projectId),
    queryFn: ({ signal }) => libraryRequest(route, ownTextConsentSchema, { signal }),
    staleTime: 0,
  });
  const answer = useMutation({
    mutationFn: (allowed: boolean) => libraryRequest(route, ownTextConsentSchema, libraryJson("PUT", { allow: allowed })),
    onSuccess: (saved) => queryClient.setQueryData(consentKey(projectId), saved),
  });
  return { consent, answer };
}

/** The switch in Edit project. It saves at once. */
export function OwnTextSwitch({ projectId }: { projectId: string }) {
  const { consent, answer } = useOwnTextConsent(projectId);
  // The box shows the choice at once; it goes back to the saved answer if saving fails.
  const [choice, setChoice] = useState<boolean | null>(null);
  const allowed = choice ?? consent.data?.allowed ?? false;
  return (
    <section className="own-text-switch" aria-label="Your own text">
      <label>
        <input type="checkbox" checked={allowed} disabled={!consent.data || answer.isPending || (!allowed && consent.data.provider === null)}
          onChange={(event) => {
            setChoice(event.target.checked);
            answer.mutate(event.target.checked, { onSettled: () => setChoice(null) });
          }} />
        Claude may read your Methods and Results
      </label>
      <small>
        {consent.data?.provider === null && !allowed
          ? "Set up Claude in Settings first."
          : `They are sent to ${providerLabel(consent.data?.provider)} when Claude helps write. Off until you allow it; Reader asks again if you switch to another AI provider.`}
      </small>
      {(consent.isError || answer.isError) && (
        <p role="alert" className="reading-error">{(answer.error ?? consent.error)?.message}</p>
      )}
    </section>
  );
}

/**
 * The question asked once per project, after the owner's own text first comes into the page. Either answer is kept,
 * so it is not asked again; Edit project can change it.
 */
export function ConsentQuestion({ projectId }: { projectId: string }) {
  const { consent, answer } = useOwnTextConsent(projectId);
  if (answer.data) {
    return (
      <p className="own-text-answer" role="status">
        {answer.data.allowed
          ? "Claude may read your Methods and Results in this project. You can turn this off in Edit project."
          : "Claude will not read your Methods and Results in this project. You can allow it in Edit project."}
      </p>
    );
  }
  // Asked once per project, and only when Claude is set up to read anything.
  if (!consent.data || consent.data.answeredAt !== null || consent.data.provider === null) return null;
  return (
    <section className="own-text-question" aria-label="Claude and your own text">
      <p>{consentQuestion(consent.data.provider)}</p>
      <div className="project-actions">
        <button type="button" className="primary-action" disabled={answer.isPending} onClick={() => answer.mutate(true)}>Allow</button>
        <button type="button" className="secondary-action" disabled={answer.isPending} onClick={() => answer.mutate(false)}>Not now</button>
      </div>
      {answer.isError && <p role="alert" className="reading-error">{answer.error.message}</p>}
    </section>
  );
}
