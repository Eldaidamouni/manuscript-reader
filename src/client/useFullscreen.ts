import { useCallback, useEffect, useState } from "react";

/** Reading with nothing but the page. It also works where the browser refuses real full screen. */
export function useFullscreen() {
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
    document.documentElement.dataset.readingFullscreen = "true";
    const changed = () => { if (!document.fullscreenElement) setOn(false); };
    const pressed = (event: KeyboardEvent) => {
      // Escape closes an open menu or dialog first.
      if (event.key === "Escape" && !document.querySelector(".selection-menu, dialog[open], .marker-tool details[open]")) leave();
    };
    document.addEventListener("fullscreenchange", changed);
    window.addEventListener("keydown", pressed, true);
    return () => {
      delete document.documentElement.dataset.readingFullscreen;
      document.removeEventListener("fullscreenchange", changed);
      window.removeEventListener("keydown", pressed, true);
    };
  }, [on, leave]);
  // Leaving the paper also leaves full screen.
  useEffect(() => leave, [leave]);
  return { on, enter, leave };
}
