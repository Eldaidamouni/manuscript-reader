import { useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Section } from "./paperSections";
import type { Caption, Place } from "./pdfPlaces";

// These stay in the Contents panel. Few readers go to them, and the marks are for finding the science.
const backMatter = /^(?:\d{1,2}\.?\s+)?(?:data (?:availability|sharing|access)|availability of data|ethic|institutional review|(?:informed|patient) consent|author(?:s|['’]s|s['’])? (?:contribution|information|affiliation)|contribut|credit author|acknowledg|fund|financial|sources? of funding|(?:conflicts?|declarations?) of|declaration|competing|disclosure|publisher|supplement|additional (?:file|information)|supporting information|abbreviation|non-?standard abbreviation|orcid|article information|correspond|generative ai|open access|how to cite)/iu;

interface Entry { title: string; level: 1 | 2; place: Place; section?: number }

/** Where the paper's parts are, as marks beside the page. Pointing at them lists the parts over the page. */
export default function Outline({ sections, captions, at, visit }: {
  sections: Section[]; captions: Caption[];
  /** The section being read. */
  at: number;
  visit: (place: Place, title: string, section?: number) => void;
}) {
  const [open, setOpen] = useState(false);
  // A title that is cut off opens in full when the pointer rests on it. Doing so at once would move the rows below.
  const [full, setFull] = useState(-1);
  const timer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const card = useRef<HTMLDivElement>(null);
  const wait = (run: () => void, delay: number) => { clearTimeout(timer.current); timer.current = setTimeout(run, delay); };
  useEffect(() => () => clearTimeout(timer.current), []);
  const close = () => { clearTimeout(timer.current); setOpen(false); setFull(-1); };

  useLayoutEffect(() => {
    const element = card.current;
    const row = element?.querySelector<HTMLElement>("[aria-current]");
    if (open && element && row) element.scrollTop = row.offsetTop - element.clientHeight / 2;
  }, [open]);

  const parts = sections.map((section, index): Entry => ({ ...section, section: index })).filter(({ title }) => !backMatter.test(title));
  const groups = (["figure", "table"] as const).map((kind) => ({
    name: kind === "figure" ? "Figures" : "Tables",
    entries: captions.filter((caption) => caption.kind === kind).map(({ label, title, place }): Entry => ({ title: title ? `${label}. ${title}` : label, level: 2, place })),
  })).filter(({ entries }) => entries.length > 0);
  const count = parts.length + groups.reduce((sum, { entries }) => sum + entries.length + 1, 0);
  if (!count) return null;

  let row = -1;
  const list = (entries: Entry[]) => entries.map((entry) => {
    row += 1;
    const index = row;
    return (
      <button type="button" key={index} data-level={entry.level} data-full={full === index || entry.section !== undefined} aria-current={entry.section === at ? "true" : undefined}
        onPointerEnter={() => wait(() => setFull(index), 400)} onFocus={() => setFull(index)}
        onClick={() => { close(); visit(entry.place, entry.section === undefined ? entry.title.split(". ")[0] : entry.title, entry.section); }}>
        <span>{entry.title}</span><small>{entry.place.pageNumber}</small>
      </button>
    );
  });
  return (
    <nav className="outline" aria-label="Outline"
      onPointerEnter={(event) => { if (event.pointerType !== "touch") wait(() => setOpen(true), 120); }}
      onPointerLeave={(event) => { if (event.pointerType !== "touch") wait(close, 250); }}
      onBlur={(event) => { if (!event.currentTarget.contains(event.relatedTarget)) close(); }}
      onKeyDown={(event) => { if (event.key === "Escape" && open) { event.stopPropagation(); close(); } }}>
      <button type="button" className="outline-marks" aria-label="Outline of this paper" aria-expanded={open} style={{ gap: `min(0.5rem, ${(55 / count).toFixed(2)}vh)` }}
        onClick={() => setOpen(true)}>
        {parts.map(({ level, section }) => <i key={section} data-level={level} data-current={section === at} />)}
        {groups.map(({ name, entries }) => [<i key={name} data-level={1} data-group />, ...entries.map((_, index) => <i key={`${name}-${index}`} data-level={2} />)])}
      </button>
      {open && (
        <div className="outline-card" ref={card} onPointerEnter={() => clearTimeout(timer.current)}>
          {list(parts)}
          {groups.map(({ name, entries }) => <section key={name} aria-label={name}><h2>{name}</h2>{list(entries)}</section>)}
        </div>
      )}
    </nav>
  );
}
