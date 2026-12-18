import { useMutation, useQuery, useQueryClient } from "@tanstack/react-query";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";
import { useCallback, useLayoutEffect, useMemo, useRef, useState } from "react";
import {
  PdfHighlighter,
  PdfLoader,
  TextHighlight,
  useHighlightContainerContext,
  usePdfHighlighterContext,
  type Highlight as ViewerHighlight,
  type PdfHighlighterUtils,
  type PdfSelection,
} from "react-pdf-highlighter-extended";
import {
  highlightInputSchema,
  highlightSchema,
  type Highlight,
  type HighlightInput,
} from "../shared/spike";
import { replaceAddress } from "./navigation";

const fixtureDocument = { url: "/api/spike/fixture.pdf", isEvalSupported: false };
const highlightsUrl = "/api/spike/highlights";
const highlightsKey = ["spike-highlights"];
const zoomLevels = [0.75, 1, 1.5];

function initialZoom() {
  const zoom = Number(new URL(window.location.href).searchParams.get("zoom"));
  return zoomLevels.includes(zoom) ? zoom : 1;
}

function keepInPage(value: number) {
  return Math.min(1, Math.max(0, value));
}

interface SavedViewerHighlight extends ViewerHighlight {
  pageRects: HighlightInput["rects"];
}

function toViewerHighlight(highlight: Highlight): SavedViewerHighlight {
  const { rects } = highlight;
  return {
    id: highlight.id,
    type: "text",
    content: { text: highlight.quote },
    pageRects: rects,
    position: {
      // v8.1.0 groups the entire highlight once for each rect. Use the
      // bounding rect for grouping and render pageRects in the overlay.
      rects: [],
      boundingRect: {
        x1: Math.min(...rects.map((rect) => rect.left)),
        y1: Math.min(...rects.map((rect) => rect.top)),
        x2: Math.max(...rects.map((rect) => rect.right)),
        y2: Math.max(...rects.map((rect) => rect.bottom)),
        width: 1,
        height: 1,
        pageNumber: highlight.pageNumber,
      },
    },
  };
}

function HighlightOverlay() {
  const { highlight, isScrolledTo } = useHighlightContainerContext<SavedViewerHighlight>();
  const { getViewer } = usePdfHighlighterContext();
  const { pageNumber } = highlight.position.boundingRect;
  const viewport = getViewer()?.getPageView(pageNumber - 1)?.viewport;
  if (!viewport) return null;

  const rects = highlight.pageRects.map(({ left, top, right, bottom }) => ({
    left: left * viewport.width,
    top: top * viewport.height,
    width: (right - left) * viewport.width,
    height: (bottom - top) * viewport.height,
    pageNumber,
  }));
  return (
    <div data-testid="saved-highlight">
      <TextHighlight
        highlight={{ ...highlight, position: { ...highlight.position, rects } }}
        isScrolledTo={isScrolledTo}
      />
    </div>
  );
}

async function readHighlights(): Promise<Highlight[]> {
  const result = await fetch(highlightsUrl);
  if (!result.ok) throw new Error("Could not load saved highlights.");
  return highlightSchema.array().parse(await result.json());
}

async function saveHighlight(input: HighlightInput): Promise<Highlight> {
  const result = await fetch(highlightsUrl, {
    method: "POST",
    headers: { "Content-Type": "application/json" },
    body: JSON.stringify(input),
  });
  if (!result.ok) throw new Error("Could not save the highlight.");
  return highlightSchema.parse(await result.json());
}

export default function PdfReader() {
  const queryClient = useQueryClient();
  const highlights = useQuery({ queryKey: highlightsKey, queryFn: readHighlights, retry: false });
  const viewerHighlights = useMemo(() => highlights.data?.map(toViewerHighlight) ?? [], [highlights.data]);
  const [zoom, setZoom] = useState(initialZoom);
  const [selection, setSelection] = useState<HighlightInput | null>(null);
  const [selectionMessage, setSelectionMessage] = useState("");
  const utils = useRef<PdfHighlighterUtils | null>(null);
  const save = useMutation({
    mutationFn: saveHighlight,
    onSuccess: (saved, submitted) => {
      queryClient.setQueryData<Highlight[]>(highlightsKey, (prior) => [...(prior ?? []), saved]);
      setSelection((current) => current === submitted ? null : current);
      setSelectionMessage("Highlight saved.");
    },
  });

  const captureUtils = useCallback((value: PdfHighlighterUtils) => { utils.current = value; }, []);

  useLayoutEffect(() => {
    // The highlighter uses pdfScaleValue at page load and on container resize.
    // Set the active PDF.js viewer as well when the user changes the control.
    const viewer = utils.current?.getViewer();
    if (viewer) viewer.currentScaleValue = String(zoom);
  }, [zoom]);

  const captureSelection = useCallback((value: PdfSelection) => {
    const pageNumber = value.position.boundingRect.pageNumber;
    const rects = value.position.rects;
    if (rects.some((rect) => rect.pageNumber !== pageNumber)) {
      setSelection(null);
      setSelectionMessage("Select text on one page at a time.");
      return;
    }

    const parsed = highlightInputSchema.safeParse({
      pageNumber,
      quote: value.content.text?.trim(),
      rects: rects.map((rect) => ({
        left: keepInPage(rect.x1 / rect.width),
        top: keepInPage(rect.y1 / rect.height),
        right: keepInPage(rect.x2 / rect.width),
        bottom: keepInPage(rect.y2 / rect.height),
      })),
    });

    setSelection(parsed.success ? parsed.data : null);
    setSelectionMessage(parsed.success ? "" : "Select PDF text to create a highlight.");
  }, []);

  function updateZoom(value: number) {
    const url = new URL(window.location.href);
    url.searchParams.set("zoom", String(value));
    replaceAddress(url);
    setZoom(value);
  }

  function submitHighlight() {
    if (!selection || save.isPending) return;
    window.getSelection()?.removeAllRanges();
    save.mutate(selection);
  }

  return (
    <>
      <header className="spike-toolbar">
        <div>
          <h1>PDF spike</h1>
          <p>Select text in the sample paper, then save the highlight.</p>
        </div>
        <div className="viewer-controls">
          <label className="zoom-control">
            <span>Zoom</span>
            <select value={zoom} onChange={(event) => updateZoom(Number(event.target.value))}>
              {zoomLevels.map((value) => <option key={value} value={value}>{value * 100}%</option>)}
            </select>
          </label>
          <button className="primary-action" disabled={!selection || !highlights.isSuccess || save.isPending} onClick={submitHighlight} type="button">
            {save.isPending ? "Saving…" : "Save highlight"}
          </button>
        </div>
      </header>
      <div className="spike-status">
        <span aria-live="polite">
          {selection ? <q>{selection.quote}</q> : selectionMessage}
        </span>
        {highlights.isError && (
          <span role="alert">
            Could not load saved highlights.{" "}
            <button className="text-action" onClick={() => void highlights.refetch()} type="button">Retry</button>
          </span>
        )}
        {save.isError && <span role="alert">Could not save the highlight. Try again.</span>}
      </div>
      <section aria-label="Sample paper" className="pdf-frame">
        <PdfLoader
          document={fixtureDocument}
          workerSrc={workerSrc}
          beforeLoad={() => <p className="viewer-message" role="status">Loading sample paper…</p>}
          errorMessage={() => <p className="viewer-message" role="alert">Could not load the sample paper.</p>}
        >
          {(pdfDocument) => (
            <PdfHighlighter
              pdfDocument={pdfDocument}
              pdfScaleValue={zoom}
              highlights={viewerHighlights}
              // v8.1.0 refreshes its scale observer when this callback changes.
              onSelection={(value) => captureSelection(value)}
              utilsRef={captureUtils}
            >
              <HighlightOverlay />
            </PdfHighlighter>
          )}
        </PdfLoader>
      </section>
    </>
  );
}
