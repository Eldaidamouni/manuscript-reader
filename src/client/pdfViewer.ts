import type { PDFDocumentProxy, PDFPageProxy } from "pdfjs-dist";
import { PDFViewer as Viewer } from "pdfjs-dist/web/pdf_viewer.mjs";
import type { PDFViewerOptions } from "pdfjs-dist/types/web/pdf_viewer";

export * from "pdfjs-dist/web/pdf_viewer.mjs";

type TextChunk = Awaited<ReturnType<PDFPageProxy["getTextContent"]>>;
const measuredApart = new WeakSet<object>();
/** PDF.js names this mode TextLayerMode.ENABLE but does not export the names. */
const textLayerAllowsCopying = 1;

/**
 * PDF.js fits its invisible text to the print by measuring it on a canvas, and keeps one canvas for each language.
 * Pages that load at the same time then change each other's font, and lines get the wrong width, so selected text
 * and highlights miss the print. A language tag for each page gives each its own canvas. The part after "-x-" is private use.
 */
function measurePagesApart(page: PDFPageProxy) {
  const prototype = Object.getPrototypeOf(page) as PDFPageProxy;
  if (measuredApart.has(prototype)) return;
  measuredApart.add(prototype);
  const original = prototype.streamTextContent;
  prototype.streamTextContent = function streamTextContent(this: PDFPageProxy, options) {
    const stream = original.call(this, options) as ReadableStream<TextChunk>;
    // Only the viewer asks for text in this form.
    if (!options?.includeMarkedContent || !options.disableNormalization) return stream;
    const { pageNumber } = this;
    return stream.pipeThrough(new TransformStream<TextChunk, TextChunk>({
      transform(chunk, controller) {
        const { lang } = chunk as { lang?: string | null };
        controller.enqueue({ ...chunk, lang: `${lang ? `${lang}-` : ""}x-p${pageNumber}` } as TextChunk);
      },
    }));
  };
}

/**
 * The highlighter creates its viewer without this option, so pages were drawn without graphics acceleration.
 * Safari then stuttered at every new page. PDF.js turns it on in its own viewer. vite.config.ts puts this class in its place.
 * It also asks for text layer mode 2, which PDF.js 4 reads as "the PDF forbids copying": ⌘C then copied nothing. Mode 1 allows it.
 */
export class PDFViewer extends Viewer {
  constructor(options: PDFViewerOptions) {
    super({ ...options, enableHWA: true, textLayerMode: textLayerAllowsCopying });
  }

  override setDocument(document: PDFDocumentProxy) {
    // This runs before the viewer receives its first page.
    void document?.getPage(1).then(measurePagesApart, () => undefined);
    super.setDocument(document);
  }
}
