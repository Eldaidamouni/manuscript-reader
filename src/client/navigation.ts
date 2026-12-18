import { useEffect, useState, useSyncExternalStore } from "react";
import { arrived, canGoBack, canGoForward, loaded, stepped, swipeTracker, type Direction, type HistorySpot } from "./backForward";
import { recordPlace } from "./places";

const changed = "reader-navigation";
const moved = "reader-history";
const spotKey = "reader-history";

function savedSpot(): HistorySpot | null {
  try {
    const saved = JSON.parse(sessionStorage.getItem(spotKey) ?? "null") as Partial<HistorySpot> | null;
    return typeof saved?.index === "number" && typeof saved.last === "number" ? { index: saved.index, last: saved.last } : null;
  } catch {
    return null;
  }
}

const stepOf = (state: unknown) => (state as { readerStep?: unknown } | null)?.readerStep;
let spot = loaded(stepOf(window.history.state), savedSpot(), window.history.length);

function setSpot(next: HistorySpot) {
  spot = next;
  try {
    sessionStorage.setItem(spotKey, JSON.stringify(spot));
  } catch {
    // Without storage, a reload starts counting again.
  }
  window.dispatchEvent(new Event(moved));
}

/** The browser's state for this step, with its number, so that Back and Forward know where they are. */
const stepState = () => ({ ...(window.history.state as object | null), readerStep: spot.index });

/** Change this step's address and keep its number. */
export function replaceAddress(url: string | URL) {
  window.history.replaceState(stepState(), "", url);
}

replaceAddress(window.location.href);
setSpot(spot);
window.addEventListener("popstate", (event) => setSpot(arrived(spot, stepOf(event.state))));

const here = () => window.location.pathname + window.location.search;
const scrolled = new Map<string, number>();
/** Parts of a screen that scroll on their own, such as a project's list of papers, marked with data-keep-scroll. */
type Spot = { top: number; left: number };
const panes = new Map<string, Map<string, Spot>>();
let restoring = 0;

function rememberPane(event: Event) {
  const pane = event.target;
  const name = pane instanceof HTMLElement ? pane.dataset.keepScroll : undefined;
  if (!(pane instanceof HTMLElement) || !name) return;
  const kept = panes.get(here()) ?? new Map<string, Spot>();
  kept.set(name, { top: pane.scrollTop, left: pane.scrollLeft });
  panes.set(here(), kept);
}

/** Return to where a list was scrolled. Its rows may still be loading, so keep trying briefly. */
function restoreScroll(top: number, kept: Map<string, Spot> = new Map()) {
  cancelAnimationFrame(restoring);
  window.scrollTo(0, 0);
  const inner = [...kept].filter(([, spot]) => spot.top > 0 || spot.left > 0);
  if (!top && !inner.length) return;
  const until = performance.now() + 1500;
  const stop = () => {
    cancelAnimationFrame(restoring);
    for (const event of ["wheel", "pointerdown", "keydown"]) window.removeEventListener(event, interrupted);
  };
  // Scrolling, clicking or typing takes over. The rest of a sideways swipe that led here does not.
  const interrupted = (event: Event) => {
    if (!(event instanceof WheelEvent) || Math.abs(event.deltaY) >= Math.abs(event.deltaX)) stop();
  };
  for (const event of ["wheel", "pointerdown", "keydown"]) window.addEventListener(event, interrupted, { passive: true });
  const attempt = () => {
    window.scrollTo(0, top);
    let there = Math.abs(window.scrollY - top) < 2;
    for (const [name, spot] of inner) {
      const pane = document.querySelector(`[data-keep-scroll="${name}"]`);
      pane?.scrollTo(spot.left, spot.top);
      if (!pane || Math.abs(pane.scrollTop - spot.top) >= 2 || Math.abs(pane.scrollLeft - spot.left) >= 2) there = false;
    }
    if (there || performance.now() > until) stop();
    else restoring = requestAnimationFrame(attempt);
  };
  restoring = requestAnimationFrame(attempt);
}

/** Move between screens without reloading the app. */
export function navigate(url: string) {
  const from = here();
  const target = new URL(url, window.location.href);
  // Opening the screen already shown adds no step to go back through.
  if (target.pathname + target.search === from) replaceAddress(url);
  else {
    setSpot(stepped(spot));
    window.history.pushState({ readerStep: spot.index }, "", url);
  }
  recordPlace();
  const again = here() === from;
  window.dispatchEvent(new Event(changed));
  restoreScroll(again ? 0 : scrolled.get(here()) ?? 0, again ? undefined : panes.get(here()));
}

/** Keep a screen's filters in its address, so that leaving and returning keeps them. */
export function replaceUrl(url: string | URL) {
  try {
    replaceAddress(url);
    recordPlace();
  } catch {
    // Safari limits how often an address may change. The filters still work on screen.
  }
}

/** Open another address in place of this one, as if it had been opened instead. */
export function redirect(url: string) {
  replaceAddress(url);
  recordPlace();
  window.dispatchEvent(new Event(changed));
}

const currentLocation = (returned = false) => ({
  path: window.location.pathname.replace(/\/$/, "") || "/",
  search: window.location.search,
  visit: 0,
  /** Back or Forward led here, rather than a link. */
  returned,
});

/** Follows links and Back or Forward. A screen that rewrites its own query string does not restart. */
export function useReaderLocation() {
  const [location, setLocation] = useState(currentLocation);
  useEffect(() => {
    const update = (returned = false) => setLocation((previous) => ({ ...currentLocation(returned), visit: previous.visit + 1 }));
    const goBack = () => { recordPlace(); update(true); restoreScroll(scrolled.get(here()) ?? 0, panes.get(here())); };
    const follow = () => update();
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
    window.addEventListener(changed, follow);
    window.addEventListener("popstate", goBack);
    window.addEventListener("scroll", remember, { passive: true });
    document.addEventListener("scroll", rememberPane, { capture: true, passive: true });
    document.addEventListener("click", followLink);
    return () => {
      window.removeEventListener(changed, follow);
      window.removeEventListener("popstate", goBack);
      window.removeEventListener("scroll", remember);
      document.removeEventListener("scroll", rememberPane, { capture: true });
      document.removeEventListener("click", followLink);
    };
  }, []);
  return location;
}

const subscribe = (listener: () => void) => {
  window.addEventListener(moved, listener);
  return () => window.removeEventListener(moved, listener);
};

/** Whether Back and Forward have somewhere to go. */
export function useBackForward() {
  const index = useSyncExternalStore(subscribe, () => spot.index);
  const last = useSyncExternalStore(subscribe, () => spot.last);
  return { back: canGoBack({ index, last }), forward: canGoForward({ index, last }) };
}

/** Go one step back or forward through the screens visited, if there is one. */
export function go(direction: Direction) {
  if (direction === "back" ? canGoBack(spot) : canGoForward(spot)) window.history.go(direction === "back" ? -1 : 1);
}

/** The Mac app tells the page when its Go menu, ⌘[ or ⌘], or a swipe asks to move. */
type ReaderApp = { onGo?: (listener: (direction: Direction, by: "menu" | "key" | "swipe") => void) => (() => void) | void };
const readerApp = () => (window as unknown as { readerApp?: ReaderApp }).readerApp;

const dialogOpen = () => !!document.querySelector("dialog[open]");
/** ⌘[ and ⌘] indent in the manuscript editor, so they stay there while it, or any text area, has the focus. */
const writing = () => !!document.activeElement?.closest(".cm-editor, textarea, [contenteditable='true']");
const mac = /Mac|iPhone|iPad/.test(navigator.platform);

/** Something under the pointer can still scroll that way, so the movement scrolls it. */
function scrollsSideways(target: EventTarget | null, deltaX: number) {
  if (Math.abs(deltaX) < 1) return false;
  for (let element = target instanceof Element ? target : null; element; element = element.parentElement) {
    if (element.scrollWidth <= element.clientWidth + 1) continue;
    const page = element === document.scrollingElement;
    if (!page && !/auto|scroll/.test(getComputedStyle(element).overflowX)) continue;
    const room = deltaX < 0 ? element.scrollLeft > 0 : element.scrollLeft + element.clientWidth < element.scrollWidth - 1;
    if (room) return true;
  }
  return false;
}

/**
 * ⌘[ and ⌘] in the page, and in the Mac app its Go menu and a sideways swipe with two fingers.
 * A browser has its own swipe, so the page follows the trackpad only in the app.
 */
export function useBackForwardControls() {
  useEffect(() => {
    const app = readerApp();
    const inApp = typeof app?.onGo === "function";
    const track = swipeTracker();
    let swiped = { at: -Infinity, by: "" };

    function handleKey(event: KeyboardEvent) {
      // In the app too: the Go menu shows these keys but leaves them to the page, so the editor keeps them while it has the focus.
      if (event.defaultPrevented || event.isComposing || event.altKey || event.shiftKey) return;
      if (!(mac ? event.metaKey && !event.ctrlKey : event.ctrlKey && !event.metaKey)) return;
      const direction = event.code === "BracketLeft" || event.key === "[" ? "back" : event.code === "BracketRight" || event.key === "]" ? "forward" : null;
      if (!direction || dialogOpen() || writing()) return;
      event.preventDefault();
      go(direction);
    }
    function handleWheel(event: WheelEvent) {
      const direction = track({
        deltaX: event.deltaX,
        deltaY: event.deltaY,
        time: event.timeStamp,
        blocked: event.ctrlKey || dialogOpen() || scrollsSideways(event.target, event.deltaX),
      });
      if (direction) swipe(direction, "wheel");
    }
    // A trackpad set to swipe between pages sends both the app's swipe and the wheel's movement. One step is taken.
    function swipe(direction: Direction, by: "wheel" | "app") {
      const now = performance.now();
      if (by !== swiped.by && now - swiped.at < 600) return;
      swiped = { at: now, by };
      go(direction);
    }
    const stop = app?.onGo?.((direction, by) => {
      if (dialogOpen() || (by === "key" && writing())) return;
      if (by === "swipe") swipe(direction, "app");
      else go(direction);
    });

    window.addEventListener("keydown", handleKey);
    if (inApp) window.addEventListener("wheel", handleWheel, { passive: true });
    return () => {
      window.removeEventListener("keydown", handleKey);
      window.removeEventListener("wheel", handleWheel);
      stop?.();
    };
  }, []);
}
