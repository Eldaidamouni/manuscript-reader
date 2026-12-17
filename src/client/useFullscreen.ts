import { useCallback, useEffect, useState } from "react";

/**
 * Nothing but the page, for reading or (M71) writing. It also works where the browser refuses real full screen.
 * `flag` names the page's data attribute that the screen's styles read.
 */
export function useFullscreen(flag: "readingFullscreen" | "writingFullscreen" = "readingFullscreen") {
  const [on, setOn] = useState(false);
  const enter = useCallback(() => {
    setOn(true);
    void document.documentElement.requestFullscreen?.().catch(() => undefined);
  }, []);
  const leave = useCallback(() => {
    setOn(false);
    if (document.fullscreenElement) void document.exitFullscreen().catch(() => undefined);
  }, []);

  useEffect(() => {
    if (!on) return;
    document.documentElement.dataset[flag] = "true";
    const changed = () => { if (!document.fullscreenElement) setOn(false); };
    const pressed = (event: KeyboardEvent) => {
      // Escape closes an open menu or dialog first.
      if (event.key === "Escape" && !document.querySelector(".selection-menu, dialog[open], .marker-tool details[open], .cm-tooltip, .citation-popover")) leave();
    };
    document.addEventListener("fullscreenchange", changed);
    window.addEventListener("keydown", pressed, true);
    return () => {
      delete document.documentElement.dataset[flag];
      document.removeEventListener("fullscreenchange", changed);
      window.removeEventListener("keydown", pressed, true);
    };
  }, [on, leave, flag]);
  // Leaving the paper, or the Write tab, also leaves full screen.
  useEffect(() => leave, [leave]);
  return { on, enter, leave };
}
