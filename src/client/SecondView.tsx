import { Minus, PanelBottom, PanelRight, Plus, X } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import { memo, useEffect, useLayoutEffect, useRef, useState } from "react";
import type { Caption, Place } from "./pdfPlaces";

type Size = { width: number; height: number };
export type Side = "below" | "right";

const ViewPage = memo(function ViewPage({ document, pageNumber, width, height, scale }: Size & { document: PDFDocumentProxy; pageNumber: number; scale: number }) {
  const holder = useRef<HTMLDivElement>(null);
  const canvas = useRef<HTMLCanvasElement>(null);
  const [near, setNear] = useState(false);

  useEffect(() => {
    const element = holder.current;
    if (!element) return;
    const observer = new IntersectionObserver((entries) => setNear(entries.at(-1)?.isIntersecting ?? false),
      { root: element.closest(".second-pages"), rootMargin: "60% 0px" });
    observer.observe(element);
    return () => observer.disconnect();
  }, []);

  useEffect(() => {
    const target = canvas.current;
    if (!near || !target) return;
    let task: RenderTask | undefined;
    let disposed = false;
    // Zooming quickly draws only the last size.
    const timer = setTimeout(() => {
      void document.getPage(pageNumber).then((page) => {
        const context = target.getContext("2d");
        if (disposed || !context) return;
        const viewport = page.getViewport({ scale: scale * Math.min(2, window.devicePixelRatio) });
        target.width = Math.floor(viewport.width);
        target.height = Math.floor(viewport.height);
        task = page.render({ canvasContext: context, viewport });
        return task.promise;
      }).catch(() => undefined);
    }, 60);
    return () => {
      disposed = true;
      clearTimeout(timer);
      task?.cancel();
      // Give the memory of pages far from view back.
      target.width = 0;
      target.height = 0;
    };
  }, [document, pageNumber, near, scale]);

  return (
    <div className="second-page" ref={holder} data-page={pageNumber} style={{ width, height }}>
      <canvas ref={canvas} width={0} height={0} role="img" aria-label={`Page ${pageNumber}`} />
    </div>
  );
});

/** The same paper again, to keep a table or figure in sight while reading. */
export default function SecondView({ document, target, captions, side, changeSide, close }: {
  document: PDFDocumentProxy;
  /** A new object moves the view, also to the same place. */
  target: Place;
  captions: Caption[];
  side: Side;
  changeSide: (side: Side) => void;
  close: () => void;
}) {
  const pages = useRef<HTMLDivElement>(null);
  const [sizes, setSizes] = useState<Size[]>([]);
  const [scale, setScale] = useState(1);
  const [place, setPlace] = useState(target);
  const [current, setCurrent] = useState(target.pageNumber);
  useEffect(() => setPlace(target), [target]);

  useEffect(() => {
    let mounted = true;
    void Promise.all(Array.from({ length: document.numPages }, async (_, index) => {
      const { width, height } = (await document.getPage(index + 1)).getViewport({ scale: 1 });
      return { width, height };
    })).then((all) => { if (mounted) setSizes(all); });
    return () => { mounted = false; };
  }, [document]);

  // Show the place as large as the view allows, then keep that size while scrolling.
  const shown = useRef<Place>(undefined);
  useLayoutEffect(() => {
    const container = pages.current;
    const size = sizes[place.pageNumber - 1];
    if (!container || !size) return;
    const { region } = place;
    const fitted = Math.min(3, (container.clientWidth - 16) / (size.width * Math.max(0.3, region.right - region.left)));
    if (shown.current !== place && Math.abs(fitted - scale) > 0.005) {
      setScale(fitted);
      return;
    }
    if (shown.current === place) return;
    shown.current = place;
    const element = container.querySelector<HTMLElement>(`[data-page="${place.pageNumber}"]`);
    if (!element) return;
    container.scrollTo({ top: element.offsetTop + region.top * element.offsetHeight - 8, left: element.offsetLeft + region.left * element.offsetWidth - 8 });
    setCurrent(place.pageNumber);
  }, [place, sizes, scale]);

  // When the width changes, keep the same part of the page in view at the same share of the width.
  const latest = useRef({ scale, sizes });
  const kept = useRef<{ page: number; past: number; left: number }>(undefined);
  useLayoutEffect(() => { latest.current = { scale, sizes }; }, [scale, sizes]);
  useEffect(() => {
    const container = pages.current;
    if (!container) return;
    let width = container.clientWidth;
    const observer = new ResizeObserver(() => {
      const next = container.clientWidth;
      if (!next || next === width) return;
      const ratio = next / width;
      width = next;
      if (!latest.current.sizes.length) return;
      const sheet = [...container.querySelectorAll<HTMLElement>(".second-page")].findLast((element) => element.offsetTop <= container.scrollTop + 8);
      if (sheet) kept.current = { page: Number(sheet.dataset.page), past: (container.scrollTop - sheet.offsetTop) / sheet.offsetHeight, left: (container.scrollLeft - sheet.offsetLeft) / sheet.offsetWidth };
      setScale(Math.min(4, Math.max(0.2, latest.current.scale * ratio)));
    });
    observer.observe(container);
    return () => observer.disconnect();
  }, []);
  useLayoutEffect(() => {
    const container = pages.current;
    const place = kept.current;
    if (!container || !place) return;
    kept.current = undefined;
    const sheet = container.querySelector<HTMLElement>(`[data-page="${place.page}"]`);
    if (sheet) container.scrollTo({ top: sheet.offsetTop + place.past * sheet.offsetHeight, left: sheet.offsetLeft + place.left * sheet.offsetWidth });
  }, [scale]);

  function zoom(factor: number) {
    const container = pages.current;
    if (!container) return;
    const next = Math.min(4, Math.max(0.4, scale * factor));
    const middle = (container.scrollTop + container.clientHeight / 2) / container.scrollHeight;
    setScale(next);
    requestAnimationFrame(() => { container.scrollTop = middle * container.scrollHeight - container.clientHeight / 2; });
  }
  function goToPage(pageNumber: number) {
    if (pageNumber >= 1 && pageNumber <= document.numPages) setPlace({ pageNumber, region: { left: 0, top: 0, right: 1, bottom: 1 } });
  }

  return (
    <section className="second-view" aria-label="Second view">
      <header>
        <select aria-label="Show in second view" value="" onChange={(event) => {
          const { value } = event.target;
          const caption = captions.find(({ label }) => label === value);
          if (caption) setPlace({ ...caption.place });
          else goToPage(Number(value));
        }}>
          <option value="">Page {current} of {document.numPages}</option>
          {captions.length > 0 && <optgroup label="Figures and tables">{captions.map(({ label }) => <option value={label} key={label}>{label}</option>)}</optgroup>}
          <optgroup label="Pages">{sizes.map((_, index) => <option value={index + 1} key={index}>Page {index + 1}</option>)}</optgroup>
        </select>
        <button type="button" className="icon-action" aria-label="Zoom out second view" title="Zoom out" onClick={() => zoom(0.8)}><Minus size={16} /></button>
        <button type="button" className="icon-action" aria-label="Zoom in second view" title="Zoom in" onClick={() => zoom(1.25)}><Plus size={16} /></button>
        <span />
        <button type="button" className="icon-action" aria-label={side === "below" ? "Move to the side" : "Move below"} title={side === "below" ? "Move to the side" : "Move below"}
          onClick={() => changeSide(side === "below" ? "right" : "below")}>{side === "below" ? <PanelRight size={16} /> : <PanelBottom size={16} />}</button>
        <button type="button" className="icon-action" aria-label="Close second view" title="Close" onClick={close}><X size={16} /></button>
      </header>
      <div className="second-pages" ref={pages} tabIndex={0} aria-label="Pages in second view" onScroll={(event) => {
        const container = event.currentTarget;
        const middle = container.scrollTop + container.clientHeight / 3;
        let top = 0;
        const index = sizes.findIndex(({ height }) => { top += height * scale + 8; return top > middle; });
        if (index >= 0 && index + 1 !== current) setCurrent(index + 1);
      }}>
        {sizes.map(({ width, height }, index) => (
          <ViewPage key={index} document={document} pageNumber={index + 1} scale={scale} width={Math.floor(width * scale)} height={Math.floor(height * scale)} />
        ))}
      </div>
    </section>
  );
}
