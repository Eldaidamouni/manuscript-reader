import { useQuery, useQueryClient } from "@tanstack/react-query";
import { useEffect, useRef } from "react";
import { aiActivitySchema } from "../shared/ai";
import { aiActivityKey, aiSettingsKey, paperAnswersKey } from "./aiRequest";
import { libraryRequest } from "./libraryRequest";
import { showToast } from "./toasts";

/** The paper whose chat is on screen. Its answers need no separate notice. */
export const visibleChat: { paperId: string | null } = { paperId: null };

/** Finished answers that were on screen. This screen can learn that they finished only after the reader has left. */
export const seenAnswers = new Set<string>();

/** Show running answers on every screen and announce the ones that finish elsewhere. */
export default function AiActivity() {
  const queryClient = useQueryClient();
  const waiting = useRef(new Set<string>());
  const activity = useQuery({
    queryKey: aiActivityKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/activity", aiActivitySchema, { signal }),
    retry: false,
    refetchInterval: ({ state }) => state.data?.some((answer) => answer.state === "pending") ? 1500 : false,
    refetchIntervalInBackground: true,
  });
  const pending = activity.data?.filter(({ state }) => state === "pending") ?? [];

  useEffect(() => {
    if (!activity.data) return;
    const finished = activity.data.filter(({ id, state }) => state !== "pending" && waiting.current.has(id));
    waiting.current = new Set(activity.data.filter(({ state }) => state === "pending").map(({ id }) => id));
    if (!finished.length) return;
    void queryClient.invalidateQueries({ queryKey: aiSettingsKey });
    for (const { paperId } of finished) void queryClient.invalidateQueries({ queryKey: paperAnswersKey(paperId) });
    for (const { id, paperId, paperTitle, question, state } of finished) {
      if (paperId === visibleChat.paperId || seenAnswers.has(id)) continue;
      showToast({
        id, href: `/paper/${paperId}?chat`, tone: state === "failed" ? "problem" : "answer",
        title: state === "failed" ? "An answer didn’t finish" : "Your answer is ready", detail: question, source: paperTitle,
      });
    }
  }, [activity.data, queryClient]);

  return (
    <>
      {pending.length > 0 && (
        <a className="activity" href={`/paper/${pending[0].paperId}?chat`} title={`Answering: ${pending[0].question}`}
          aria-label={pending.length === 1 ? "Claude is answering. Open the chat." : `${pending.length} answers in progress. Open the latest chat.`}>
          <span className="chat-dots" aria-hidden="true"><i /><i /><i /></span>
          <span className="sidebar-text">{pending.length === 1 ? "Answering…" : `${pending.length} answers in progress`}</span>
        </a>
      )}
    </>
  );
}
