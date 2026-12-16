import { useIsMutating, useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { Fragment, useState } from "react";
import { aiSettingsSchema } from "../shared/ai";
import { projectAnswerSchema } from "../shared/projects";
import type { ProjectDetails } from "../shared/projects";
import { aiSettingsKey } from "./aiRequest";
import { requestDraft } from "./draftRequests";
import { libraryJson, libraryRequest } from "./libraryRequest";
import Markdown from "./Markdown";
import { navigate } from "./navigation";
import { noteUrl } from "./paperUrl";
import { readUnsaved, writeUnsaved } from "./unsaved";

function ProjectEvidence({ text, project }: { text: string; project: ProjectDetails }) {
  function renderText(start: number, end: number) {
    const value = text.slice(start, end);
    const parts = [];
    let position = 0;
    for (const match of value.matchAll(/\[note:([0-9A-Z]{26})\]/giu)) {
      const note = project.notes.find(({ id }) => id === match[1]);
      const paper = project.papers.find(({ id }) => id === note?.paperId);
      if (!note?.paperId) continue;
      parts.push(<Fragment key={position}>{value.slice(position, match.index)}</Fragment>);
      parts.push(<a key={`note-${match.index}`} href={noteUrl(note)} title={paper?.title}>source note</a>);
      position = match.index + match[0].length;
    }
    parts.push(<Fragment key={position}>{value.slice(position)}</Fragment>);
    return parts;
  }
  return <Markdown className="project-answer-text" text={text} renderText={renderText} />;
}

export default function ProjectAsk({ project }: { project: ProjectDetails }) {
  const queryClient = useQueryClient();
  const questionKey = `project-question:${project.id}`;
  const [question, setQuestion] = useState(() => readUnsaved<string>(questionKey) ?? "");
  function changeQuestion(value: string) {
    setQuestion(value);
    writeUnsaved(questionKey, value);
  }
  const answersKey = ["project-answers", project.id];
  const url = `/api/projects/${project.id}/ask`;
  const answers = useQuery({
    queryKey: answersKey,
    queryFn: ({ signal }) => libraryRequest(url, projectAnswerSchema.array(), { signal }),
    retry: false,
  });
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    retry: false,
  });
  const asking = useIsMutating({ mutationKey: ["ask-project", project.id] }) > 0;
  const ask = useMutation({
    mutationKey: ["ask-project", project.id],
    mutationFn: () => libraryRequest(url, projectAnswerSchema, libraryJson("POST", { question: question.trim() })),
    onSuccess: (answer) => {
      queryClient.setQueryData<(typeof answer)[]>(answersKey, (previous = []) => [
        answer, ...previous.filter((item) => item.id !== answer.id),
      ]);
      void queryClient.invalidateQueries({ queryKey: answersKey });
      void queryClient.invalidateQueries({ queryKey: aiSettingsKey });
      changeQuestion("");
    },
  });
  const disabled = asking || !project.papers.length || !settings.data?.provider;

  return (
    <section className="project-tab project-ask" aria-label="Ask AI about this project">
      <p className="help-text">Answers use the abstracts, confirmed summary values, and notes of this project’s papers, not their full text.</p>
      {settings.isError && <p role="alert" className="reading-error">{settings.error.message}</p>}
      {!project.papers.length && <p className="project-meta">Add papers first, then ask about them here.</p>}
      {settings.data && !settings.data.provider && <p className="project-meta">Connect Claude in <a href="/settings">Settings</a> to ask questions.</p>}
      <form className="project-form" onSubmit={(event) => {
        event.preventDefault();
        if (question.trim() && !disabled) ask.mutate();
      }}>
        <textarea rows={3} aria-label="Question" placeholder="Ask across the papers in this project" value={question} disabled={disabled} maxLength={10_000}
          onChange={(event) => changeQuestion(event.target.value)} />
        <button type="submit" className="primary-action" disabled={disabled || !question.trim()}>
          {asking ? "Asking…" : "Ask"}
        </button>
      </form>
      {(ask.error || answers.error) && <p role="alert" className="reading-error">{ask.error?.message ?? answers.error?.message}</p>}
      {answers.data?.map((answer) => (
        <article className="project-answer" key={answer.id}>
          <h3>{answer.question}</h3>
          <ProjectEvidence text={answer.text} project={project} />
          <div className="project-actions">
            {/* The answer waits at the end of the page, its note links turned into citations, until it is kept (M57). */}
            <button type="button" className="secondary-action" onClick={() => {
              requestDraft({ projectId: project.id, kind: "answer", answerId: answer.id });
              navigate(`/projects/${project.id}?tab=write`);
            }}>Use in Write</button>
          </div>
          {answer.issues.length > 0 && (
            <ul className="project-issues" aria-label="Answer verification issues">
              {answer.issues.map((issue, index) => <li key={index}>{issue.message}{issue.code === "missing-note" && <span>{issue.text}</span>}</li>)}
            </ul>
          )}
        </article>
      ))}
    </section>
  );
}
