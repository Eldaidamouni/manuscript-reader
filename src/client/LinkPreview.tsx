import type { PDFDocumentProxy } from "pdfjs-dist";
import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { useLayoutEffect, useRef, useState } from "react";
import type { PageLink, Place } from "./pdfPlaces";
import RegionCanvas from "./RegionCanvas";

export interface HoveredLink { link: PageLink; pageNumber: number }

/** What a link leads to, shown beside it. */
export default function LinkPreview({ document, viewer, hovered: { link, pageNumber }, place, large, name, go, openBeside, hold, release }: {
  document: PDFDocumentProxy;
  viewer: PDFViewer;
  hovered: HoveredLink;
  /** What to show. It can be larger than the spot that the link leads to. */
  place: Place | undefined;
  /** A table or figure needs room, and scrolls when it is tall. */
  large: boolean;
  name: string;
  go: () => void;
  openBeside: (place: Place) => void;
  /** Keep the preview while the pointer is on it. */
  hold: () => void;
  release: () => void;
}) {
  const box = useRef<HTMLDivElement>(null);
  const [position, setPosition] = useState<{ left: number; top: number }>();
  const { clientWidth } = viewer.container;
  const width = Math.min(large ? 760 : 440, clientWidth - 56);
  const [room, setRoom] = useState(280);

  useLayoutEffect(() => {
    const element = box.current;
    const page = viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;
    if (!element || !page) return;
    function moveBeside() {
      if (!element || !page) return;
      const frame = viewer.container.getBoundingClientRect();
      const pageBox = page.getBoundingClientRect();
      const top = pageBox.top - frame.top + link.region.top * pageBox.height;
      const bottom = pageBox.top - frame.top + link.region.bottom * pageBox.height;
      const middle = pageBox.left - frame.left + (link.region.left + link.region.right) / 2 * pageBox.width;
      // Leave space for the buttons under a tall table.
      setRoom(Math.max(120, Math.min(420, Math.max(top, frame.height - bottom) - 64)));
      const { offsetWidth, offsetHeight } = element;
      const below = bottom + 6;
      // The preview never covers the link itself.
      const fits = below + offsetHeight + 8 <= frame.height || top < frame.height - bottom;
      setPosition({
        left: Math.max(8, Math.min(middle - offsetWidth / 2, frame.width - offsetWidth - 20)),
        top: fits ? below : Math.max(8, top - offsetHeight - 6),
      });
    }
    moveBeside();
    const observer = new ResizeObserver(moveBeside);
    observer.observe(element);
    return () => observer.disconnect();
  }, [viewer, link, pageNumber]);

  return (
    <div className="link-preview" ref={box} role="dialog" aria-label="Link preview" style={position ?? { visibility: "hidden" }} onPointerEnter={hold} onPointerLeave={release}>
      {place ? (
        <>
          <div className="link-picture" style={large ? { width: width + 16, maxHeight: room } : undefined}>
            <RegionCanvas document={document} place={place} width={width} maxHeight={large ? Infinity : 280} />
          </div>
          <footer>
            <span>{name}</span>
            <button type="button" className="text-action" onClick={go}>Go there</button>
            <button type="button" className="text-action" onClick={() => openBeside(place)}>Second view</button>
          </footer>
        </>
      ) : <p>{link.url}<small>Opens in a new tab</small></p>}
    </div>
  );
}
