import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ChevronLeft, ChevronRight } from "lucide-react";
import { useState } from "react";
import { aiSettingsSchema, aiUsageSchema } from "../shared/ai";
import type { AiSettings, AiUsage, UsageGroup } from "../shared/ai";
import { aiSettingsKey } from "./aiRequest";
import { libraryJson, libraryRequest } from "./libraryRequest";
import { formatCost, formatTokens } from "./money";
import "./usage.css";

const monthKey = (date: Date) => `${date.getFullYear()}-${String(date.getMonth() + 1).padStart(2, "0")}`;
const monthDate = (month: string) => new Date(Number(month.slice(0, 4)), Number(month.slice(5)) - 1, 1);
const requests = (count: number) => `${count.toLocaleString()} ${count === 1 ? "request" : "requests"}`;

function groupCost({ costMicros, unknownCostRequests, requests: count }: Pick<UsageGroup, "costMicros" | "unknownCostRequests" | "requests">) {
  if (unknownCostRequests === count && count > 0) return "Cost unknown";
  return formatCost(costMicros) + (unknownCostRequests ? " + unknown" : "");
}

function DailyChart({ usage }: { usage: AiUsage }) {
  const start = monthDate(usage.month);
  const days = new Date(start.getFullYear(), start.getMonth() + 1, 0).getDate();
  const byDay = new Map(usage.days.map((day) => [Number(day.key.slice(8)), day]));
  const peak = Math.max(...usage.days.map(({ costMicros }) => costMicros), 1);
  const [active, setActive] = useState<number | null>(null);
  const shown = active === null ? undefined : byDay.get(active);
  const name = (day: number) => new Date(start.getFullYear(), start.getMonth(), day).toLocaleDateString(undefined, { month: "short", day: "numeric" });
  const height = 120;
  const step = 100 / days;

  return (
    <section className="usage-section" aria-label="Cost by day">
      <div className="usage-section-heading">
        <h2>By day</h2>
        <span className="help-text" aria-live="polite">
          {active === null ? `Highest day ${formatCost(peak === 1 ? 0 : peak)}` : `${name(active)}: ${shown ? `${groupCost(shown)}, ${requests(shown.requests)}` : "no use"}`}
        </span>
      </div>
      <svg className="usage-chart" viewBox={`0 0 100 ${height}`} preserveAspectRatio="none" role="img"
        aria-label={`Daily cost. ${usage.days.map((day) => `${name(Number(day.key.slice(8)))} ${groupCost(day)}`).join(". ")}`}
        onMouseLeave={() => setActive(null)}>
        {Array.from({ length: days }, (_, index) => {
          const day = byDay.get(index + 1);
          const bar = day ? Math.max(2, day.costMicros / peak * (height - 6)) : 0;
          return (
            <g key={index} onMouseEnter={() => setActive(index + 1)}>
              <rect x={index * step} y={0} width={step} height={height} className="usage-hit" data-active={active === index + 1} />
              {bar > 0 && <rect x={index * step + step * 0.16} y={height - bar} width={step * 0.68} height={bar} className="usage-bar" />}
            </g>
          );
        })}
      </svg>
      <div className="usage-axis"><span>{name(1)}</span><span>{name(Math.ceil(days / 2))}</span><span>{name(days)}</span></div>
    </section>
  );
}

/** Long lists show their first few until the owner asks for all of them (M74). */
function ShowAll({ total, shown, noun, all, setAll }: { total: number; shown: number; noun: string; all: boolean; setAll: (all: boolean) => void }) {
  if (total <= shown) return null;
  return (
    <button type="button" className="secondary-action usage-more" aria-expanded={all} onClick={() => setAll(!all)}>
      {all ? "Show fewer" : `Show all ${total.toLocaleString()} ${noun}`}
    </button>
  );
}

function Breakdown({ title, groups, link, empty, first, noun }: {
  title: string; groups: UsageGroup[]; link?: (key: string) => string; empty: string; first?: number; noun?: string;
}) {
  const [all, setAll] = useState(false);
  const shown = first && !all ? groups.slice(0, first) : groups;
  return (
    <section className="usage-section" aria-label={title}>
      <h2>{title}</h2>
      {groups.length === 0 && <p className="help-text">{empty}</p>}
      <ul className="usage-list">
        {shown.map((group) => (
          <li key={group.key}>
            {link ? <a href={link(group.key)}>{group.label}</a> : <span>{group.label}</span>}
            <small>{requests(group.requests)}, {formatTokens(group.inputTokens + group.outputTokens)} tokens</small>
            <strong>{groupCost(group)}</strong>
          </li>
        ))}
      </ul>
      {first && <ShowAll total={groups.length} shown={first} noun={noun ?? "items"} all={all} setAll={setAll} />}
    </section>
  );
}

function RecentRequests({ rows }: { rows: AiUsage["recent"] }) {
  const first = 10;
  const [all, setAll] = useState(false);
  return (
    <section className="usage-section" aria-label="Recent requests">
      <h2>Recent requests</h2>
      <div className="usage-table">
        <table>
          <thead><tr><th>When</th><th>What</th><th>Tokens</th><th>Cost</th></tr></thead>
          <tbody>
            {(all ? rows : rows.slice(0, first)).map((row) => (
              <tr key={row.id}>
                <td>{new Date(row.createdAt).toLocaleString(undefined, { month: "short", day: "numeric", hour: "numeric", minute: "2-digit" })}</td>
                <td>{row.feature}{row.paperTitle && <small>{row.paperTitle}</small>}</td>
                <td>{(row.inputTokens + row.outputTokens).toLocaleString()}</td>
                <td>{row.estimated && row.costMicros !== null && "About "}{formatCost(row.costMicros)}</td>
              </tr>
            ))}
          </tbody>
        </table>
      </div>
      <ShowAll total={rows.length} shown={first} noun="requests" all={all} setAll={setAll} />
    </section>
  );
}

function Limits({ settings }: { settings: AiSettings }) {
  const queryClient = useQueryClient();
  const [dollars, setDollars] = useState(settings.monthlyCostCapMicros ? String(settings.monthlyCostCapMicros / 1_000_000) : "");
  const [tokens, setTokens] = useState(String(settings.monthlyCap ?? ""));
  const [error, setError] = useState("");
  const save = useMutation({
    mutationFn: (limits: object) => libraryRequest("/api/ai/settings", aiSettingsSchema, libraryJson("PATCH", limits)),
    onSuccess: (saved) => queryClient.setQueryData(aiSettingsKey, saved),
  });
  return (
    <section className="usage-section" aria-label="Monthly limits">
      <h2>Monthly limits</h2>
      <p className="help-text">Reader stops before a request that could pass a limit. It assumes the longest possible answer, so it may stop a little early. Leave blank for no limit.</p>
      <form className="limit-form" onSubmit={(event) => {
        event.preventDefault();
        const amount = dollars.trim() ? Number(dollars) : null;
        const count = tokens.trim() ? Number(tokens) : null;
        if (amount !== null && !(amount >= 0.01 && amount <= 100_000)) return setError("Enter a dollar limit of at least $0.01.");
        if (count !== null && !(Number.isInteger(count) && count >= 1 && count <= 100_000_000)) return setError("Enter a whole number of tokens up to 100,000,000.");
        setError("");
        save.mutate({ monthlyCostCapMicros: amount === null ? null : Math.round(amount * 1_000_000), monthlyCap: count });
      }}>
        <label className="form-field">Dollar limit
          <input type="number" min="0.01" step="0.01" inputMode="decimal" placeholder="No limit" value={dollars} onChange={(event) => { setDollars(event.target.value); save.reset(); }} /></label>
        <label className="form-field">Token limit
          <input type="number" min="1" step="1" inputMode="numeric" placeholder="No limit" value={tokens} onChange={(event) => { setTokens(event.target.value); save.reset(); }} /></label>
        <button type="submit" className="secondary-action" disabled={save.isPending}>{save.isPending ? "Saving…" : "Save limits"}</button>
      </form>
      {(error || save.error) && <p role="alert" className="reading-error">{error || save.error?.message}</p>}
      {save.isSuccess && !error && <p role="status" className="reading-status">Limits saved.</p>}
    </section>
  );
}

/**
 * This month's AI use, inside Settings' "AI and usage" tab (M86): the total and the limits, and on request the
 * breakdown by day, feature, model and paper with the latest requests.
 */
export function UsagePanel({ showDetails = false }: { showDetails?: boolean }) {
  const [details, setDetails] = useState(showDetails);
  const thisMonth = monthKey(new Date());
  const [month, setMonth] = useState(thisMonth);
  const usage = useQuery({
    queryKey: ["ai-usage", month],
    queryFn: ({ signal }) => libraryRequest(`/api/usage?month=${month}`, aiUsageSchema, { signal }),
    retry: false,
    refetchOnMount: "always",
  });
  const settings = useQuery({
    queryKey: aiSettingsKey,
    queryFn: ({ signal }) => libraryRequest("/api/ai/settings", aiSettingsSchema, { signal }),
    retry: false,
  });
  const move = (offset: number) => {
    const date = monthDate(month);
    setMonth(monthKey(new Date(date.getFullYear(), date.getMonth() + offset, 1)));
  };
  const data = usage.data;
  const limit = month === thisMonth ? settings.data?.monthlyCostCapMicros : null;
  const share = data && limit ? data.costMicros / limit : 0;

  return (
    <section className="ai-settings-card usage-page" aria-labelledby="usage-title">
      <div className="settings-title usage-title">
        <h2 id="usage-title">Usage</h2>
        <div className="month-picker">
          <button type="button" className="icon-action" aria-label="Previous month" onClick={() => move(-1)}><ChevronLeft size={18} /></button>
          <span>{monthDate(month).toLocaleDateString(undefined, { month: "long", year: "numeric" })}</span>
          <button type="button" className="icon-action" aria-label="Next month" disabled={month >= thisMonth} onClick={() => move(1)}><ChevronRight size={18} /></button>
        </div>
      </div>
      {usage.isPending && <p role="status">Loading usage…</p>}
      {usage.isError && <p role="alert" className="reading-error">{usage.error.message}</p>}
      {data && (
        <>
          <section className="usage-total" aria-label="Month total">
            <p><strong>{groupCost(data)}</strong> estimated cost</p>
            <p>{requests(data.requests)}, {data.inputTokens.toLocaleString()} tokens sent, {data.outputTokens.toLocaleString()} tokens received</p>
            {!!limit && (
              <>
                <div className="usage-meter" data-high={share >= 0.8} role="meter" aria-label="Share of monthly dollar limit"
                  aria-valuemin={0} aria-valuemax={100} aria-valuenow={Math.min(100, Math.round(share * 100))}>
                  <span style={{ width: `${Math.min(100, share * 100)}%` }} />
                </div>
                <p>{Math.round(share * 100)}% of your {formatCost(limit)} limit</p>
              </>
            )}
            <p className="help-text">Calculated from list prices for use inside Reader. Your bill in the <a href="https://platform.claude.com/usage" target="_blank" rel="noreferrer">Claude Console</a> is the final figure.
              {data.estimated && " Some token counts are estimates."}</p>
          </section>
          {settings.data && <Limits settings={settings.data} />}
          {data.requests > 0 && (
            <button type="button" className="text-action usage-details-toggle" aria-expanded={details} onClick={() => setDetails(!details)}>
              {details ? "Hide details" : "Show details: by day, feature, model and paper, and the latest requests"}
            </button>
          )}
          {data.requests === 0 ? (
            <div className="empty-state">
              <h2>No AI use this month</h2>
              <p>{settings.data?.provider ? "Open a paper and ask a question. Its cost will appear here." : "Connect Claude in Settings to start asking about your papers."}</p>
              {settings.data && !settings.data.provider && <a className="primary-action" href="#claude-title">Connect Claude</a>}
            </div>
          ) : details && (
            <>
              <DailyChart usage={data} />
              <div className="usage-columns">
                <Breakdown title="By feature" groups={data.features} empty="Nothing yet." />
                <Breakdown title="By model" groups={data.models} empty="Nothing yet." />
              </div>
              <Breakdown key={`papers-${month}`} title="By paper" groups={data.papers} link={(id) => `/paper/${id}`} empty="No requests were about a single paper." first={5} noun="papers" />
              <RecentRequests key={`recent-${month}`} rows={data.recent} />
            </>
          )}
        </>
      )}
      {/* Limits stay reachable when the month's usage cannot be loaded. */}
      {settings.data && !data && <Limits settings={settings.data} />}
    </section>
  );
}
