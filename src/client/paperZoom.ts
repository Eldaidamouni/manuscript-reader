export type Zoom = "page-width" | "page-fit" | number;
export const zoomLevels = [0.5, 0.75, 1, 1.25, 1.5, 2, 3, 4];

const keyOf = (paperId: string) => `reader-zoom:${paperId}`;

/** The zoom a paper was last read at. Every paper starts at the width of the window. */
export function readZoom(paperId: string): Zoom {
  const saved = localStorage.getItem(keyOf(paperId));
  return saved === "page-fit" ? saved : zoomLevels.find((level) => String(level) === saved) ?? "page-width";
}

export function saveZoom(paperId: string, zoom: Zoom) {
  if (zoom === "page-width") localStorage.removeItem(keyOf(paperId));
  else localStorage.setItem(keyOf(paperId), String(zoom));
}
