import { useEffect, useState } from "react";

export type Theme = "system" | "light" | "dark";
// index.html reads the same entries before the first paint.
const themeKey = "reader-theme";
const dimKey = "reader-dim-pages";
const system = window.matchMedia("(prefers-color-scheme: dark)");

export function readTheme(): Theme {
  const saved = localStorage.getItem(themeKey);
  return saved === "light" || saved === "dark" ? saved : "system";
}

function showTheme() {
  const theme = readTheme();
  document.documentElement.dataset.theme = theme === "system" ? system.matches ? "dark" : "light" : theme;
  // Safari tints its own bars with this color.
  document.querySelector('meta[name="theme-color"]')?.setAttribute("content", getComputedStyle(document.documentElement).getPropertyValue("--side").trim());
}

export function saveTheme(theme: Theme) {
  if (theme === "system") localStorage.removeItem(themeKey);
  else localStorage.setItem(themeKey, theme);
  showTheme();
}

/** Keep up with the computer, and with a choice made in another tab. */
export function followTheme() {
  showTheme();
  system.addEventListener("change", showTheme);
  window.addEventListener("storage", showTheme);
}

/** An even shade over the pages of every paper. Their colors stay as printed. */
export function useDimPages() {
  const [dim, setDim] = useState(() => localStorage.getItem(dimKey) === "on");
  useEffect(() => {
    localStorage.setItem(dimKey, dim ? "on" : "off");
    document.documentElement.toggleAttribute("data-dim-pages", dim);
    return () => document.documentElement.removeAttribute("data-dim-pages");
  }, [dim]);
  return [dim, setDim] as const;
}
