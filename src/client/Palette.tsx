import { useRef, useState, type ReactNode } from "react";
import type { LucideIcon } from "lucide-react";
import { paperSchema } from "../shared/library";
import { libraryRequest } from "./libraryRequest";

export interface Choice { key: string; label: string; detail: string; icon: LucideIcon; extra?: ReactNode; choose: () => void }

/** All papers, or those that match a search. */
export const papersQuery = (query: string) => ({
  queryKey: ["papers", query && `q=${encodeURIComponent(query)}`],
  queryFn: ({ signal }: { signal: AbortSignal }) => libraryRequest(
    query ? `/api/papers?${new URLSearchParams({ q: query })}` : "/api/papers", paperSchema.array(), { signal }),
  retry: false,
});

/** A search field over a short list. The arrow keys move through it and Return chooses. */
export default function Palette({ label, query, setQuery, choices, loaded, placeholder = "Title, paper text, or notes" }: {
  label: string; query: string; setQuery: (query: string) => void; choices: Choice[]; loaded: boolean; placeholder?: string;
}) {
  const [active, setActive] = useState(0);
  const list = useRef<HTMLDivElement>(null);
  const selected = Math.min(active, Math.max(0, choices.length - 1));
  return (
    <>
      <input className="palette-input" type="search" data-first-field aria-label={label} value={query} placeholder={placeholder}
        onChange={(event) => { setQuery(event.target.value); setActive(0); }}
        onKeyDown={(event) => {
          if (event.key === "ArrowDown" || event.key === "ArrowUp") {
            event.preventDefault();
            const next = Math.min(choices.length - 1, Math.max(0, selected + (event.key === "ArrowDown" ? 1 : -1)));
            setActive(next);
            void list.current?.children[next]?.scrollIntoView({ block: "nearest" });
          }
          if (event.key === "Enter" && choices[selected]) {
            event.preventDefault();
            choices[selected].choose();
          }
        }} />
      <div className="palette-results" ref={list}>
        {choices.map(({ key, label: name, detail, icon: Icon, extra, choose }, index) => (
          <button type="button" key={key} data-active={index === selected} onMouseMove={() => setActive(index)} onClick={choose}>
            <Icon size={16} aria-hidden="true" /><span>{name}{extra}</span><small>{detail}</small>
          </button>
        ))}
        {loaded && choices.length === 0 && <p className="help-text">Nothing matches “{query.trim()}”.</p>}
      </div>
    </>
  );
}
