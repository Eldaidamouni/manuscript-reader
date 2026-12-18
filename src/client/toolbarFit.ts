import { useLayoutEffect, useState, type RefObject } from "react";

/**
 * Whether a toolbar's groups fit side by side in one row (M85). A width rule cannot know: a group grows when a button
 * appears (the reader's "Page 1" return button) and a pane can be dragged narrow. So the groups' own widths are measured,
 * and "rows" is returned when they would not fit; the toolbar then wraps instead of letting groups slide under each other.
 */
export function useToolbarFit(ref: RefObject<HTMLElement | null>) {
  const [fit, setFit] = useState<"row" | "rows">("row");
  useLayoutEffect(() => {
    const bar = ref.current;
    if (!bar) return;
    // A control allowed to shrink (the Find field) counts at its smallest width: the row can still hold it.
    const width = (element: Element) => {
      const style = getComputedStyle(element);
      const smallest = parseFloat(style.minWidth);
      const own = (parseFloat(style.flexShrink) || 0) > 0 && smallest > 0 ? smallest : element.getBoundingClientRect().width;
      return own + (parseFloat(style.marginLeft) || 0) + (parseFloat(style.marginRight) || 0);
    };
    // A group's width in one row: its children side by side, whatever wrapping the current layout gives them.
    const groupWidth = (group: Element) => {
      const children = [...group.children].filter((child) => getComputedStyle(child).display !== "none");
      const gap = parseFloat(getComputedStyle(group).columnGap) || 0;
      return children.reduce((sum, child) => sum + width(child), 0) + gap * Math.max(0, children.length - 1);
    };
    const measure = () => {
      const style = getComputedStyle(bar);
      const groups = [...bar.children];
      const gap = parseFloat(style.columnGap) || 0;
      const room = bar.clientWidth - (parseFloat(style.paddingLeft) || 0) - (parseFloat(style.paddingRight) || 0);
      const need = groups.reduce((sum, group) => sum + groupWidth(group), 0) + gap * Math.max(0, groups.length - 1);
      setFit(need > room + 0.5 ? "rows" : "row");
    };
    measure();
    const resized = new ResizeObserver(measure);
    resized.observe(bar);
    // A button appearing or going away changes what must fit.
    const changed = new MutationObserver(measure);
    changed.observe(bar, { childList: true, subtree: true });
    return () => {
      resized.disconnect();
      changed.disconnect();
    };
  }, [ref]);
  return fit;
}
