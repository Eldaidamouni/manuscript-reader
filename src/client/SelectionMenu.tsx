import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { useLayoutEffect, useRef, useState, type ReactNode } from "react";
import type { LibraryHighlightInput } from "../shared/library";
import { pagesOf, partOn } from "./crossPage";

const gap = 8;

/** Keep the actions beside the selected text while the page scrolls or changes size. */
export default function SelectionMenu({ viewer, selection, label = "Selection actions", marked = false, children }: {
  viewer: PDFViewer;
  selection: Pick<LibraryHighlightInput, "pageNumber" | "rects">;
  label?: string;
  /** Draw the passage, for when the browser no longer shows it as selected. */
  marked?: boolean;
  children: ReactNode;
}) {
  const menu = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const [pages, setPages] = useState<{ number: number; style: { left: number; top: number; width: number; height: number } }[]>([]);

  useLayoutEffect(() => {
    const container = viewer.container;
    function place() {
      // Beside the end of a passage that continues on the next page, where the pointer was.
      const pageNumber = pagesOf(selection).at(-1) ?? selection.pageNumber;
      const pageElement = viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;
      const element = menu.current;
      if (!pageElement || !element) return;
      const pageBox = pageElement.getBoundingClientRect();
      const frame = container.getBoundingClientRect();
      setPages(pagesOf(selection).flatMap((number) => {
        const box = (viewer.getPageView(number - 1)?.div as HTMLElement | undefined)?.getBoundingClientRect();
        return box ? [{ number, style: { left: box.left - frame.left, top: box.top - frame.top, width: box.width, height: box.height } }] : [];
      }));
      const rects = partOn(selection, pageNumber);
      const top = pageBox.top - frame.top + Math.min(...rects.map((rect) => rect.top)) * pageBox.height;
      const bottom = pageBox.top - frame.top + Math.max(...rects.map((rect) => rect.bottom)) * pageBox.height;
      const center = pageBox.left - frame.left
        + (Math.min(...rects.map((rect) => rect.left)) + Math.max(...rects.map((rect) => rect.right))) / 2 * pageBox.width;
      const { offsetWidth: width, offsetHeight: height } = element;
      const above = top - height - gap;
      const preferred = above >= gap ? above : bottom + gap;
      setPosition({
        left: Math.max(gap, Math.min(center - width / 2, container.clientWidth - width - gap)),
        top: Math.max(gap, Math.min(preferred, frame.height - height - gap)),
      });
    }
    place();
    container.addEventListener("scroll", place, { passive: true });
    const observer = new ResizeObserver(place);
    observer.observe(container);
    viewer.eventBus.on("scalechanging", place);
    return () => {
      container.removeEventListener("scroll", place);
      observer.disconnect();
      viewer.eventBus.off("scalechanging", place);
    };
  }, [viewer, selection]);

  return (
    <>
      {marked && pages.length > 0 && (
        <div className="selection-mark" aria-hidden="true">
          {pages.map(({ number, style }) => <div key={number} style={style}>
            {partOn(selection, number).map(({ left, top, right, bottom }, index) => (
              <i key={index} style={{ left: `${left * 100}%`, top: `${top * 100}%`, width: `${(right - left) * 100}%`, height: `${(bottom - top) * 100}%` }} />
            ))}
          </div>)}
        </div>
      )}
      <div ref={menu} className="selection-menu" role="toolbar" aria-label={label}
        style={position ?? { visibility: "hidden" }}>{children}</div>
    </>
  );
}
