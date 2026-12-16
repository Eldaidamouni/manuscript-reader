import { useEffect, useState } from "react";
import { recordPlace } from "./places";

const changed = "reader-navigation";

const here = () => window.location.pathname + window.location.search;
const scrolled = new Map<string, number>();
let restoring = 0;

/** Return to where a list was scrolled. Its rows may still be loading, so keep trying briefly. */
function restoreScroll(top: number) {
  cancelAnimationFrame(restoring);
  window.scrollTo(0, 0);
  if (!top) return;
  const until = performance.now() + 1500;
  const stop = () => {
    cancelAnimationFrame(restoring);
    for (const event of ["wheel", "pointerdown", "keydown"]) window.removeEventListener(event, stop);
  };
  for (const event of ["wheel", "pointerdown", "keydown"]) window.addEventListener(event, stop, { passive: true });
  const attempt = () => {
    window.scrollTo(0, top);
    if (Math.abs(window.scrollY - top) < 2 || performance.now() > until) stop();
    else restoring = requestAnimationFrame(attempt);
  };
  restoring = requestAnimationFrame(attempt);
}

/** Move between screens without reloading the app. */
export function navigate(url: string) {
  const from = here();
  window.history.pushState(null, "", url);
  recordPlace();
  const top = here() === from ? 0 : scrolled.get(here()) ?? 0;
  window.dispatchEvent(new Event(changed));
  restoreScroll(top);
}

/** Keep a screen's filters in its address, so that leaving and returning keeps them. */
export function replaceUrl(url: string | URL) {
  try {
    window.history.replaceState(null, "", url);
    recordPlace();
  } catch {
    // Safari limits how often an address may change. The filters still work on screen.
  }
}

/** Open another address in place of this one, as if it had been opened instead. */
export function redirect(url: string) {
  window.history.replaceState(null, "", url);
  recordPlace();
  window.dispatchEvent(new Event(changed));
}

const currentLocation = () => ({
  path: window.location.pathname.replace(/\/$/, "") || "/",
  search: window.location.search,
  visit: 0,
});

/** Follows links and Back or Forward. A screen that rewrites its own query string does not restart. */
export function useReaderLocation() {
  const [location, setLocation] = useState(currentLocation);
  useEffect(() => {
    const update = () => setLocation((previous) => ({ ...currentLocation(), visit: previous.visit + 1 }));
    const goBack = () => { const top = scrolled.get(here()) ?? 0; recordPlace(); update(); restoreScroll(top); };
    const remember = () => { scrolled.set(here(), window.scrollY); };
    recordPlace();
    function followLink(event: MouseEvent) {
      if (event.defaultPrevented || event.button !== 0 || event.metaKey || event.ctrlKey || event.shiftKey || event.altKey) return;
      const link = event.target instanceof Element ? event.target.closest("a") : null;
      if (!link || link.target || link.hasAttribute("download") || link.origin !== window.location.origin
        || link.pathname.startsWith("/api/")) return;
      event.preventDefault();
      navigate(link.pathname + link.search);
    }
    window.addEventListener(changed, update);
    window.addEventListener("popstate", goBack);
    window.addEventListener("scroll", remember, { passive: true });
    document.addEventListener("click", followLink);
    return () => {
      window.removeEventListener(changed, update);
      window.removeEventListener("popstate", goBack);
      window.removeEventListener("scroll", remember);
      document.removeEventListener("click", followLink);
    };
  }, []);
  return location;
}
