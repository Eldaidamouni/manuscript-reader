import { execFileSync, spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { convertWordToPdf, usePagePrinter } from "../../src/server/adapters/word";
import { contextMenuItems } from "../../electron/context-menu";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "reader-app-")); });
afterEach(() => rm(root, { recursive: true, force: true }));

/** Start the server as `npm start` does and wait until it listens or exits. */
function startServer(dataDirectory: string) {
  const child = spawn(process.execPath, ["--import", "tsx", "src/server/index.ts"], {
    env: { ...process.env, READER_DATA_DIR: dataDirectory, READER_PORT: "0", REFERENCES_PROVIDER: "fake" },
    stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  child.stdout.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  child.stderr.setEncoding("utf8").on("data", (chunk: string) => { output += chunk; });
  const exited = once(child, "exit").then(([code]) => code as number | null);
  const ready = new Promise<"listening" | "exited">((resolve) => {
    const timer = setInterval(() => {
      if (/Reader is available at/.test(output)) { clearInterval(timer); resolve("listening"); }
    }, 50);
    void exited.then(() => { clearInterval(timer); resolve("exited"); });
  });
  return {
    ready, exited, output: () => output,
    async kill() { child.kill("SIGKILL"); return exited; },
    async stop() { if (child.exitCode === null && child.signalCode === null) child.kill("SIGTERM"); return exited; },
  };
}

describe("one Reader per library", () => {
  it("refuses a second Reader on the same folder and allows one after the first stops", async () => {
    const library = join(root, "library");
    const first = startServer(library);
    try {
      expect(await first.ready).toBe("listening");
      const second = startServer(library);
      expect(await second.ready).toBe("exited");
      expect(await second.exited).toBe(1);
      expect(second.output()).toMatch(/Another Reader is already using the library in .*library/);

      const elsewhere = startServer(join(root, "other"));
      expect(await elsewhere.ready).toBe("listening");
      await elsewhere.stop();
    } finally {
      await first.stop();
    }
    const third = startServer(library);
    expect(await third.ready).toBe("listening");
    await third.stop();
  }, 60_000);

  it("is free again when a Reader was killed without stopping", async () => {
    const library = join(root, "library");
    const first = startServer(library);
    expect(await first.ready).toBe("listening");
    // SIGKILL leaves no chance to clean up, as after a crash.
    await first.kill();
    const next = startServer(library);
    expect(await next.ready).toBe("listening");
    await next.stop();
  }, 60_000);
});

describe("Word printing inside the app", () => {
  afterEach(() => usePagePrinter(null));

  it("prints the converted page with the given printer and needs no installed browser", async () => {
    const markdown = join(root, "draft.md");
    await writeFile(markdown, "---\ntitle: Printed by the app itself\n---\n\nWe enrolled zephyrine participants.\n");
    const docx = join(root, "draft.docx");
    execFileSync(pandocCommand(), [markdown, "-o", docx]);
    const pdf = await readFile("tests/fixtures/cardiology.pdf");
    const pages: string[] = [];
    const previous = process.env.READER_CHROME_PATH;
    process.env.READER_CHROME_PATH = join(root, "no-browser-here");
    try {
      usePagePrinter(async (page) => { pages.push(await readFile(page, "utf8")); return pdf; });
      const result = await convertWordToPdf(await readFile(docx), "draft.docx");
      expect(result.title).toBe("Printed by the app itself");
      expect(result.pdf.equals(pdf)).toBe(true);
      expect(pages).toHaveLength(1);
      expect(pages[0]).toMatch(/zephyrine participants/);
      expect(pages[0]).toMatch(/default-src 'none'/);
    } finally {
      if (previous === undefined) delete process.env.READER_CHROME_PATH;
      else process.env.READER_CHROME_PATH = previous;
    }
  });
});

describe("outside service addresses", () => {
  it("accept https, and plain http only on this computer, for local stand-ins", async () => {
    const { serviceBaseUrl } = await import("../../src/server/adapters/literature-http");
    expect(serviceBaseUrl("https://eutils.ncbi.nlm.nih.gov/entrez/eutils").href).toBe("https://eutils.ncbi.nlm.nih.gov/entrez/eutils/");
    expect(serviceBaseUrl("http://127.0.0.1:4000").href).toBe("http://127.0.0.1:4000/");
    expect(serviceBaseUrl("http://localhost:4000/v2/").href).toBe("http://localhost:4000/v2/");
    for (const refused of ["http://eutils.ncbi.nlm.nih.gov/", "http://127.0.0.2.example.org/", "ftp://127.0.0.1/", "https://user:secret@example.org/", "https://example.org/?q=1"]) {
      expect(() => serviceBaseUrl(refused), refused).toThrow();
    }
  });
});

describe("the app's right-click menu", () => {
  const flags = { canCut: true, canCopy: true, canPaste: true, canSelectAll: true };
  const page = { isEditable: false, selectionText: "", misspelledWord: "", dictionarySuggestions: [], editFlags: flags };
  const shown = (items: ReturnType<typeof contextMenuItems>) => items.map((item) => item.type === "separator" ? "—" : item.label ?? item.role);

  it("offers nothing on a page with no selected text", () => {
    expect(contextMenuItems(page, () => undefined)).toEqual([]);
  });

  it("offers Copy for text selected in a page or a PDF", () => {
    expect(shown(contextMenuItems({ ...page, selectionText: "prognosis" }, () => undefined))).toEqual(["copy"]);
  });

  it("offers editing in a text field, with spelling suggestions first", () => {
    const replaced: string[] = [];
    const items = contextMenuItems({ ...page, isEditable: true, misspelledWord: "prognsis", dictionarySuggestions: ["prognosis"], editFlags: { ...flags, canCut: false } },
      (word) => replaced.push(word));
    expect(shown(items)).toEqual(["prognosis", "—", "cut", "copy", "paste", "—", "selectAll"]);
    expect(items.find((item) => item.role === "cut")?.enabled).toBe(false);
    (items[0].click as () => void)();
    expect(replaced).toEqual(["prognosis"]);
  });
});
