import { useCallback, useEffect, useState } from "react";

const step = 100;

function scroller(element: Element) {
  for (let parent = element.parentElement; parent; parent = parent.parentElement) {
    if (/auto|scroll/.test(getComputedStyle(parent).overflowY)) return parent;
  }
  return null;
}

/**
 * Draw a long list in parts, so thousands of rows do not slow down opening, typing, or scrolling.
 * Put `end` on an element after the last row. A change of `reset` starts again from the top.
 */
export function useGrowingList<Item>(items: Item[], reset: string) {
  const [state, setState] = useState({ reset, count: step });
  const count = state.reset === reset ? state.count : step;
  const [marker, setMarker] = useState<Element | null>(null);
  const end = useCallback((element: Element | null) => setMarker(element), []);

  useEffect(() => {
    if (!marker || count >= items.length) return;
    const observer = new IntersectionObserver((entries) => {
      if (entries.some((entry) => entry.isIntersecting)) setState({ reset, count: count + step });
    }, { root: scroller(marker), rootMargin: "1500px 0px" });
    observer.observe(marker);
    return () => observer.disconnect();
  }, [marker, count, items.length, reset]);

  return { shown: items.length > count ? items.slice(0, count) : items, end, more: count < items.length };
}
