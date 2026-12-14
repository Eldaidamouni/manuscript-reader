export interface MarkerPlace {
  /** Fractions of the page, so that the marker moves with the text when the page changes size. */
  left: number; top: number;
  /** In pixels. */
  size: number;
  /** False while the text of the page is still being laid out. */
  final: boolean;
}

interface Box { left: number; right: number; top: number; bottom: number }

/** The outer margin beside a highlight: left for the left column, right for the right one. */
export const marginOf = (rects: Box[]) =>
  Math.min(...rects.map(({ left }) => left)) + Math.max(...rects.map(({ right }) => right)) < 1 ? "left" as const : "right" as const;

/**
 * Where a note marker stands in the outer margin, level with the first line of its highlight.
 * `slot` counts the markers already at this height, which push it further out.
 * Returns undefined while the text of the page has no position.
 */
export function markerPlace(page: HTMLElement, rects: Box[], slot: number): MarkerPlace | undefined {
  const layer = page.querySelector<HTMLElement>(".textLayer");
  const spans = layer?.querySelectorAll("span[role='presentation']") ?? [];
  if (layer && spans.length && !layer.offsetWidth) return undefined;
  const frame = page.getBoundingClientRect();
  const first = rects.reduce((top, rect) => rect.top < top.top ? rect : top);
  const middle = (first.top + first.bottom) / 2 * frame.height;
  const largest = Math.min(20, Math.max(13, (first.bottom - first.top) * frame.height * 1.3));
  // Everything printed at this height, with the lines just above and below, which can be longer.
  const line = [...spans].filter((span) => span.textContent?.trim()).map((span) => span.getBoundingClientRect())
    .filter((box) => box.top - frame.top < middle + largest / 2 && box.bottom - frame.top > middle - largest / 2)
    .map((box) => ({ left: box.left - frame.left, right: box.right - frame.left }));
  const own = rects.map(({ left, right }) => ({ left: left * frame.width, right: right * frame.width }));
  const onLeft = marginOf(rects) === "left";
  const edge = onLeft ? Math.min(...[...line, ...own].map(({ left }) => left)) : Math.max(...[...line, ...own].map(({ right }) => right));
  const room = onLeft ? edge : frame.width - edge;
  // A narrow margin gets a smaller marker.
  const size = Math.max(9, Math.min(largest, room - 4));
  const gap = Math.min(8, Math.max(2, (room - size) / 3));
  const out = gap + slot * (size + 3);
  const left = Math.max(1, Math.min(frame.width - size - 1, onLeft ? edge - out - size : edge + out));
  // PDF.js adds this element when every piece of text is in its place.
  return { left: left / frame.width, top: (middle - size / 2) / frame.height, size, final: !!layer?.querySelector(".endOfContent") };
}
