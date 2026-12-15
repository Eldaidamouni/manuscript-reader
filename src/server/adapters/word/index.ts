import { execFile } from "node:child_process";
import { existsSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { pathToFileURL } from "node:url";
import { promisify } from "node:util";
import { pandocCommand } from "../pandoc";

const execute = promisify(execFile);
const browsers = [
  "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome",
  "/Applications/Microsoft Edge.app/Contents/MacOS/Microsoft Edge",
  "/Applications/Chromium.app/Contents/MacOS/Chromium",
  "/Applications/Brave Browser.app/Contents/MacOS/Brave Browser",
  "/usr/bin/google-chrome",
  "/usr/bin/chromium",
];

/** Prints a local HTML page to PDF. The Mac app gives its own browser, so it needs no installed Chrome. */
export type PagePrinter = (page: string) => Promise<Buffer>;
let pagePrinter: PagePrinter | null = null;
export function usePagePrinter(printer: PagePrinter | null) {
  pagePrinter = printer;
}

export class WordConversionError extends Error {
  constructor(message: string, readonly unavailable = false) {
    super(message);
    this.name = "WordConversionError";
  }
}

export function looksLikeWord(bytes: Buffer) {
  return bytes.subarray(0, 4).equals(Buffer.from("PK\u0003\u0004", "latin1")) && bytes.includes("word/document.xml");
}

export function looksLikeLegacyWord(bytes: Buffer, filename: string) {
  return /\.doc$/i.test(filename) && bytes.subarray(0, 4).equals(Buffer.from([0xd0, 0xcf, 0x11, 0xe0]));
}

// The policy stops a document from running scripts or loading anything that is not embedded in it.
const policy = "default-src 'none'; img-src data:; style-src 'unsafe-inline'";
const style = `
  @page { size: Letter; margin: 25mm 23mm; }
  body { font: 11pt/1.55 "Times New Roman", Times, serif; color: #111; margin: 0; overflow-wrap: anywhere; }
  h1, h2, h3, h4, p, li, td, th { unicode-bidi: plaintext; text-align: start; }
  h1, h2, h3, h4 { line-height: 1.25; margin: 1.4em 0 0.5em; break-after: avoid; }
  h1 { font-size: 16pt; } h2 { font-size: 13.5pt; } h3, h4 { font-size: 11.5pt; }
  h1.title { font-size: 20pt; margin-top: 0; }
  p { margin: 0 0 0.75em; orphans: 3; widows: 3; }
  img, svg { max-width: 100%; max-height: 200mm; height: auto; }
  figure { margin: 1em 0; break-inside: avoid; } figcaption { font-size: 9.5pt; }
  table { width: 100%; border-collapse: collapse; margin: 1em 0; font-size: 9pt; line-height: 1.35; }
  thead { display: table-header-group; } tr { break-inside: avoid; }
  th, td { padding: 3pt 5pt; border-bottom: 0.5pt solid #999; vertical-align: top; }
  table p { margin: 0; }
  section.footnotes { font-size: 9.5pt; }
`;

function plainText(html: string) {
  return html.replace(/<[^>]+>/g, "").replaceAll("&lt;", "<").replaceAll("&gt;", ">").replaceAll("&quot;", "\"")
    .replaceAll("&#39;", "'").replaceAll("&amp;", "&").replace(/\s+/g, " ").trim();
}

function documentTitle(body: string, filename: string) {
  const heading = /<h1 class="title">([\s\S]*?)<\/h1>/.exec(body)?.[1];
  if (heading && plainText(heading)) return plainText(heading);
  for (const [, , text] of body.matchAll(/<(h1|p)\b[^>]*>([\s\S]*?)<\/\1>/g)) {
    const line = plainText(text);
    if (line) {
      if (line.length >= 15 && line.length <= 300) return line;
      break;
    }
  }
  return filename.split(/[\\/]/).at(-1)?.replace(/\.docx$/i, "").trim() || "Untitled document";
}

/** Convert a .docx file to PDF on this computer. Pandoc reads it and a browser prints it. */
export async function convertWordToPdf(bytes: Buffer, filename: string) {
  const printer = pagePrinter;
  const browser = process.env.READER_CHROME_PATH?.trim() || browsers.find((path) => existsSync(path));
  if (!printer && !browser) throw new WordConversionError("Install Google Chrome to import Word documents, or save the document as a PDF.", true);
  const directory = await mkdtemp(join(tmpdir(), "reader-word-"));
  try {
    const source = join(directory, "document.docx");
    await writeFile(source, bytes, { mode: 0o600 });
    let html: string;
    try {
      ({ stdout: html } = await execute(pandocCommand(), [
        "--sandbox", "--from=docx", "--to=html5", "--standalone", "--embed-resources", "--mathml", "--track-changes=accept", source,
      ], { timeout: 60_000, maxBuffer: 300 * 1024 * 1024, cwd: directory }));
    } catch (error) {
      if (["ENOENT", "EACCES"].includes(String((error as NodeJS.ErrnoException).code))) {
        throw new WordConversionError("Install Pandoc to import Word documents, or save the document as a PDF.", true);
      }
      throw new WordConversionError("Reader could not read this Word document. Check that it opens in Word and has no password.");
    }
    const body = /<body[^>]*>([\s\S]*)<\/body>/.exec(html)?.[1];
    if (!body?.trim()) throw new WordConversionError("This Word document has no readable content.");
    const title = documentTitle(body, filename);
    const page = join(directory, "document.html");
    const pdf = join(directory, "document.pdf");
    await writeFile(page, `<!doctype html><html><head><meta charset="utf-8"><meta http-equiv="Content-Security-Policy" content="${policy}">`
      + `<title>${title.replaceAll("&", "&amp;").replaceAll("<", "&lt;")}</title><style>${style}</style></head><body>${body}</body></html>`,
    { mode: 0o600 });
    try {
      if (printer) return { pdf: await printer(page), title };
      await execute(browser!, [
        "--headless", "--no-first-run", "--disable-gpu", "--disable-background-networking", "--use-mock-keychain",
        `--user-data-dir=${join(directory, "profile")}`, "--host-resolver-rules=MAP * ~NOTFOUND",
        "--no-pdf-header-footer", `--print-to-pdf=${pdf}`, pathToFileURL(page).href,
      ], { timeout: 90_000, maxBuffer: 20 * 1024 * 1024 });
      return { pdf: await readFile(pdf), title };
    } catch {
      throw new WordConversionError("Reader could not prepare this Word document. Save it as a PDF and import that instead.");
    }
  } finally {
    // The browser can release its profile a moment after it exits.
    await rm(directory, { recursive: true, force: true, maxRetries: 5, retryDelay: 200 });
  }
}
