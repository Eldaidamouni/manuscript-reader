import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { defineConfig } from "vite";

// The highlighter creates the PDF viewer itself and has no setting for its options. Give it the viewer in pdfViewer.ts.
const viewerFile = fileURLToPath(new URL("./src/client/pdfViewer.ts", import.meta.url));
const acceleratedViewer = {
  // Vite keeps the prepared library until a plugin's name changes, so the name follows the content of the file.
  name: `accelerated-pdf-viewer-${createHash("sha256").update(readFileSync(viewerFile)).digest("hex").slice(0, 12)}`,
  enforce: "pre" as const,
  resolveId(source: string, importer?: string) {
    if (source !== "pdfjs-dist/web/pdf_viewer.mjs" || !importer?.includes("react-pdf-highlighter-extended")) return null;
    return viewerFile;
  },
};

export default defineConfig({
  plugins: [acceleratedViewer],
  server: { hmr: false },
  // Prepare every library at startup. Finding one later makes open pages reload, which breaks parallel tests.
  optimizeDeps: {
    rolldownOptions: { plugins: [acceleratedViewer] },
    include: [
      "react", "react/jsx-runtime", "react/jsx-dev-runtime", "react-dom", "react-dom/client", "@tanstack/react-query", "zod", "ulid", "lucide-react",
      "react-pdf-highlighter-extended", "pdfjs-dist", "pdfjs-dist/web/pdf_viewer.mjs",
      "@codemirror/commands", "@codemirror/lang-markdown", "@codemirror/state", "@codemirror/view",
    ],
  },
});
