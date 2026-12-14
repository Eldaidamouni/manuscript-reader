import { useEffect, useState } from "react";
import { closeTab } from "./openTabs";
import { saveZoom } from "./paperZoom";

const key = "reader-places";
type Places = Partial<Record<string, string>>;

/** The sidebar entry a screen belongs to. A paper is part of the Library. */
export function sectionOf(path: string) {
  if (path.startsWith("/paper/") || path === "/references") return "/library";
  return path.startsWith("/projects/") ? "/projects" : path;
}

function readPlaces(): Places {
  try {
    const places = JSON.parse(sessionStorage.getItem(key) ?? "{}") as Places;
    // The Library was at / before M36, and a window keeps its places during an update.
    if (places["/"]) {
      places["/library"] ??= places["/"].replace(/^\/(?=\?|$)/, "/library");
      if (places.list) places.list = places.list.replace(/^\/(?=\?|$)/, "/library");
      delete places["/"];
    }
    return places;
  } catch {
    return {};
  }
}

function writePlaces(places: Places) {
  try {
    sessionStorage.setItem(key, JSON.stringify(places));
  } catch {
    // Without storage, the sidebar opens each section from its start.
  }
}

/** Remember the screen now shown as the place to return to in its section. */
export function recordPlace() {
  const { pathname, search } = window.location;
  // Home always opens from its start.
  if (pathname === "/") return;
  const places = readPlaces();
  if (pathname.startsWith("/paper/")) {
    // The paper reopens where reading stopped, so a page or highlight in the address would be out of date.
    places["/library"] = pathname;
  } else {
    places[sectionOf(pathname)] = pathname + search;
    if (pathname === "/library") places.list = pathname + search;
  }
  writePlaces(places);
}

/** Do not lead back to something that was deleted. */
export function forgetPlaces(id: string) {
  closeTab(id);
  saveZoom(id, "page-width");
  writePlaces(Object.fromEntries(Object.entries(readPlaces()).filter(([, url]) => !url?.includes(id))));
}

/**
 * Where a sidebar entry leads. From another section it returns to the last place.
 * Inside the section it shows the whole list.
 */
export function sectionUrl(section: string, path: string) {
  const places = readPlaces();
  if (sectionOf(path) !== section) return places[section] ?? section;
  return path.startsWith("/paper/") ? places.list ?? section : section;
}

export function projectUrl(id: string, path: string) {
  const start = `/projects/${id}`;
  const last = readPlaces()["/projects"];
  return path !== start && last && (last === start || last.startsWith(`${start}?`)) ? last : start;
}

/** State that returns when its screen opens again in this tab. */
export function useKept<Value extends string | null>(name: string, initial: Value) {
  const stored = `reader-kept:${name}`;
  const [value, setValue] = useState<Value>(() => {
    try {
      return sessionStorage.getItem(stored) as Value ?? initial;
    } catch {
      return initial;
    }
  });
  useEffect(() => {
    try {
      if (value === null) sessionStorage.removeItem(stored);
      else sessionStorage.setItem(stored, value);
    } catch {
      // The screen still works without it.
    }
  }, [stored, value]);
  return [value, setValue] as const;
}
