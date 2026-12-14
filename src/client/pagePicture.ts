import { getDocument, GlobalWorkerOptions } from "pdfjs-dist";
import workerSrc from "pdfjs-dist/build/pdf.worker.min.mjs?url";

const kept = new Map<string, Promise<HTMLCanvasElement>>();

async function draw(paperId: string, pageNumber: number, width: number, height: number) {
  // Home can be the first screen, before a paper has set this.
  if (!GlobalWorkerOptions.workerSrc) GlobalWorkerOptions.workerSrc = workerSrc;
  const loading = getDocument({ url: `/api/papers/${paperId}/pdf`, isEvalSupported: false });
  try {
    const page = await (await loading.promise).getPage(pageNumber);
    const canvas = document.createElement("canvas");
    [canvas.width, canvas.height] = [width, height];
    const context = canvas.getContext("2d");
    if (!context) throw new Error("This browser cannot draw the page.");
    await page.render({ canvasContext: context, viewport: page.getViewport({ scale: width / page.getViewport({ scale: 1 }).width }) }).promise;
    return canvas;
  } finally {
    void loading.destroy();
  }
}

/** The upper part of a page, drawn once while Reader is open. */
export function pagePicture(paperId: string, pageNumber: number, width: number, height: number) {
  const key = [paperId, pageNumber, width, height].join();
  const known = kept.get(key);
  if (known) return known;
  const picture = draw(paperId, pageNumber, width, height);
  kept.set(key, picture);
  picture.catch(() => kept.delete(key));
  if (kept.size > 12) kept.delete(kept.keys().next().value!);
  return picture;
}
