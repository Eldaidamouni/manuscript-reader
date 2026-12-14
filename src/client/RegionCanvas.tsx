import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { useEffect, useRef, useState } from "react";
import type { Place } from "./pdfPlaces";

/** A picture of part of a page. It is drawn only when it comes into view. */
export default function RegionCanvas({ document, place: { pageNumber, region }, width, maxHeight }: {
  document: PDFDocumentProxy;
  place: Place;
  width: number;
  maxHeight: number;
}) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [height, setHeight] = useState<number>();
  const { left, top, right, bottom } = region;

  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    let task: RenderTask | undefined;
    let disposed = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void document.getPage(pageNumber).then((page) => {
        const context = canvas.current?.getContext("2d");
        if (disposed || !context || !canvas.current) return;
        const original = page.getViewport({ scale: 1 });
        const shown = Math.min(maxHeight, width * (bottom - top) * original.height / ((right - left) * original.width));
        setHeight(shown);
        const density = Math.min(2, window.devicePixelRatio);
        const scale = width * density / ((right - left) * original.width);
        canvas.current.width = Math.round(width * density);
        canvas.current.height = Math.round(shown * density);
        const viewport = page.getViewport({ scale, offsetX: -left * original.width * scale, offsetY: -top * original.height * scale });
        task = page.render({ canvasContext: context, viewport });
        return task.promise;
      }).catch(() => undefined);
    });
    observer.observe(element);
    return () => {
      disposed = true;
      observer.disconnect();
      task?.cancel();
    };
  }, [document, pageNumber, left, top, right, bottom, width, maxHeight]);

  return <div className="region-canvas" ref={holder} style={{ width, height: height ?? Math.min(maxHeight, 96) }}><canvas ref={canvas} aria-hidden="true" /></div>;
}
