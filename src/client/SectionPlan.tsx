import { useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowDown, ArrowUp, GripVertical, Trash2 } from "lucide-react";
import { useEffect, useRef, useState } from "react";
import { ownTextConsentCode, ownTextConsentSchema } from "../shared/manuscript-assist";
import { manuscriptPlanSchema, newPlanSchema, type ManuscriptPlan, type PlanItem } from "../shared/manuscript-plan";
import type { ProjectDetails } from "../shared/projects";
import { fetchReader, libraryJson, libraryRequest } from "./libraryRequest";
import type { Assist, AssistState } from "./manuscriptAssist";
import { providerLabel } from "./ownTextWording";
import { comparisonLine, editsOf, moveItem, nextItem, usesLine } from "./sectionPlans";

/** A paragraph's place travels under Reader's own type, never as plain text, so a drop on the page cannot type it into the text. */
const dragType = "application/x-reader-plan-paragraph";

const plural = (count: number, one: string, many: string) => `${count} ${count === 1 ? one : many}`;

function leftOut(dropped: number, skippedPapers: number) {
  const parts = [];
  if (dropped) parts.push(`Left out ${plural(dropped, "paragraph or comparison", "paragraphs or comparisons")} that used a note or a number not in your evidence.`);
  if (skippedPapers) parts.push(`Left out ${plural(skippedPapers, "paper whose", "papers whose")} AI setting does not allow Claude.`);
  return parts.join(" ") || null;
}

async function failure(response: Response | null, fallback: string) {
  const data = await response?.json().catch(() => undefined) as { error?: unknown; code?: unknown } | undefined;
  return { message: typeof data?.error === "string" ? data.error : fallback, code: data?.code };
}

/**
 * Plan a section (M59) beside the page: Claude lists the paragraphs of the section the cursor is in, each with what it
 * says, the notes it uses and, in a Discussion, how the owner's result compares. The owner drags, unticks or deletes
 * paragraphs; Write next drafts the next ticked one into the page for Keep or Discard.
 */
export default function SectionPlan({ project, assist, claude }: { project: ProjectDetails; assist: Assist; claude: AssistState }) {
  const api = `/api/projects/${project.id}/manuscript/plans`;
  const key = ["manuscript-plans", project.id];
  const queryClient = useQueryClient();
  const plans = useQuery({ queryKey: key, queryFn: ({ signal }) => libraryRequest(api, manuscriptPlanSchema.array(), { signal }) });
  const [planning, setPlanning] = useState(false);
  const [confirming, setConfirming] = useState(false);
  const [consent, setConsent] = useState<string | null>(null);
  const [notice, setNotice] = useState<string | null>(null);
  const [problem, setProblem] = useState<string | null>(null);
  const [dragged, setDragged] = useState<number | null>(null);
  // The owner's edits are sent one after another, so the last one always wins.
  const queue = useRef<Promise<unknown>>(Promise.resolve());

  // A tick or a move shows at once: the list is held here and follows the server's copy when that changes.
  const [local, setLocal] = useState<ManuscriptPlan[] | undefined>(undefined);
  useEffect(() => { setLocal(plans.data); }, [plans.data]);
  const section = claude.section;
  const plan = (local ?? plans.data)?.find((candidate) => candidate.section === section);

  function put(next: ManuscriptPlan) {
    const replace = (current: ManuscriptPlan[] | undefined) => current?.map((known) => known.id === next.id ? next : known);
    setLocal(replace);
    queryClient.setQueryData<ManuscriptPlan[]>(key, replace);
    queue.current = queue.current.then(async () => {
      const response = await fetchReader(`${api}/${next.id}`, libraryJson("PUT", { items: editsOf(next.items) })).catch(() => null);
      if (!response?.ok) {
        setProblem((await failure(response, "Reader could not save the plan.")).message);
        void queryClient.invalidateQueries({ queryKey: key });
      }
    });
  }
  const save = (items: PlanItem[]) => { if (plan) put({ ...plan, items }); };

  // A kept paragraph marks its item written, whichever section the cursor is in by then.
  useEffect(() => assist.onKept(({ planId, itemId }) => {
    const owner = queryClient.getQueryData<ManuscriptPlan[]>(["manuscript-plans", project.id])?.find(({ id }) => id === planId);
    if (owner) put({ ...owner, items: owner.items.map((item) => item.id === itemId ? { ...item, written: true } : item) });
  }), [assist, project.id]);

  async function makePlan(allow = false) {
    if (!section) return;
    setPlanning(true);
    setProblem(null);
    setNotice(null);
    setConfirming(false);
    try {
      if (allow) {
        const allowed = await fetchReader(`/api/projects/${project.id}/own-text-consent`, libraryJson("PUT", { allow: true })).catch(() => null);
        if (!allowed?.ok) {
          setProblem((await failure(allowed, "Reader could not save your permission.")).message);
          return;
        }
        setConsent(null);
      }
      const response = await fetchReader(api, libraryJson("POST", { section, noteIds: claude.noteIds, paperIds: claude.paperIds })).catch(() => null);
      if (!response?.ok) {
        const { message, code } = await failure(response, "Reader could not plan this section.");
        if (response?.status === 403 && code === ownTextConsentCode) {
          const known = await fetchReader(`/api/projects/${project.id}/own-text-consent`).catch(() => null);
          const parsed = ownTextConsentSchema.safeParse(await known?.json().catch(() => undefined));
          setConsent(providerLabel(parsed.success ? parsed.data.provider : null));
        } else setProblem(message);
        return;
      }
      const made = newPlanSchema.parse(await response.json());
      const { dropped, skippedPapers, ...stored } = made;
      queryClient.setQueryData<ManuscriptPlan[]>(key, (current) => [...(current ?? []).filter((known) => known.section !== made.section), stored]);
      setNotice(leftOut(dropped, skippedPapers));
    } catch {
      setProblem("Reader received an unexpected response. Try again.");
    } finally {
      setPlanning(false);
    }
  }

  async function deletePlan() {
    if (!plan) return;
    const response = await fetchReader(`${api}/${plan.id}`, { method: "DELETE" }).catch(() => null);
    if (!response?.ok && response?.status !== 404) {
      setProblem((await failure(response, "Reader could not delete the plan.")).message);
      return;
    }
    for (const item of plan.items) assist.dropPlanItem(item.id);
    queryClient.setQueryData<ManuscriptPlan[]>(key, (current) => current?.filter(({ id }) => id !== plan.id));
    setNotice(null);
  }

  const planned = new Map(claude.planned.map((entry) => [entry.itemId, entry]));
  const next = plan ? nextItem(plan.items, new Set(planned.keys())) : undefined;
  const writing = plan?.items.find(({ id }) => planned.get(id)?.working);

  return (
    <section className="section-plan" aria-label="Plan a section">
      <div className="section-plan-heading">
        <h3>{plan ? `Plan: ${plan.section}` : "Plan a section"}</h3>
        {!plan && (
          <button type="button" className="secondary-action" disabled={!section || planning} onClick={() => void makePlan()}>
            {planning ? "Claude is planning…" : "Plan this section"}
          </button>
        )}
      </div>
      {!plan && !consent && (
        <p className="project-meta">
          {section ? "Claude lists the paragraphs in order from the ticked notes and papers, or from all of them when none is ticked." : "Put the cursor in the Introduction or the Discussion to plan it."}
        </p>
      )}
      {consent && (
        <div className="section-plan-consent">
          <p>Claude compares your Results with these papers. Your Results are sent to {consent}. You can turn this off in Edit project.</p>
          <div className="project-actions">
            <button type="button" className="primary-action" disabled={planning} onClick={() => void makePlan(true)}>Allow and plan</button>
            <button type="button" className="text-action" onClick={() => setConsent(null)}>Not now</button>
          </div>
        </div>
      )}
      {notice && <p className="project-meta" role="status">{notice}</p>}
      {problem && <p className="reading-error" role="alert">{problem}</p>}
      {plan && (
        <>
          <ol className="section-plan-items" aria-label={`Paragraphs for ${plan.section}`}>
            {plan.items.map((item, index) => {
              const entry = planned.get(item.id);
              const status = item.written ? "Written" : entry ? (entry.working ? "Writing…" : "Waiting in the page") : null;
              const compares = comparisonLine(item.comparisons, project.papers);
              return (
                <li key={item.id} className="section-plan-item" draggable data-dragging={dragged === index || undefined} data-included={item.included}
                  onDragStart={(event) => {
                    setDragged(index);
                    event.dataTransfer.effectAllowed = "move";
                    event.dataTransfer.setData(dragType, String(index));
                  }}
                  onDragEnd={() => setDragged(null)}
                  onDragOver={(event) => {
                    if (!event.dataTransfer.types.includes(dragType)) return;
                    event.preventDefault();
                    event.dataTransfer.dropEffect = "move";
                  }}
                  onDrop={(event) => {
                    if (!event.dataTransfer.types.includes(dragType)) return;
                    event.preventDefault();
                    const from = Number(event.dataTransfer.getData(dragType));
                    setDragged(null);
                    if (Number.isInteger(from)) save(moveItem(plan.items, from, index));
                  }}>
                  <GripVertical size={14} className="section-plan-grip" aria-hidden="true" />
                  <input type="checkbox" aria-label="Include this paragraph" checked={item.included}
                    onChange={(event) => save(plan.items.map((other) => other.id === item.id ? { ...other, included: event.target.checked } : other))} />
                  <div className="section-plan-text">
                    <p>{item.says}</p>
                    {compares && <p className="section-plan-compare">{compares}</p>}
                    <p className="project-meta">{usesLine(item.unitIds, project.notes, project.papers)}</p>
                    {status && (
                      <p className="section-plan-status" data-status={status}>
                        {status}
                        {item.written && (
                          <>{" "}<button type="button" className="text-action"
                            onClick={() => save(plan.items.map((other) => other.id === item.id ? { ...other, written: false } : other))}>Mark as not written</button></>
                        )}
                      </p>
                    )}
                  </div>
                  <div className="section-plan-tools">
                    <button type="button" className="icon-action" aria-label="Move up" title="Move up" disabled={index === 0}
                      onClick={() => save(moveItem(plan.items, index, index - 1))}><ArrowUp size={14} aria-hidden="true" /></button>
                    <button type="button" className="icon-action" aria-label="Move down" title="Move down" disabled={index === plan.items.length - 1}
                      onClick={() => save(moveItem(plan.items, index, index + 1))}><ArrowDown size={14} aria-hidden="true" /></button>
                    <button type="button" className="icon-action" aria-label="Delete paragraph" title="Delete paragraph"
                      onClick={() => {
                        assist.dropPlanItem(item.id);
                        save(plan.items.filter((other) => other.id !== item.id));
                      }}><Trash2 size={14} aria-hidden="true" /></button>
                  </div>
                </li>
              );
            })}
          </ol>
          <div className="project-actions section-plan-actions">
            {writing ? (
              <button type="button" className="secondary-action" onClick={() => assist.dropPlanItem(writing.id)}>Stop</button>
            ) : (
              <button type="button" className="primary-action" disabled={!next} title={next ? undefined : "Every ticked paragraph is written or waiting in the page."}
                onClick={() => { if (next) assist.writePlanItem(plan, next.id); }}>Write next</button>
            )}
            {confirming ? (
              <>
                <span className="project-meta">Replace this plan? Your changes to it are lost.</span>
                <button type="button" className="secondary-action" disabled={planning} onClick={() => void makePlan()}>Replace plan</button>
                <button type="button" className="text-action" onClick={() => setConfirming(false)}>Cancel</button>
              </>
            ) : (
              <button type="button" className="text-action" disabled={planning} onClick={() => setConfirming(true)}>{planning ? "Claude is planning…" : "Plan again"}</button>
            )}
            <button type="button" className="text-action" onClick={() => void deletePlan()}>Delete plan</button>
          </div>
        </>
      )}
    </section>
  );
}
