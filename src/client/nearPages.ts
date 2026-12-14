import type { PDFViewer } from "pdfjs-dist/web/pdf_viewer.mjs";

/**
 * Mark the pages that are well out of view, so that the style sheet can leave out their invisible text.
 * A page can hold more than a thousand pieces of text, and Safari goes through all of them at every scroll.
 */
export function watchNearPages(viewer: PDFViewer) {
  const observer = new IntersectionObserver((entries) => {
    for (const { target, isIntersecting } of entries) target.toggleAttribute("data-far", !isIntersecting);
  }, { root: viewer.container, rootMargin: "50% 0px" });
  const observe = () => { for (const page of viewer.container.querySelectorAll(".page")) observer.observe(page); };
  observe();
  viewer.eventBus.on("pagesloaded", observe);
  return () => {
    viewer.eventBus.off("pagesloaded", observe);
    observer.disconnect();
  };
}

/** Bring back a page's text at once, because hidden text has no position to scroll to. */
export function showPageText(node: Node) {
  const element = node instanceof Element ? node : node.parentElement;
  element?.closest(".page")?.removeAttribute("data-far");
}
