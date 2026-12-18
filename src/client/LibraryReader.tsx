import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import { ArrowLeft, Bookmark as BookmarkIcon, BookmarkCheck, BookmarkPlus, Check, Copy, ChevronDown, ChevronLeft, ChevronRight, ChevronUp, Ellipsis, Image as ImageIcon, LayoutGrid, Maximize, Minimize, Minus, Moon, Plus, Printer, Redo2, Search, SquareSplitVertical, StickyNote, TableOfContents, Trash2, Undo2 } from "lucide-react";
import type { PDFDocumentProxy, RenderTask } from "pdfjs-dist";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import { memo, useCallback, useEffect, useLayoutEffect, useMemo, useRef, useState } from "react";
import type { CSSProperties, KeyboardEvent, PointerEvent as ReactPointerEvent } from "react";
import { flushSync } from "react-dom";
import { useToolbarFit } from "./toolbarFit";
import {
  PdfHighlighter,
  PdfLoader,
  TextHighlight,
  useHighlightContainerContext,
  usePdfHighlighterContext,
  type Highlight as ViewerHighlight,
  type PdfHighlighterUtils,
  type PdfSelection,
  type Scaled,
} from "react-pdf-highlighter-extended";
import {
  highlightColorSchema,
  bookmarksSchema,
  noteSchema,
  libraryHighlightInputSchema,
  libraryHighlightSchema,
  pageSchema,
  removedHighlightSchema,
  type LibraryHighlight,
  type Bookmark,
  type LibraryHighlightInput,
  type MarkStyle,
  type Page,
  type Paper,
} from "../shared/library";
import type { AskInput } from "../shared/ai";
import type { LiteratureContext } from "../shared/literature";
import { quotation } from "../shared/passages";
import { findPattern } from "../shared/search";
import { isSkipped, pagesLabel, pagesOf, partOn, repeatedLines, selectedParts } from "./crossPage";
import { copyText } from "./copyText";
import { dropChange, historyOf, moveChange, recordChange, type HighlightChange } from "./highlightHistory";
import { markMatches, supportsMarks } from "./findMarks";
import type { Match } from "./findMarks";
import { showPageText, watchNearPages } from "./nearPages";
import { clearPassage, markPassage } from "./passage";
import type { Passage } from "./passage";
import { marginOf, markerPlace, type MarkerPlace } from "./noteMarker";
import { readZoom, saveZoom, zoomLevels } from "./paperZoom";
import { findSections, type Section } from "./paperSections";
import { papersQuery } from "./Palette";
import { useKept } from "./places";
import { fetchReader, libraryJson, libraryRequest } from "./libraryRequest";
import LinkPreview, { type HoveredLink } from "./LinkPreview";
import Outline from "./Outline";
import MarkerTool, { lineColors, markStyles, readMarker, swatches, type Marker } from "./MarkerTool";
import { findCaptions, linkAt, readPageLinks, type Caption, type PageLink, type Place } from "./pdfPlaces";
import RegionCanvas from "./RegionCanvas";
import SecondView, { type Side } from "./SecondView";
import SelectionMenu from "./SelectionMenu";
import { useDimPages } from "./theme";
import { useMenu } from "./useMenu";
import { useFullscreen } from "./useFullscreen";
import "./library-reader.css";

type HighlightColor = LibraryHighlight["color"];
type NormalizedRect = LibraryHighlight["rects"][number];

const noSections: Section[] = [];
const noCaptions: Caption[] = [];

/** A highlight to go to. One that can already be seen may stay where it is. */
export type RequestedHighlight = LibraryHighlight & { onlyIfHidden?: boolean };
export interface RequestedPage { pageNumber: number; passage?: Passage }

interface LibraryReaderProps {
  paper: Paper;
  onNote?: (highlight: LibraryHighlight) => void;
  onAsk?: (selection: NonNullable<AskInput["selection"]>) => void;
  askDisabled?: boolean;
  onLookup?: (source: Omit<LiteratureContext, "paperId">) => void;
  activeHighlight?: RequestedHighlight;
  requestedPage?: RequestedPage;
  /** Beside other work, as in the Review (M78): it does not save where reading stopped, count as opening the paper, take ⌘F or offer full screen. */
  embedded?: boolean;
}

interface HighlightNote { text: string; open: () => void; /** How many markers are already at this height in the same margin. */ slot: number }

interface SavedViewerHighlight extends ViewerHighlight {
  saved: LibraryHighlight;
  part: { pageNumber: number; rects: NormalizedRect[] };
  /** Shown in the margin where the highlight begins. */
  note?: HighlightNote;
}

const colorStyles: Record<HighlightColor, string> = {
  yellow: "rgb(250 198 58 / 62%)",
  green: "rgb(101 192 126 / 56%)",
  blue: "rgb(94 168 236 / 58%)",
  pink: "rgb(242 112 161 / 53%)",
};
const fullscreenHelp = "Press Esc to leave. Move to the top edge for the toolbar.";
type Look = { color?: HighlightColor; style?: MarkStyle };

function markStyle(highlight: LibraryHighlight) {
  const { color } = highlight;
  if (highlight.kind === "area") return { background: "transparent", boxShadow: `inset 0 0 0 2px ${colorStyles[color]}` };
  if (highlight.style === "underline") return { background: "transparent", boxShadow: `inset 0 -2px 0 ${lineColors[color]}` };
  if (highlight.style === "strikethrough") {
    return { background: `linear-gradient(${lineColors[color]}, ${lineColors[color]}) 0 55% / 100% 2px no-repeat` };
  }
  return { background: colorStyles[color] };
}
const emptyHighlights: LibraryHighlight[] = [];

function normalizedRect(rect: Scaled): NormalizedRect {
  const withinPage = (value: number) => Math.min(1, Math.max(0, value));
  return {
    left: withinPage(rect.x1 / rect.width),
    right: withinPage(rect.x2 / rect.width),
    top: withinPage(rect.y1 / rect.height),
    bottom: withinPage(rect.y2 / rect.height),
  };
}

/** What the page draws for one highlight. One that continues on the next page is drawn in two parts. */
function viewerHighlight(saved: LibraryHighlight, pageNumber = saved.pageNumber, note?: HighlightNote): SavedViewerHighlight {
  const rects = partOn(saved, pageNumber);
  return {
    id: pageNumber === saved.pageNumber ? saved.id : `${saved.id}-${pageNumber}`,
    type: saved.kind,
    saved,
    part: { pageNumber, rects },
    note,
    position: {
      // v8.1.0 creates duplicate overlays if both the anchor and its
      // rectangles participate in page grouping. Keep the rects in saved.
      rects: [],
      boundingRect: {
        x1: Math.min(...rects.map((rect) => rect.left)),
        y1: Math.min(...rects.map((rect) => rect.top)),
        x2: Math.max(...rects.map((rect) => rect.right)),
        y2: Math.max(...rects.map((rect) => rect.bottom)),
        width: 1,
        height: 1,
        pageNumber,
      },
    },
  };
}

type PagePoint = { pageNumber: number; x: number; y: number };

/** The page under the pointer and the position on it, as fractions of its size. */
function pagePoint({ target, clientX, clientY }: { target: EventTarget; clientX: number; clientY: number }): PagePoint | null {
  const page = target instanceof Element ? target.closest<HTMLElement>(".page") : null;
  if (!page) return null;
  const box = page.getBoundingClientRect();
  return { pageNumber: Number(page.dataset.pageNumber), x: (clientX - box.left) / box.width, y: (clientY - box.top) / box.height };
}

/** The highlight at a point. Highlights let the pointer through, so the text below them stays selectable. */
function highlightAt(highlights: LibraryHighlight[], { pageNumber, x, y }: PagePoint) {
  return highlights.findLast((highlight) => pagesOf(highlight).includes(pageNumber)
    && partOn(highlight, pageNumber).some(({ left, right, top, bottom }) => x >= left && x <= right && y >= top && y <= bottom));
}

const pageElement = (viewer: PDFViewer, pageNumber: number) => viewer.getPageView(pageNumber - 1)?.div as HTMLElement | undefined;

/** The page at the top of the window, with the fraction of it already scrolled past. */
function readPosition(viewer: PDFViewer) {
  const { container } = viewer;
  let page = viewer.currentPageNumber;
  while (page > 1 && (pageElement(viewer, page)?.offsetTop ?? 0) > container.scrollTop) page -= 1;
  // During a long jump the viewer's page number is still the old one.
  while (page < viewer.pagesCount && (pageElement(viewer, page + 1)?.offsetTop ?? Infinity) <= container.scrollTop) page += 1;
  const element = pageElement(viewer, page);
  if (!element?.offsetHeight) return null;
  const passed = Math.min(0.999, Math.max(0, (container.scrollTop - element.offsetTop) / element.offsetHeight));
  return Math.round((page + passed) * 1000) / 1000;
}

function scrollToPosition(viewer: PDFViewer, position: number) {
  const element = pageElement(viewer, Math.floor(position));
  if (element) viewer.container.scrollTop = element.offsetTop + (position % 1) * element.offsetHeight;
}

const secondViewKey = "reader-second-view";
function readSecondView(): { side: Side; share: number } {
  try {
    const saved = JSON.parse(localStorage.getItem(secondViewKey) ?? "{}") as { side?: unknown; share?: unknown };
    return { side: saved.side === "right" ? "right" : "below", share: typeof saved.share === "number" ? Math.min(0.8, Math.max(0.2, saved.share)) : 0.45 };
  } catch {
    return { side: "below", share: 0.45 };
  }
}

function HighlightOverlay() {
  const { highlight, isScrolledTo } = useHighlightContainerContext<SavedViewerHighlight>();
  const { getViewer } = usePdfHighlighterContext();
  const { saved: { kind }, part: { pageNumber, rects }, note } = highlight;
  const view = getViewer()?.getPageView(pageNumber - 1) as { viewport: { width: number; height: number }; div: HTMLElement } | undefined;
  const viewport = view?.viewport;
  // This is drawn again at every scroll, so the marker is placed once for each size of the page.
  const placed = useRef<{ width: number; slot: number; place: MarkerPlace }>(undefined);
  if (!viewport) return null;
  if (note && (placed.current?.width !== viewport.width || placed.current.slot !== note.slot || !placed.current.place.final)) {
    const place = markerPlace(view.div, rects, note.slot);
    placed.current = place && { width: viewport.width, slot: note.slot, place };
  }
  const marker = note && placed.current?.place;

  return (
    <div data-testid="paper-highlight" data-kind={kind}>
      <TextHighlight
        highlight={{
          ...highlight,
          position: {
            ...highlight.position,
            rects: rects.map(({ left, right, top, bottom }) => ({
              pageNumber,
              left: left * viewport.width,
              top: top * viewport.height,
              width: (right - left) * viewport.width,
              height: (bottom - top) * viewport.height,
            })),
          },
        }}
        isScrolledTo={isScrolledTo}
        style={markStyle(highlight.saved)}
      />
      {marker && (
        <button type="button" className="note-marker" aria-label="Open the note on this highlight" title={note.text} onClick={note.open}
          style={{ left: `${marker.left * 100}%`, top: `${marker.top * 100}%`, width: marker.size, height: marker.size }}><StickyNote size={marker.size * 0.67} aria-hidden="true" /></button>
      )}
    </div>
  );
}

/** A note without its Markdown marks, for a tooltip or a list. */
const plainNote = (text: string) => text.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/[*_`]+/g, "").trim().slice(0, 400);

function normalizeText(text: string) {
  return text.replace(/\s+/g, " ").trim();
}

function quoteContext(body: string, quote: string) {
  const page = normalizeText(body);
  const needle = normalizeText(quote);
  const start = page.indexOf(needle);
  if (start < 0) return {};
  const end = start + needle.length;
  return { prefix: page.slice(Math.max(0, start - 30), start), suffix: page.slice(end, end + 30) };
}

function searchPages(pages: Page[], query: string) {
  const pattern = findPattern(query);
  if (!pattern) return [];
  return pages.flatMap(({ pageNumber, text }) => {
    const body = normalizeText(text);
    const matches = [...body.matchAll(pattern)];
    if (!matches.length) return [];
    const start = matches[0].index;
    const end = start + matches[0][0].length;
    // Cut at whole words.
    const before = body.slice(Math.max(0, start - 48), start);
    const after = body.slice(end, end + 64);
    return [{
      pageNumber,
      count: matches.length,
      before: start > 48 ? before.replace(/^\S*\s/, "…") : before,
      match: body.slice(start, end),
      after: end + 64 < body.length ? after.replace(/\s\S*$/, "…") : after,
    }];
  });
}

const PageThumbnail = memo(function PageThumbnail({ document, pageNumber, active, onJump }: {
  document: PDFDocumentProxy;
  pageNumber: number;
  active: boolean;
  onJump: (page: number) => void;
}) {
  const canvasRef = useRef<HTMLCanvasElement>(null);

  useEffect(() => {
    const canvas = canvasRef.current;
    if (!canvas) return;
    let task: RenderTask | undefined;
    let disposed = false;
    const observer = new IntersectionObserver((entries) => {
      if (!entries.some((entry) => entry.isIntersecting)) return;
      observer.disconnect();
      void document.getPage(pageNumber).then((page) => {
        if (disposed) return;
        const context = canvas.getContext("2d");
        if (!context) return;
        const dpr = Math.min(2, window.devicePixelRatio);
        const original = page.getViewport({ scale: 1 });
        const viewport = page.getViewport({ scale: 84 * dpr / original.width });
        canvas.width = Math.ceil(viewport.width);
        canvas.height = Math.ceil(viewport.height);
        task = page.render({ canvasContext: context, viewport });
        return task.promise;
      }).catch(() => {
        if (!disposed) canvas.hidden = true;
      });
    });
    observer.observe(canvas);
    return () => {
      disposed = true;
      observer.disconnect();
      task?.cancel();
    };
  }, [document, pageNumber]);

  return (
    <button
      className="reader-thumbnail"
      type="button"
      aria-label={`Go to page ${pageNumber}`}
      aria-current={active ? "page" : undefined}
      onClick={() => onJump(pageNumber)}
    >
      <canvas ref={canvasRef} width={84} height={110} aria-hidden="true" />
      <span aria-hidden="true">{pageNumber}</span>
    </button>
  );
});

function LoadedReader({ document, paper, activeHighlight, onNote, onAsk, askDisabled, onLookup, requestedPage, embedded = false }: LibraryReaderProps & {
  document: PDFDocumentProxy;
}) {
  const apiRoot = `/api/papers/${paper.id}`;
  const highlightsKey = ["paper-highlights", paper.id];
  const queryClient = useQueryClient();
  const highlights = useQuery({
    queryKey: highlightsKey,
    queryFn: ({ signal }) => libraryRequest(`${apiRoot}/highlights`, libraryHighlightSchema.array(), { signal }),
    retry: false,
  });
  const pages = useQuery({
    queryKey: ["paper-pages", paper.id],
    queryFn: ({ signal }) => libraryRequest(`${apiRoot}/pages`, pageSchema.array(), { signal }),
    enabled: paper.hasTextLayer,
    staleTime: Infinity,
    retry: false,
  });
  const [viewer, setViewer] = useState<PDFViewer | null>(null);
  const utils = useRef<PdfHighlighterUtils | null>(null);
  const [dim, setDim] = useDimPages();
  const [zoom, setZoom] = useState(() => readZoom(paper.id));
  useEffect(() => saveZoom(paper.id, zoom), [paper.id, zoom]);
  const [currentPage, setCurrentPage] = useState(1);
  const [pageField, setPageField] = useState<string | null>(null);
  const findField = useRef<HTMLInputElement>(null);
  const toolbar = useRef<HTMLDivElement>(null);
  const toolbarFit = useToolbarFit(toolbar);
  const [sidebar, setSidebar] = useKept<"pages" | "contents" | "highlights" | "figures" | null>(`side:${paper.id}`, null);
  const [find, setFind] = useState("");
  // Find is a button until it is needed. The field stays while it holds words.
  const [findOpen, setFindOpen] = useState(false);
  const openFind = useCallback(() => {
    flushSync(() => setFindOpen(true));
    findField.current?.focus();
    findField.current?.select();
  }, []);
  const moreMenu = useMenu();
  const [selection, setSelection] = useState<LibraryHighlightInput | null>(null);
  const [opened, setOpened] = useState<LibraryHighlight | null>(null);
  const [notice, showNotice] = useState<{ text: string; undo: boolean; back?: boolean }>({ text: "", undo: false });
  /** Say what happened. Changes to highlights also offer Undo. */
  const setNotice = (text: string, undo = true) => showNotice({ text, undo });
  const [marker, setMarker] = useState<Marker>(readMarker);
  const activeMarker = useRef(marker);
  useEffect(() => { activeMarker.current = marker; }, [marker]);
  const fullscreen = useFullscreen();
  const [pageLabels, setPageLabels] = useState<string[] | null>(null);
  useEffect(() => {
    let mounted = true;
    void document.getPageLabels().then((labels) => { if (mounted) setPageLabels(labels); }, () => undefined);
    return () => { mounted = false; };
  }, [document]);
  const history = historyOf(paper.id);
  const savedHighlights = highlights.data ?? emptyHighlights;
  const notes = useQuery({
    queryKey: ["notes", paper.id],
    queryFn: ({ signal }) => libraryRequest(`${apiRoot}/notes`, noteSchema.array(), { signal }),
    retry: false,
  });
  const noteTexts = useMemo(() => {
    const texts = new Map<string, string>();
    for (const { highlightId, bodyMd } of notes.data ?? []) {
      if (highlightId) texts.set(highlightId, [texts.get(highlightId), plainNote(bodyMd)].filter(Boolean).join("\n\n"));
    }
    return texts;
  }, [notes.data]);
  const openNote = useRef<(highlight: LibraryHighlight) => void>(undefined);
  useEffect(() => { openNote.current = (highlight) => { fullscreen.leave(); onNote?.(highlight); }; });
  const viewerHighlights = useMemo(() => {
    const placed: { page: number; margin: string; top: number }[] = [];
    return savedHighlights.flatMap((highlight) => {
      const text = noteTexts.get(highlight.id);
      let note: HighlightNote | undefined;
      if (text !== undefined) {
        const rects = partOn(highlight, highlight.pageNumber);
        const here = { page: highlight.pageNumber, margin: marginOf(rects), top: Math.min(...rects.map(({ top }) => top)) };
        const slot = placed.filter(({ page, margin, top }) => page === here.page && margin === here.margin && Math.abs(top - here.top) < 0.018).length;
        placed.push(here);
        note = { text: text || "Note", open: () => openNote.current?.(highlight), slot };
      }
      return pagesOf(highlight).map((pageNumber) => viewerHighlight(highlight, pageNumber, pageNumber === highlight.pageNumber ? note : undefined));
    });
  }, [savedHighlights, noteTexts]);
  const orderedHighlights = useMemo(
    () => [...savedHighlights].sort((a, b) => a.pageNumber - b.pageNumber
      || a.rects[0].top - b.rects[0].top || a.rects[0].left - b.rects[0].left),
    [savedHighlights],
  );
  const searchHits = useMemo(() => searchPages(pages.data ?? [], find), [pages.data, find]);
  const [match, setMatch] = useState<Match | null>(null);
  const matchTotal = searchHits.reduce((total, { count }) => total + count, 0);
  const matchesBefore = (pageNumber: number) => searchHits.reduce((total, hit) => total + (hit.pageNumber < pageNumber ? hit.count : 0), 0);
  const matchNumber = match ? matchesBefore(match.pageNumber) + match.index + 1 : 0;

  useEffect(() => {
    // The library initializes its PDFViewer asynchronously and exposes it
    // through a getter that first returns null.
    let frame: number;
    function connectViewer() {
      const instance = utils.current?.getViewer();
      if (instance?.getPageView(0)) setViewer(instance);
      else frame = requestAnimationFrame(connectViewer);
    }
    frame = requestAnimationFrame(connectViewer);
    return () => cancelAnimationFrame(frame);
  }, []);

  useEffect(() => {
    if (!viewer) return;
    const updatePage = () => setCurrentPage(viewer.currentPageNumber);
    updatePage();
    viewer.eventBus.on("pagechanging", updatePage);
    return () => viewer.eventBus.off("pagechanging", updatePage);
  }, [viewer]);

  // PDF.js fits the page being read, so one sideways page would resize the whole paper. Fit the usual page instead.
  const [fit, setFit] = useState<{ width: number; page: number }>();
  const scale = zoom === "page-width" ? fit?.width ?? zoom : zoom === "page-fit" ? fit?.page ?? zoom : zoom;
  useEffect(() => {
    if (!viewer) return;
    const { container } = viewer;
    function measure() {
      if (!viewer || !container.clientWidth) return;
      const sizes = Array.from({ length: viewer.pagesCount }, (_, index) => {
        const { width, height, scale: current } = (viewer.getPageView(index) as { viewport: { width: number; height: number; scale: number } }).viewport;
        return { width: width / current, height: height / current };
      }).sort((left, right) => left.width - right.width);
      const usual = sizes[Math.floor(sizes.length / 2)];
      // A viewport's scale includes the conversion from PDF points to pixels, which currentScale does not.
      const width = container.clientWidth / usual.width / (96 / 72);
      setFit({ width, page: Math.min(width, container.clientHeight / usual.height / (96 / 72)) });
    }
    measure();
    let mounted = true;
    void viewer.pagesPromise?.then(() => { if (mounted) measure(); });
    const observer = new ResizeObserver(measure);
    observer.observe(container);
    return () => {
      mounted = false;
      observer.disconnect();
    };
  }, [viewer]);

  useLayoutEffect(() => {
    if (viewer) viewer.currentScaleValue = String(scale);
  }, [viewer, scale]);

  useEffect(() => {
    if (!viewer) return;
    const { container } = viewer;
    // Allow sideways scrolling only beside a page that is wider than the window.
    function allowSideways() {
      if (!viewer) return;
      const current = viewer.currentPageNumber;
      const wide = [current - 1, current, current + 1].some((number) => {
        const page = number > 0 && number <= viewer.pagesCount ? viewer.getPageView(number - 1)?.div as HTMLElement | undefined : undefined;
        return !!page && page.offsetWidth > container.clientWidth + 1
          && page.offsetTop < container.scrollTop + container.clientHeight && page.offsetTop + page.offsetHeight > container.scrollTop;
      });
      container.style.overflowX = wide ? "auto" : "hidden";
      if (!wide && container.scrollLeft) container.scrollLeft = 0;
    }
    allowSideways();
    viewer.eventBus.on("updateviewarea", allowSideways);
    return () => viewer.eventBus.off("updateviewarea", allowSideways);
  }, [viewer]);

  // Home lists the papers opened last. Losing a date is harmless, so a failure needs no message.
  useEffect(() => {
    if (embedded) return;
    queryClient.setQueryData<Paper[]>(papersQuery("").queryKey, (known) => known?.map((item) => item.id === paper.id ? { ...item, lastReadAt: Date.now() } : item));
    void fetch(`/api/papers/${paper.id}/opened`, { method: "PUT", keepalive: true }).catch(() => undefined);
  }, [paper.id, queryClient, embedded]);

  // Return to the place where reading stopped, unless a link asks for a particular passage.
  const [stoppedAt] = useState(paper.readingPosition);
  const [startAt] = useState(() => activeHighlight || requestedPage ? null : stoppedAt);
  useEffect(() => {
    if (!viewer) return;
    const { container } = viewer;
    if (startAt) scrollToPosition(viewer, startAt);
    // A paper opened beside other work leaves where reading stopped as it was.
    if (embedded) return;

    let timer: ReturnType<typeof setTimeout> | undefined;
    // Read while the page is on screen. When the paper closes, it has already left the document.
    let position: number | null = null;
    function send() {
      timer = undefined;
      if (!position) return;
      queryClient.setQueryData<Paper>(["paper", paper.id], (known) => known && { ...known, readingPosition: position });
      queryClient.setQueryData<Paper[]>(papersQuery("").queryKey, (known) => known?.map((item) => item.id === paper.id ? { ...item, readingPosition: position } : item));
      // Losing a position is harmless, so a failure needs no message. keepalive lets it finish as the page closes.
      void fetch(`/api/papers/${paper.id}/position`, { ...libraryJson("PUT", { position }), keepalive: true }).catch(() => undefined);
    }
    const schedule = () => {
      position = viewer && readPosition(viewer) || position;
      clearTimeout(timer);
      timer = setTimeout(send, 800);
    };
    const flush = () => {
      if (!timer) return;
      clearTimeout(timer);
      send();
    };
    container.addEventListener("scroll", schedule, { passive: true });
    window.addEventListener("pagehide", flush);
    return () => {
      container.removeEventListener("scroll", schedule);
      window.removeEventListener("pagehide", flush);
      flush();
    };
  }, [viewer, startAt, paper.id, queryClient, embedded]);

  useEffect(() => viewer ? watchNearPages(viewer) : undefined, [viewer]);

  // A match can be on a page that is not drawn yet. It scrolls into view once its text is.
  const awaitingMatch = useRef(false);
  useEffect(() => {
    if (!viewer || !supportsMarks()) return;
    const container = viewer.container;
    const mark = () => {
      const range = markMatches(container, find, match);
      if (!range || !awaitingMatch.current) return;
      awaitingMatch.current = false;
      showPageText(range.startContainer);
      const { top } = range.getBoundingClientRect();
      container.scrollTop += top - container.getBoundingClientRect().top - container.clientHeight / 3;
    };
    mark();
    viewer.eventBus.on("textlayerrendered", mark);
    return () => {
      viewer.eventBus.off("textlayerrendered", mark);
      markMatches(container, "");
    };
  }, [viewer, find, match]);

  const jumpToPage = useCallback((value: number) => {
    setPageField(null);
    if (!viewer || !Number.isInteger(value) || value < 1 || value > document.numPages) return;
    viewer.scrollPageIntoView({ pageNumber: value });
    setCurrentPage(value);
  }, [viewer, document.numPages]);

  // Places to return to with Back. Only jumps are recorded, not scrolling.
  const [trail, setTrail] = useState<number[]>([]);
  const remember = useCallback(() => {
    const position = viewer && readPosition(viewer);
    if (position) setTrail((known) => [...known.slice(-49), position]);
  }, [viewer]);
  const [passage, setPassage] = useState<RequestedPage | null>(null);
  const visitPage = useCallback((pageNumber: number) => {
    remember();
    setPassage(null);
    jumpToPage(pageNumber);
  }, [remember, jumpToPage]);
  // A request from outside the page: a link that opened the paper, or the side panel. Each is followed once.
  const [openedAt] = useState(() => activeHighlight ?? requestedPage);
  const followed = useRef(new Set<object>());
  const leaveFor = useCallback((request: object) => {
    if (followed.current.has(request)) return false;
    followed.current.add(request);
    // A link that opened the paper skipped the place where reading stopped, so Back leads there.
    if (request !== openedAt) remember();
    else if (stoppedAt) setTrail([stoppedAt]);
    return true;
  }, [openedAt, remember, stoppedAt]);
  useEffect(() => {
    if (!viewer || !activeHighlight || !viewer.getPageView(activeHighlight.pageNumber - 1)) return;
    if (activeHighlight.onlyIfHidden) {
      const sheet = pageElement(viewer, activeHighlight.pageNumber)?.getBoundingClientRect();
      const frame = viewer.container.getBoundingClientRect();
      const at = sheet && sheet.top + Math.min(...partOn(activeHighlight, activeHighlight.pageNumber).map(({ top }) => top)) * sheet.height;
      if (at !== undefined && at > frame.top && at < frame.bottom - 24) return;
    }
    if (!leaveFor(activeHighlight)) return;
    setPassage(null);
    utils.current?.scrollToHighlight(viewerHighlight(activeHighlight));
  }, [viewer, activeHighlight, leaveFor]);

  useEffect(() => {
    if (!viewer || !requestedPage || !leaveFor(requestedPage)) return;
    jumpToPage(requestedPage.pageNumber);
    setPassage(requestedPage.passage ? requestedPage : null);
  }, [viewer, requestedPage, leaveFor, jumpToPage]);
  // The page may not be drawn yet, and zooming draws it again.
  useEffect(() => {
    if (!viewer || !passage?.passage) return;
    const { pageNumber, passage: wanted } = passage;
    const { container } = viewer;
    let shown = false;
    const mark = () => {
      const element = pageElement(viewer, pageNumber);
      const found = element && markPassage(element, wanted);
      if (!found || shown) return;
      shown = true;
      const box = container.getBoundingClientRect();
      showPageText(found.range.startContainer);
      const { top, left, right } = found.range.getBoundingClientRect();
      container.scrollTop += top - box.top - container.clientHeight / 3;
      if (left < box.left || right > box.right) {
        container.style.overflowX = "auto";
        container.scrollLeft += left - box.left - 16;
      }
      showNotice({ text: `${{ quote: "Quoted passage", numbers: "Numbers from the answer", words: "Words from your search" }[found.kind]}, page ${pageNumber}`, undo: false, back: true });
    };
    mark();
    viewer.eventBus.on("textlayerrendered", mark);
    const timer = setTimeout(() => {
      if (!shown) showNotice({ text: `Page ${pageNumber}. Reader could not point to an exact passage.`, undo: false, back: true });
    }, 2_500);
    return () => {
      clearTimeout(timer);
      viewer.eventBus.off("textlayerrendered", mark);
      clearPassage();
    };
  }, [viewer, passage]);
  function showMatch(next: Match) {
    if (!match) remember();
    if (viewer && (viewer.currentPageNumber !== next.pageNumber || !supportsMarks())) jumpToPage(next.pageNumber);
    awaitingMatch.current = true;
    setMatch({ ...next });
  }
  function stepMatch(direction: 1 | -1) {
    if (!searchHits.length) return;
    if (!match) {
      const ahead = searchHits.findIndex(({ pageNumber }) => pageNumber >= currentPage);
      const hit = direction > 0 ? searchHits[Math.max(0, ahead)] : searchHits.at(ahead < 0 ? -1 : ahead - 1) ?? searchHits[0];
      showMatch({ pageNumber: hit.pageNumber, index: direction > 0 ? 0 : hit.count - 1 });
      return;
    }
    const at = searchHits.findIndex(({ pageNumber }) => pageNumber === match.pageNumber);
    const index = match.index + direction;
    if (at >= 0 && index >= 0 && index < searchHits[at].count) { showMatch({ pageNumber: match.pageNumber, index }); return; }
    const hit = searchHits[(at + direction + searchHits.length) % searchHits.length];
    showMatch({ pageNumber: hit.pageNumber, index: direction > 0 ? 0 : hit.count - 1 });
  }
  function changeFind(text: string) {
    setMatch(null);
    awaitingMatch.current = false;
    setFind(text);
  }
  useEffect(() => {
    if (!paper.hasTextLayer || embedded) return;
    // The browser's own search sees only the pages drawn so far. Pressing the keys again in the field still opens it.
    const pressed = (event: globalThis.KeyboardEvent) => {
      if (!(event.metaKey || event.ctrlKey) || event.shiftKey || event.altKey || event.key.toLowerCase() !== "f") return;
      if ((findField.current && window.document.activeElement === findField.current) || window.document.querySelector("dialog[open]")
        || (event.target instanceof Element && event.target.closest(".cm-editor"))) return;
      event.preventDefault();
      openFind();
    };
    window.addEventListener("keydown", pressed);
    return () => window.removeEventListener("keydown", pressed);
  }, [paper.hasTextLayer, openFind, embedded]);
  function goBack() {
    const position = trail.at(-1);
    if (!viewer || !position) return;
    setPassage(null);
    scrollToPosition(viewer, position);
    setTrail(trail.slice(0, -1));
    showNotice({ text: "", undo: false });
  }

  // Links are read page by page, the first time the pointer reaches a page.
  const pageLinks = useRef(new Map<number, { links: PageLink[]; ready: Promise<PageLink[]> }>());
  const linksOn = useCallback((pageNumber: number) => {
    const known = pageLinks.current.get(pageNumber);
    if (known) return known;
    const entry = { links: [] as PageLink[], ready: readPageLinks(document, pageNumber).catch((): PageLink[] => []) };
    void entry.ready.then((links) => { entry.links = links; });
    pageLinks.current.set(pageNumber, entry);
    return entry;
  }, [document]);
  const [hovered, setHovered] = useState<HoveredLink | null>(null);
  const [second, setSecond] = useState<Place | null>(null);
  const [split, setSplit] = useState(readSecondView);
  useEffect(() => localStorage.setItem(secondViewKey, JSON.stringify(split)), [split]);
  // The outline reads every page, so it waits until the first ones are drawn.
  const [settled, setSettled] = useState(false);
  useEffect(() => {
    if (!viewer) return;
    const timer = setTimeout(() => setSettled(true), 1_200);
    return () => clearTimeout(timer);
  }, [viewer]);
  const captions = useQuery({
    queryKey: ["paper-captions", paper.id],
    queryFn: () => findCaptions(document, (pageNumber) => linksOn(pageNumber).ready),
    enabled: paper.hasTextLayer && (settled || sidebar === "figures" || !!second || !!hovered),
    staleTime: Infinity,
    retry: false,
  });
  const sections = useQuery({
    queryKey: ["paper-sections", paper.id],
    queryFn: () => findSections(document),
    enabled: sidebar === "contents" || (settled && paper.hasTextLayer),
    staleTime: Infinity,
    retry: false,
  });
  const [sectionAt, setSectionAt] = useState(-1);
  // A chosen section stays marked until the next scroll, even when the paper ends before it reaches the top.
  const sectionChosen = useRef(0);
  useEffect(() => {
    const list = sections.data;
    if (!viewer || !list) return;
    const update = () => {
      if (performance.now() - sectionChosen.current < 300) return;
      const position = (readPosition(viewer) ?? 1) + 0.04;
      setSectionAt(list.findLastIndex(({ place }) => place.pageNumber + place.region.top <= position));
    };
    update();
    viewer.container.addEventListener("scroll", update, { passive: true });
    return () => viewer.container.removeEventListener("scroll", update);
  }, [viewer, sections.data]);
  const captionAt = (place: Place | undefined) => place && captions.data?.find((caption) => caption.place.pageNumber === place.pageNumber
    && Math.abs(caption.place.region.top - place.region.top) < 0.06 && Math.abs(caption.place.region.left - place.region.left) < 0.1);
  const placeName = (place: Place) => place.label ?? captionAt(place)?.label ?? `Page ${place.pageNumber}`;
  const hoveredPlace = hovered?.link.place;
  const hoveredCaption = hoveredPlace?.label ? undefined : captionAt(hoveredPlace);

  function visitPlace(place: Place, name = placeName(place)) {
    const element = viewer && pageElement(viewer, place.pageNumber);
    if (!viewer || !element) return;
    remember();
    setPassage(null);
    const { container } = viewer;
    const { region } = place;
    if (element.offsetWidth > container.clientWidth + 1) {
      container.style.overflowX = "auto";
      container.scrollLeft = region.left * element.offsetWidth - 16;
    }
    container.scrollTop = element.offsetTop + region.top * element.offsetHeight - 24;
    // Point out the target, which may be one reference among many.
    const mark = window.document.createElement("div");
    mark.className = "place-flash";
    mark.dataset.large = String(region.bottom - region.top > 0.2);
    Object.assign(mark.style, {
      left: `${region.left * 100}%`, top: `${region.top * 100}%`, width: `${(region.right - region.left) * 100}%`, height: `${(region.bottom - region.top) * 100}%`,
    });
    element.append(mark);
    setTimeout(() => mark.remove(), 1600);
    showNotice({ text: name, undo: false, back: true });
  }
  function visitSection(place: Place, title: string, index?: number) {
    if (index !== undefined) sectionChosen.current = performance.now();
    visitPlace(place, title);
    if (index !== undefined) setSectionAt(index);
  }
  function followLink({ place, url }: PageLink) {
    setHovered(null);
    if (place) visitPlace(place);
    else if (url) window.open(url, "_blank", "noopener");
  }
  function openBeside(place: Place) {
    setHovered(null);
    setSecond({ ...place });
  }
  const hoverTimer = useRef<ReturnType<typeof setTimeout>>(undefined);
  const pointedLink = useRef<PageLink>(undefined);
  function pointAtLink(link: PageLink | undefined, pageNumber: number) {
    if (link === pointedLink.current) return;
    pointedLink.current = link;
    clearTimeout(hoverTimer.current);
    // A short wait lets the pointer pass over links, and travel from a link to its preview.
    hoverTimer.current = setTimeout(() => setHovered(link ? { link, pageNumber } : null), link ? 300 : 250);
  }
  useEffect(() => () => clearTimeout(hoverTimer.current), []);
  useEffect(() => {
    if (!viewer || !hovered) return;
    const { container } = viewer;
    const hide = () => { pointedLink.current = undefined; setHovered(null); };
    container.addEventListener("scroll", hide, { passive: true });
    return () => container.removeEventListener("scroll", hide);
  }, [viewer, hovered]);

  function stepZoom(direction: 1 | -1) {
    const current = viewer?.currentScale ?? 1;
    const next = direction > 0 ? zoomLevels.find((level) => level > current + 0.01) : zoomLevels.findLast((level) => level < current - 0.01);
    if (next) setZoom(next);
  }

  const saveBookmarks = useMutation({
    mutationFn: (bookmarks: Bookmark[]) => libraryRequest(`${apiRoot}/bookmarks`, bookmarksSchema, libraryJson("PUT", { bookmarks })),
    onSuccess: (bookmarks) => queryClient.setQueryData<Paper>(["paper", paper.id], (known) => known && { ...known, bookmarks }),
  });
  const bookmarked = paper.bookmarks.some(({ pageNumber }) => pageNumber === currentPage);
  function toggleBookmark(pageNumber: number) {
    const exists = paper.bookmarks.some((bookmark) => bookmark.pageNumber === pageNumber);
    saveBookmarks.mutate(exists ? paper.bookmarks.filter((bookmark) => bookmark.pageNumber !== pageNumber)
      : [...paper.bookmarks, { pageNumber, label: "" }], {
      onSuccess: () => setNotice(exists ? `Bookmark removed from page ${pageNumber}` : `Page ${pageNumber} bookmarked`, false),
    });
  }
  function nameBookmark(pageNumber: number, label: string) {
    if (paper.bookmarks.find((bookmark) => bookmark.pageNumber === pageNumber)?.label === label) return;
    saveBookmarks.mutate(paper.bookmarks.map((bookmark) => bookmark.pageNumber === pageNumber ? { pageNumber, label } : bookmark));
  }

  async function copyQuote(source: { quote: string; pageNumber: number; rects: NormalizedRect[] }) {
    const { quote, pageNumber } = source;
    const printed = pagesOf(source).map((page) => pageLabels?.[page - 1]);
    const { text, corrected } = quotation(paper, quote, pageNumber, printed.every(Boolean) ? printed.join("–") : undefined, pages.data ?? []);
    try {
      await copyText(text);
      setNotice(corrected ? "Copied. This PDF stores some symbols wrongly and Reader corrected them, so check signs like = and <." : "Copied with citation", false);
    } catch (error) {
      setNotice(error instanceof Error ? error.message : "Reader could not copy this text.", false);
    }
  }

  const save = useMutation({
    mutationFn: ({ input }: { input: LibraryHighlightInput; attachNote: boolean; original: LibraryHighlightInput }) =>
      libraryRequest(`${apiRoot}/highlights`, libraryHighlightSchema, libraryJson("POST", input)),
    onSuccess: (saved, request) => {
      queryClient.setQueryData<LibraryHighlight[]>(highlightsKey, (prior) => [...(prior ?? []), saved]);
      setSelection((current) => current === request.original ? null : current);
      recordChange(paper.id, { kind: "added", highlight: saved, noteIds: [] });
      setNotice(request.attachNote ? "" : "Highlight saved");
      if (request.attachNote) onNote?.(saved);
    },
  });

  const { mutate: saveMark } = save;

  async function removeHighlight(highlight: LibraryHighlight) {
    const { noteIds } = await libraryRequest(`${apiRoot}/highlights/${highlight.id}`, removedHighlightSchema, { method: "DELETE" });
    queryClient.setQueryData<LibraryHighlight[]>(highlightsKey, (prior) => prior?.filter(({ id }) => id !== highlight.id));
    return noteIds;
  }
  async function restoreHighlight({ highlight, noteIds }: HighlightChange) {
    const response = await fetchReader(`${apiRoot}/highlights/${highlight.id}/restore`, libraryJson("POST", { noteIds }));
    if (!response.ok) throw new Error("Reader could not restore this highlight.");
    queryClient.setQueryData<LibraryHighlight[]>(highlightsKey, (prior = []) =>
      [...prior.filter(({ id }) => id !== highlight.id), highlight]);
    // Its color may have changed after this entry was recorded.
    void queryClient.invalidateQueries({ queryKey: highlightsKey });
  }
  async function restyleHighlight(id: string, look: Look) {
    const saved = await libraryRequest(`${apiRoot}/highlights/${id}`, libraryHighlightSchema, libraryJson("PATCH", look));
    queryClient.setQueryData<LibraryHighlight[]>(highlightsKey, (prior) => prior?.map((known) => known.id === id ? saved : known));
    return saved;
  }
  const refreshNotes = () => void queryClient.invalidateQueries({ queryKey: ["notes", paper.id] });
  const removedMessage = (noteIds: string[]) => noteIds.length ? "Highlight removed. Its note was kept." : "Highlight removed";

  const remove = useMutation({
    mutationFn: removeHighlight,
    onSuccess: (noteIds, highlight) => {
      recordChange(paper.id, { kind: "removed", highlight, noteIds });
      setOpened(null);
      setNotice(removedMessage(noteIds));
      refreshNotes();
    },
  });
  const lookOf = (highlight: LibraryHighlight): Look =>
    highlight.kind === "text" ? { color: highlight.color, style: highlight.style } : { color: highlight.color };
  const restyle = useMutation({
    mutationFn: ({ highlight, look }: { highlight: LibraryHighlight; look: Look }) => restyleHighlight(highlight.id, look),
    onSuccess: (saved, { highlight }) => {
      recordChange(paper.id, { kind: "restyled", highlight: saved, previous: lookOf(highlight), noteIds: [] });
      setOpened(null);
      setNotice("Highlight changed");
    },
  });
  const step = useMutation({
    mutationFn: async (direction: "undo" | "redo") => {
      const change = (direction === "undo" ? history.past : history.future).at(-1);
      if (!change) return "";
      try {
        if (change.kind === "restyled") {
          await restyleHighlight(change.highlight.id, direction === "undo" ? change.previous ?? {} : lookOf(change.highlight));
          moveChange(paper.id, direction);
          return "Highlight changed";
        }
        // Undoing an addition and repeating a removal both take the highlight away.
        if ((change.kind === "added") === (direction === "undo")) {
          const noteIds = await removeHighlight(change.highlight);
          moveChange(paper.id, direction, noteIds);
          return removedMessage(noteIds);
        }
        await restoreHighlight(change);
        moveChange(paper.id, direction);
        return "Highlight restored";
      } catch (error) {
        dropChange(paper.id, direction);
        void queryClient.invalidateQueries({ queryKey: highlightsKey });
        throw error;
      }
    },
    onSuccess: (message) => {
      setOpened(null);
      setNotice(message);
      refreshNotes();
    },
  });
  const changing = save.isPending || remove.isPending || restyle.isPending || step.isPending;
  const canUndo = history.past.length > 0 && !changing;
  const canRedo = history.future.length > 0 && !changing;
  function takeStep(direction: "undo" | "redo") {
    if (direction === "undo" ? !canUndo : !canRedo) return;
    remove.reset();
    step.mutate(direction);
  }
  const takeStepRef = useRef(takeStep);
  useEffect(() => { takeStepRef.current = takeStep; });

  useEffect(() => {
    function handleKey(event: globalThis.KeyboardEvent) {
      if (event.key.toLowerCase() !== "z" || !(event.metaKey || event.ctrlKey) || event.altKey) return;
      // Text fields keep their own undo.
      if (event.target instanceof Element && event.target.closest("input, textarea, select, [contenteditable='true'], dialog")) return;
      event.preventDefault();
      takeStepRef.current(event.shiftKey ? "redo" : "undo");
    }
    window.addEventListener("keydown", handleKey);
    return () => window.removeEventListener("keydown", handleKey);
  }, []);

  const changeError = remove.error?.message ?? restyle.error?.message ?? step.error?.message ?? "";
  const shownNotice = changeError || (notice.text === fullscreenHelp && !fullscreen.on ? "" : notice.text);
  useEffect(() => {
    if (!notice.text) return;
    const timer = setTimeout(() => showNotice({ text: "", undo: false }), 8_000);
    return () => clearTimeout(timer);
  }, [notice, history.past.length]);

  useEffect(() => {
    if (!opened) return;
    function close(event: Event) {
      if (event instanceof globalThis.KeyboardEvent ? event.key === "Escape"
        : event.target instanceof Element && !event.target.closest(".selection-menu")) setOpened(null);
    }
    window.addEventListener("pointerdown", close);
    window.addEventListener("keydown", close);
    return () => {
      window.removeEventListener("pointerdown", close);
      window.removeEventListener("keydown", close);
    };
  }, [opened]);

  // Clicking elsewhere drops the selected text, so its menu closes too.
  useEffect(() => {
    if (!selection) return;
    function close(event: PointerEvent) {
      if (event.target instanceof Element && !event.target.closest(".selection-menu")) setSelection(null);
    }
    window.addEventListener("pointerdown", close);
    return () => window.removeEventListener("pointerdown", close);
  }, [selection]);

  function handleReaderKey(event: KeyboardEvent<HTMLElement>) {
    if (event.target !== event.currentTarget || event.defaultPrevented
      || event.altKey || event.ctrlKey || event.metaKey || event.shiftKey) return;
    const shortcuts: Record<string, number> = {
      PageUp: Math.max(1, currentPage - 1),
      PageDown: Math.min(document.numPages, currentPage + 1),
      Home: 1,
      End: document.numPages,
      // Sideways arrows turn the page unless a zoomed page needs them.
      ...(viewer && viewer.container.scrollWidth <= viewer.container.clientWidth + 1 && {
        ArrowLeft: Math.max(1, currentPage - 1), ArrowRight: Math.min(document.numPages, currentPage + 1),
      }),
    };
    const destination = shortcuts[event.key];
    if (destination) {
      event.preventDefault();
      jumpToPage(destination);
    } else if (event.key.toLowerCase() === "f" && paper.hasTextLayer) {
      event.preventDefault();
      openFind();
    }
  }

  const [overTarget, setOverTarget] = useState(false);
  function pressPage(event: ReactPointerEvent<HTMLElement>) {
    clearTimeout(hoverTimer.current);
    if (event.button !== 0 || event.altKey || (event.target instanceof Element && event.target.closest(".selection-menu, .link-preview, .outline, .note-marker"))) return;
    setHovered(null);
    const point = pagePoint(event);
    if (!point) return;
    const highlight = highlightAt(savedHighlights, point);
    const link = linkAt(linksOn(point.pageNumber).links, point.x, point.y);
    if (!highlight && !link) return;
    const { clientX, clientY } = event;
    // A click opens the highlight or follows the link. A drag selects the text under it.
    window.addEventListener("pointerup", (release) => {
      if (Math.hypot(release.clientX - clientX, release.clientY - clientY) >= 5 || window.getSelection()?.toString()) return;
      dismissSelection();
      if (highlight) setOpened(highlight);
      else if (link) followLink(link);
    }, { once: true });
  }
  function movePointer(event: ReactPointerEvent<HTMLElement>) {
    if (event.buttons || (event.target instanceof Element && event.target.closest(".link-preview"))) return;
    const point = pagePoint(event);
    const link = point ? linkAt(linksOn(point.pageNumber).links, point.x, point.y) : undefined;
    setOverTarget(!!link || (!!point && !!highlightAt(savedHighlights, point)));
    if (!selection && !opened) pointAtLink(link, point?.pageNumber ?? 0);
  }

  // The pinned highlighter refreshes its scale ResizeObserver when selection
  // handling changes. Keep that dependency current without resetting it on scroll.
  const repeated = useMemo(() => repeatedLines(pages.data ?? []), [pages.data]);
  const captureSelection = useCallback((value: PdfSelection) => {
    const { boundingRect, rects } = value.position;
    const pageNumber = boundingRect.pageNumber;
    if (value.type === "text" && !paper.hasTextLayer) return;
    const textOf = (wanted: number) => pages.data?.find((page) => page.pageNumber === wanted)?.text ?? "";
    let quote = value.content.text?.trim() ?? "";
    let common = { color: "yellow", pageNumber };
    let marked: NormalizedRect[] = rects.map(normalizedRect);
    let around: { prefix?: string; suffix?: string } = quoteContext(textOf(pageNumber), quote);
    if (rects.some((rect) => rect.pageNumber !== pageNumber)) {
      const native = window.getSelection();
      const container = utils.current?.getViewer()?.container;
      const parts = native?.rangeCount && container ? selectedParts(native.getRangeAt(0), container, repeated) : [];
      const [first, second] = parts;
      if (!first || parts.length > 2 || (second && second.pageNumber !== first.pageNumber + 1)) {
        setSelection(null);
        showNotice({ text: "Select text on no more than two pages in a row.", undo: false });
        return;
      }
      common = { color: "yellow", pageNumber: first.pageNumber };
      marked = parts.flatMap((part) => rects.filter((rect) => rect.pageNumber === part.pageNumber).map(normalizedRect)
        .filter((rect) => !isSkipped(rect, part.skipped))
        .map((rect) => part === first ? rect : { ...rect, pageNumber: part.pageNumber }));
      quote = parts.map(({ text }) => text).join(" ");
      around = {
        prefix: quoteContext(textOf(first.pageNumber), first.text).prefix,
        suffix: quoteContext(textOf((second ?? first).pageNumber), (second ?? first).text).suffix,
      };
    }
    const draft = value.type === "area"
      ? { ...common, kind: "area", rects: [normalizedRect(boundingRect)], imageDataUrl: value.content.image }
      : { ...common, kind: "text", rects: marked, quote, ...around };
    const parsed = libraryHighlightInputSchema.safeParse(draft);
    if (!parsed.success) showNotice({ text: "Reader could not capture that selection.", undo: false });
    const { on, color, style } = activeMarker.current;
    if (on && parsed.success && parsed.data.kind === "text") {
      const original = parsed.data;
      window.getSelection()?.removeAllRanges();
      // If saving fails, the menu opens so the passage is not lost.
      saveMark({ original, input: { ...original, color, style }, attachNote: false }, { onError: () => setSelection(original) });
      return;
    }
    setSelection(parsed.success ? parsed.data : null);
  }, [paper.hasTextLayer, pages.data, repeated, scale, saveMark]);

  // Safari can drop the selected text by itself. Reader then marks the passage, so the menu never acts on something unseen.
  const [textSelected, setTextSelected] = useState(true);
  useEffect(() => {
    if (!selection) return;
    const update = () => setTextSelected(!!window.getSelection()?.toString());
    update();
    window.document.addEventListener("selectionchange", update);
    return () => window.document.removeEventListener("selectionchange", update);
  }, [selection]);

  function clearNativeSelection() {
    const activeSelection = utils.current?.getCurrentSelection();
    if (activeSelection?.type === "area") {
      activeSelection.makeGhostHighlight();
      utils.current?.removeGhostHighlight();
    }
    window.getSelection()?.removeAllRanges();
  }

  function dismissSelection() {
    clearNativeSelection();
    setSelection(null);
  }

  function submitSelection(color: HighlightColor, style: MarkStyle, attachNote = false) {
    if (!selection || save.isPending) return;
    setMarker({ ...marker, color });
    if (attachNote) fullscreen.leave();
    const original = selection;
    // Clear the native range or Alt-drag marquee without losing the draft on an API error.
    clearNativeSelection();
    save.mutate({ original, input: original.kind === "text" ? { ...original, color, style } : { ...original, color }, attachNote });
  }

  function askAboutSelection() {
    if (selection?.kind !== "text" || !onAsk) return;
    const source = { text: selection.quote, pageNumber: selection.pageNumber };
    dismissSelection();
    fullscreen.leave();
    onAsk(source);
  }

  function lookupSelection() {
    if (selection?.kind !== "text" || !onLookup) return;
    const { quote, pageNumber } = selection;
    const existing = savedHighlights.find((highlight) => (
      highlight.kind === "text" && highlight.pageNumber === pageNumber && highlight.quote === quote
    ));
    const source = { pageNumber, selectedText: quote, highlightId: existing?.id };
    dismissSelection();
    onLookup(source);
  }

  const searchActive = normalizeText(find) !== "";
  function panelButton(panel: Exclude<typeof sidebar, null>, label: string, Icon: typeof LayoutGrid, disabled = false) {
    return (
      <button type="button" className="icon-action" aria-label={label} title={label} aria-pressed={sidebar === panel && !searchActive} disabled={disabled}
        onClick={() => { changeFind(""); setSidebar(sidebar === panel && !searchActive ? null : panel); }}><Icon size={17} /></button>
    );
  }

  return (
    <>
      <div className="reader-top">
      <div className="reader-toolbar" ref={toolbar} data-fit={toolbarFit}>
        <div className="toolbar-group">
          {panelButton("pages", "Page thumbnails", LayoutGrid)}
          {panelButton("contents", "Contents", TableOfContents)}
          {panelButton("figures", "Figures and tables", ImageIcon, !paper.hasTextLayer)}
          {panelButton("highlights", "Highlights and bookmarks", BookmarkIcon)}
          {trail.length > 0 && (
            <button type="button" className="reader-back" aria-label="Back to where you were" title="Back to where you were" onClick={goBack}>
              <ArrowLeft size={15} aria-hidden="true" /><span>Page {Math.floor(trail[trail.length - 1])}</span>
            </button>
          )}
        </div>
        <div className="toolbar-group">
          <button type="button" className="icon-action" aria-label="Previous page" title="Previous page" disabled={!viewer || currentPage <= 1}
            onClick={() => jumpToPage(currentPage - 1)}><ChevronLeft size={17} /></button>
          <form className="reader-page-form" onSubmit={(event) => { event.preventDefault(); visitPage(Number(pageField ?? currentPage)); }}>
            <label>
              <span>Page</span>
              <input
                aria-label="Page number"
                inputMode="numeric"
                value={pageField ?? String(currentPage)}
                onChange={(event) => setPageField(event.target.value)}
                onBlur={() => setPageField(null)}
                disabled={!viewer}
              />
            </label>
            <span className="reader-muted">of {document.numPages}</span>
          </form>
          <button type="button" className="icon-action" aria-label="Next page" title="Next page" disabled={!viewer || currentPage >= document.numPages}
            onClick={() => jumpToPage(currentPage + 1)}><ChevronRight size={17} /></button>
          <i className="toolbar-rule" aria-hidden="true" />
          <button type="button" className="icon-action" aria-label="Zoom out" title="Zoom out" disabled={!viewer} onClick={() => stepZoom(-1)}><Minus size={16} /></button>
          <label className="reader-zoom">
            <span>Zoom</span>
            <select value={zoom} title="Zoom" onChange={(event) => {
              const { value } = event.target;
              setZoom(value === "page-width" || value === "page-fit" ? value : Number(value));
            }}>
              <option value="page-width">Fit width</option>
              <option value="page-fit">Fit page</option>
              {zoomLevels.map((scale) => <option key={scale} value={scale}>{scale * 100}%</option>)}
            </select>
          </label>
          <button type="button" className="icon-action" aria-label="Zoom in" title="Zoom in" disabled={!viewer} onClick={() => stepZoom(1)}><Plus size={16} /></button>
        </div>
        <div className="toolbar-group">
          {findOpen || find ? (
            <input
              aria-label="Find in PDF"
              className="reader-find"
              ref={findField}
              type="search"
              value={find}
              placeholder="Find in PDF"
              onChange={(event) => changeFind(event.target.value)}
              onFocus={() => setFindOpen(true)}
              onBlur={() => setFindOpen(false)}
              onKeyDown={(event) => {
                if (event.key === "Escape") {
                  event.preventDefault();
                  if (find) changeFind("");
                  else event.currentTarget.blur();
                  return;
                }
                if (event.key !== "Enter" || !searchHits.length) return;
                event.preventDefault();
                stepMatch(event.shiftKey ? -1 : 1);
              }}
            />
          ) : (
            <button type="button" className="icon-action" aria-label="Find in PDF" title="Find in PDF (⌘F)" disabled={!paper.hasTextLayer}
              onClick={openFind}><Search size={17} /></button>
          )}
          <span className="reader-hint" aria-live="polite">{marker.on && "Marking each selection"}</span>
          {paper.hasTextLayer && <MarkerTool marker={marker} change={setMarker} disabled={!highlights.isSuccess} />}
          <button type="button" className="icon-action" aria-label="Second view of this paper" title="Second view of this paper" aria-pressed={!!second} disabled={!viewer}
            onClick={() => setSecond(second ? null : { pageNumber: currentPage, region: { left: 0, top: 0, right: 1, bottom: 1 } })}><SquareSplitVertical size={17} /></button>
          {fullscreen.on && (
            <button type="button" className="icon-action" aria-label="Leave full screen" title="Leave full screen (Esc)" onClick={fullscreen.leave}><Minimize size={17} /></button>
          )}
          <details className="menu" ref={moreMenu}>
            <summary className="icon-action" aria-label="More tools" title="More tools"><Ellipsis size={17} /></summary>
            <nav aria-label="More tools" onClick={(event) => {
              if (event.target instanceof Element && event.target.closest("a, button") && moreMenu.current) moreMenu.current.open = false;
            }}>
              <button type="button" disabled={!viewer || saveBookmarks.isPending} onClick={() => toggleBookmark(currentPage)}>
                {bookmarked ? <BookmarkCheck size={16} /> : <BookmarkPlus size={16} />}{bookmarked ? "Remove bookmark from this page" : "Bookmark this page"}
              </button>
              <button type="button" disabled={!canUndo} onClick={() => takeStep("undo")}><Undo2 size={16} />Undo highlight change<kbd>⌘Z</kbd></button>
              <button type="button" disabled={!canRedo} onClick={() => takeStep("redo")}><Redo2 size={16} />Redo highlight change<kbd>⇧⌘Z</kbd></button>
              <hr />
              <button type="button" aria-pressed={dim} onClick={() => setDim(!dim)}><Moon size={16} />Dim pages{dim && <Check size={15} className="menu-check" aria-hidden="true" />}</button>
              {!fullscreen.on && !embedded && (
                <button type="button" onClick={() => { fullscreen.enter(); setNotice(fullscreenHelp, false); }}><Maximize size={16} />Full screen</button>
              )}
              <a href={`${apiRoot}/pdf`} target="_blank" rel="noopener"><Printer size={16} />Open PDF to print</a>
            </nav>
          </details>
        </div>
      </div>
      </div>
      {save.isError && <p className="reader-message" role="alert">{save.error.message}</p>}
      {saveBookmarks.isError && <p className="reader-message" role="alert">{saveBookmarks.error.message}</p>}
      {highlights.isError && <p className="reader-message" role="alert">{highlights.error.message} <button type="button" onClick={() => { void highlights.refetch(); }}>Retry</button></p>}
      <div className="reader-content" data-sidebar={searchActive ? "search" : sidebar ?? "closed"}>
        {searchActive ? (
          <aside className="reader-rail" aria-label="PDF search results">
            {pages.isPending && <p className="reader-message" role="status">Loading page text…</p>}
            {pages.isError && <p className="reader-message" role="alert">{pages.error.message}</p>}
            {pages.isSuccess && (
              <div className="reader-matches">
                <p role="status">
                  {!matchTotal ? "No matches" : <><strong>{matchNumber ? `${matchNumber} of ${matchTotal}` : matchTotal === 1 ? "1 match" : `${matchTotal} matches`}</strong>
                    <small>on {searchHits.length} {searchHits.length === 1 ? "page" : "pages"}</small></>}
                </p>
                <button type="button" className="icon-action" aria-label="Previous match" title="Previous match (⇧Return)" disabled={!matchTotal} onClick={() => stepMatch(-1)}><ChevronUp size={17} /></button>
                <button type="button" className="icon-action" aria-label="Next match" title="Next match (Return)" disabled={!matchTotal} onClick={() => stepMatch(1)}><ChevronDown size={17} /></button>
              </div>
            )}
            {searchHits.map((hit) => (
              <button type="button" key={hit.pageNumber} className="reader-rail-item" aria-current={match?.pageNumber === hit.pageNumber || undefined}
                onClick={() => showMatch({ pageNumber: hit.pageNumber, index: 0 })}>
                <strong>Page {hit.pageNumber} · {hit.count} {hit.count === 1 ? "match" : "matches"}</strong>
                <span>{hit.before}<mark>{hit.match}</mark>{hit.after}</span>
              </button>
            ))}
          </aside>
        ) : sidebar === "pages" ? (
          <aside className="reader-rail reader-thumbnails" aria-label="Page thumbnails">
            {Array.from({ length: document.numPages }, (_, index) => (
              <PageThumbnail key={index + 1} document={document} pageNumber={index + 1} active={currentPage === index + 1} onJump={visitPage} />
            ))}
          </aside>
        ) : sidebar === "contents" ? (
          <aside className="reader-rail reader-contents" aria-label="Contents">
            {sections.isPending && <p className="reader-message" role="status">Looking through the paper…</p>}
            {sections.isError && <p className="reader-message" role="alert">Reader could not look for sections in this PDF.</p>}
            {sections.data?.length === 0 && <p className="reader-message">No section headings found in this paper.</p>}
            {sections.data?.map(({ title, level, place }, index) => (
              <button type="button" key={`${index}-${title}`} data-level={level} aria-current={index === sectionAt ? "true" : undefined}
                title={title} onClick={() => visitSection(place, title, index)}><span>{title}</span><small>{place.pageNumber}</small></button>
            ))}
          </aside>
        ) : sidebar === "figures" ? (
          <aside className="reader-rail" aria-label="Figures and tables">
            {captions.isPending && <p className="reader-message" role="status">Looking through the paper…</p>}
            {captions.isError && <p className="reader-message" role="alert">Reader could not look for figures and tables in this PDF.</p>}
            {captions.data?.length === 0 && <p className="reader-message">No figures or tables found in this paper.</p>}
            {(["figure", "table"] as const).map((kind) => {
              const shown = captions.data?.filter((caption) => caption.kind === kind) ?? [];
              return shown.length > 0 && (
                <section key={kind} aria-label={kind === "figure" ? "Figures" : "Tables"}>
                  <h2 className="reader-rail-title">{kind === "figure" ? "Figures" : "Tables"}</h2>
                  {shown.map(({ label, title, place }) => (
                    <div className="reader-figure" key={label}>
                      <button type="button" onClick={() => visitPlace(place)}>
                        <RegionCanvas document={document} place={place} width={208} maxHeight={130} />
                        <strong>{label}</strong><span>{title}</span>
                      </button>
                      <button type="button" className="text-action" aria-label={`Open ${label} in second view`} onClick={() => openBeside(place)}>Second view</button>
                    </div>
                  ))}
                </section>
              );
            })}
          </aside>
        ) : sidebar === "highlights" ? (
          <aside className="reader-rail" aria-label="Paper highlights">
            {paper.bookmarks.length > 0 && (
              <section className="reader-bookmarks" aria-label="Bookmarks">
                <h2>Bookmarks</h2>
                {paper.bookmarks.map(({ pageNumber, label }) => (
                  <div key={pageNumber}>
                    <button type="button" onClick={() => visitPage(pageNumber)}>Page {pageNumber}</button>
                    <input defaultValue={label} key={label} aria-label={`Name of the bookmark on page ${pageNumber}`} placeholder="Add a name" maxLength={200}
                      onBlur={(event) => nameBookmark(pageNumber, event.target.value.trim())}
                      onKeyDown={(event) => { if (event.key === "Enter") event.currentTarget.blur(); }} />
                    <button type="button" aria-label={`Remove bookmark from page ${pageNumber}`} title="Remove bookmark" onClick={() => toggleBookmark(pageNumber)}>×</button>
                  </div>
                ))}
                <h2>Highlights</h2>
              </section>
            )}
            {orderedHighlights.length === 0 && <p className="reader-message">No highlights yet.</p>}
            {orderedHighlights.map((highlight) => (
              <div className="reader-highlight-row" key={highlight.id}>
                <button type="button" className="reader-rail-item" onClick={() => { remember(); utils.current?.scrollToHighlight(viewerHighlight(highlight)); }}>
                  <strong><i className="highlight-dot" style={{ background: swatches[highlight.color] }} aria-hidden="true" />{pagesLabel(highlight)}</strong>
                  {highlight.kind === "text"
                    ? <span>{highlight.quote}</span>
                    : <img src={highlight.imageDataUrl} alt={`Highlighted area on page ${highlight.pageNumber}`} loading="lazy" />}
                  {noteTexts.has(highlight.id) && <span className="highlight-note"><StickyNote size={12} aria-hidden="true" />{noteTexts.get(highlight.id)}</span>}
                </button>
                <button type="button" className="reader-highlight-lookup" aria-label={`Remove highlight on page ${highlight.pageNumber}`}
                  disabled={remove.isPending} onClick={() => remove.mutate(highlight)}>Remove</button>
                {onLookup && <button type="button" className="reader-highlight-lookup" onClick={() => onLookup({
                  pageNumber: highlight.pageNumber,
                  highlightId: highlight.id,
                  selectedText: highlight.kind === "text" ? highlight.quote : undefined,
                })}>PubMed searches</button>}
              </div>
            ))}
          </aside>
        ) : null}
        <div className="reader-split" data-second={second ? split.side : "closed"} style={{ "--share": split.share } as CSSProperties}>
        <section className="reader-pdf-frame" aria-label="Paper PDF" tabIndex={0} onKeyDown={handleReaderKey}
          onPointerDown={pressPage} onPointerMove={movePointer} onPointerLeave={() => pointAtLink(undefined, 0)} data-over-target={overTarget} data-outline={paper.hasTextLayer}>
          {paper.hasTextLayer && <Outline sections={sections.data ?? noSections} captions={captions.data ?? noCaptions} at={sectionAt} visit={visitSection} />}
          <PdfHighlighter
            pdfDocument={document}
            pdfScaleValue={scale}
            enableAreaSelection={(event) => event.altKey && event.button === 0}
            highlights={viewerHighlights}
            onSelection={captureSelection}
            utilsRef={(value) => { utils.current = value; }}
          >
            <HighlightOverlay />
          </PdfHighlighter>
          {opened && !selection && viewer && (
            <SelectionMenu viewer={viewer} selection={opened} label="Highlight actions">
              {highlightColorSchema.options.map((color) => (
                <button key={color} type="button" className="reader-swatch" aria-label={`Change to ${color}`} title={`Change to ${color}`}
                  aria-pressed={opened.color === color} disabled={changing} style={{ background: swatches[color] }}
                  onClick={() => opened.color === color ? setOpened(null) : restyle.mutate({ highlight: opened, look: { color } })} />
              ))}
              {opened.kind === "text" && markStyles.map(({ style, label, icon: Icon }) => (
                <button key={style} type="button" className="menu-icon" aria-label={`Change to ${label.toLowerCase()}`} title={label}
                  aria-pressed={opened.style === style} disabled={changing}
                  onClick={() => opened.style === style ? setOpened(null) : restyle.mutate({ highlight: opened, look: { style } })}><Icon size={15} /></button>
              ))}
              {onNote && <button type="button" onClick={() => { fullscreen.leave(); onNote(opened); setOpened(null); }}>Note</button>}
              {onAsk && opened.kind === "text" && (
                <button type="button" disabled={askDisabled}
                  onClick={() => { fullscreen.leave(); onAsk({ text: opened.quote, pageNumber: opened.pageNumber }); setOpened(null); }}>Ask AI</button>
              )}
              {opened.kind === "text" && (
                <button type="button" className="menu-icon" aria-label="Copy with citation" title="Copy with citation" disabled={!pages.isSuccess}
                  onClick={() => { void copyQuote(opened); setOpened(null); }}><Copy size={15} /></button>
              )}
              <button type="button" disabled={remove.isPending} onClick={() => remove.mutate(opened)}><Trash2 size={14} aria-hidden="true" /> Remove</button>
            </SelectionMenu>
          )}
          {shownNotice && (
            <div className="reader-undo" role="status">
              <span>{shownNotice}</span>
              {!changeError && notice.back && trail.length > 0 && <button type="button" onClick={goBack}>Go back</button>}
              {!changeError && notice.undo && canUndo && <button type="button" onClick={() => takeStep("undo")}>Undo</button>}
            </div>
          )}
          {selection && viewer && (
            <SelectionMenu viewer={viewer} selection={selection} marked={selection.kind === "text" && !textSelected}>
              {highlightColorSchema.options.map((color) => (
                <button key={color} aria-label={`Highlight ${color}`} title={`Highlight ${color}`} type="button" className="reader-swatch"
                  style={{ background: swatches[color] }} disabled={save.isPending || !highlights.isSuccess}
                  onClick={() => submitSelection(color, "highlight")} />
              ))}
              {selection.kind === "text" && markStyles.slice(1).map(({ style, label, icon: Icon }) => (
                <button key={style} type="button" className="menu-icon" aria-label={label} title={label} disabled={save.isPending || !highlights.isSuccess}
                  onClick={() => submitSelection(marker.color, style)}><Icon size={15} /></button>
              ))}
              {onNote && <button type="button" disabled={save.isPending || !highlights.isSuccess} onClick={() => submitSelection(marker.color, "highlight", true)}>Note</button>}
              {onAsk && selection.kind === "text" && (
                <button type="button" disabled={askDisabled} onClick={askAboutSelection}>Ask AI</button>
              )}
              {onLookup && selection.kind === "text" && (
                <button type="button" aria-label="Look up in PubMed" title="Look up in PubMed" onClick={lookupSelection}>PubMed</button>
              )}
              {selection.kind === "text" && (
                <button type="button" className="menu-icon" aria-label="Copy with citation" title="Copy with citation" disabled={!pages.isSuccess}
                  onClick={() => { void copyQuote(selection); dismissSelection(); }}><Copy size={15} /></button>
              )}
              <button type="button" aria-label="Cancel selection" title="Cancel" onClick={dismissSelection} disabled={save.isPending}>×</button>
            </SelectionMenu>
          )}
          {hovered && viewer && !selection && !opened && (
            <LinkPreview document={document} viewer={viewer} hovered={hovered} openBeside={openBeside}
              place={hoveredCaption?.place ?? hoveredPlace} large={!!hoveredCaption} name={hoveredPlace ? placeName(hoveredPlace) : ""}
              go={() => followLink(hovered.link)} hold={() => clearTimeout(hoverTimer.current)}
              release={() => { pointedLink.current = undefined; hoverTimer.current = setTimeout(() => setHovered(null), 250); }} />
          )}
        </section>
        {second && (
          <>
            <div className="split-handle" role="separator" tabIndex={0} aria-label="Resize second view" aria-orientation={split.side === "below" ? "horizontal" : "vertical"}
              aria-valuenow={Math.round(split.share * 100)} aria-valuemin={20} aria-valuemax={80}
              onKeyDown={(event) => {
                const step = { ArrowUp: 0.05, ArrowLeft: 0.05, ArrowDown: -0.05, ArrowRight: -0.05 }[event.key];
                if (!step) return;
                event.preventDefault();
                setSplit({ ...split, share: Math.min(0.8, Math.max(0.2, split.share + step)) });
              }}
              onPointerDown={(event) => { event.preventDefault(); event.currentTarget.setPointerCapture(event.pointerId); }}
              onPointerMove={(event) => {
                const area = event.currentTarget.parentElement?.getBoundingClientRect();
                if (!area || !event.currentTarget.hasPointerCapture(event.pointerId)) return;
                const share = split.side === "below" ? (area.bottom - event.clientY) / area.height : (area.right - event.clientX) / area.width;
                setSplit({ ...split, share: Math.min(0.8, Math.max(0.2, share)) });
              }} />
            <SecondView document={document} target={second} captions={captions.data ?? []} side={split.side}
              changeSide={(side) => setSplit({ ...split, side })} close={() => setSecond(null)} />
          </>
        )}
        </div>
      </div>
    </>
  );
}

export default function LibraryReader({ paper, ...controls }: LibraryReaderProps) {
  const [loadAttempt, setLoadAttempt] = useState(0);
  const documentParams = useMemo(() => ({
    url: `/api/papers/${paper.id}/pdf`,
    isEvalSupported: false,
  }), [paper.id]);

  return (
    <section className="reader-workspace" aria-label="PDF reader">
      {!paper.fileSha256
        ? <p className="reader-message">No PDF attached.</p>
        : (
          <PdfLoader
            key={`${paper.id}:${loadAttempt}`}
            document={documentParams}
            workerSrc={workerSrc}
            onError={() => undefined}
            beforeLoad={() => <p className="reader-message" role="status">Loading paper…</p>}
            errorMessage={() => (
              <p className="reader-message" role="alert">
                Could not load this PDF.{" "}
                <button type="button" onClick={() => setLoadAttempt((current) => current + 1)}>Retry PDF</button>
              </p>
            )}
          >
            {(document) => <LoadedReader document={document} paper={paper} {...controls} />}
          </PdfLoader>
        )}
    </section>
  );
}
