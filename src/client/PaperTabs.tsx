import { Plus, X } from "lucide-react";
import { useEffect, useRef } from "react";
import { navigate } from "./navigation";
import { closeTab, newTabEvent, usePaperTabs } from "./openTabs";

/** The open papers, with a way to open another. */
export default function PaperTabs({ paperId }: { paperId: string }) {
  const tabs = usePaperTabs();
  const active = useRef<HTMLDivElement>(null);
  useEffect(() => {
    // Newer browsers return a promise here, which React would take for a clean-up function.
    void active.current?.scrollIntoView({ block: "nearest", inline: "nearest" });
  }, [paperId, tabs.length]);

  function close(id: string) {
    const next = closeTab(id);
    if (id === paperId) navigate(next ? `/paper/${next.id}` : "/library");
  }
  return (
    <nav className="paper-tabs" aria-label="Open papers">
      {tabs.map(({ id, label, title }) => (
        <div key={id} data-active={id === paperId} ref={id === paperId ? active : undefined}
          onAuxClick={(event) => { if (event.button === 1) { event.preventDefault(); close(id); } }}>
          <a href={`/paper/${id}`} title={title} aria-current={id === paperId ? "page" : undefined}>{label}</a>
          <button type="button" aria-label={`Close ${label}`} title="Close" onClick={() => close(id)}><X size={13} /></button>
        </div>
      ))}
      <button type="button" className="new-tab" aria-label="Open another paper" title="Open another paper"
        onClick={() => window.dispatchEvent(new Event(newTabEvent))}><Plus size={16} /></button>
    </nav>
  );
}
