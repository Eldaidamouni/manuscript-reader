import { execFileSync } from "node:child_process";
import { cp, mkdir, mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import Database from "better-sqlite3";
import { drizzle } from "drizzle-orm/better-sqlite3";
import { migrate } from "drizzle-orm/better-sqlite3/migrator";
import { afterEach, beforeEach, describe, expect, it } from "vitest";
import { paperSchema } from "../../src/shared/library";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { createApp } from "../../src/server/app";
import { openDatabase } from "../../src/server/database";
import { findDoi, pageLines, printedTitle, repairText } from "../../src/server/pdf";
import { createLibraryArchive, restoreLibraryArchive } from "../../src/server/storage-archive";

let root: string;
beforeEach(async () => { root = await mkdtemp(join(tmpdir(), "reader-import-")); });
afterEach(() => rm(root, { recursive: true, force: true }));

async function wordFile(name: string, extra = "") {
  const markdown = join(root, name + ".md");
  await writeFile(markdown, `---\ntitle: Lipoprotein results in a test cohort\n---\n\n# Methods\n\nWe enrolled zephyrine participants. See doi:10.1000/cited.1.${extra}\n\n| Group | Count |\n|---|---|\n| Exposed | 60 |\n`);
  const docx = join(root, name + ".docx");
  execFileSync(pandocCommand(), [markdown, "-o", docx]);
  return readFile(docx);
}

describe("paper identity", () => {
  it("chooses the paper's DOI when an editorial's DOI appears first", () => {
    const text = "See page 3531 for the editorial comment on this article (doi:10.1093/eurheartj/eht382)\nAims\nText.\ndoi:10.1093/eurheartj/eht343 ";
    expect(findDoi([{ pageNumber: 1, text }])).toBe("10.1093/eurheartj/eht343");
    expect(findDoi([{ pageNumber: 1, text: text.split("\n")[0] }])).toBeNull();
  });

  it("reads a DOI the PDF broke across two lines after a hyphen or slash (M75)", () => {
    expect(findDoi([{ pageNumber: 1, text: "Journal 2010; 1: 1–9\nDOI:10.1000/S0000-\n0000(10)00001-5\nSee Comment" }])).toBe("10.1000/s0000-0000(10)00001-5");
    expect(findDoi([{ pageNumber: 1, text: "https://doi.org/10.1000/\nexample.2024.12\nAbstract" }])).toBe("10.1000/example.2024.12");
    // A DOI that ends a line whole is not joined to the word below it.
    expect(findDoi([{ pageNumber: 1, text: "doi:10.1000/example.7\nMethods\nText" }])).toBe("10.1000/example.7");
  });

  it("repairs a title stored in the wrong character set, and plain spaces replace odd ones (M75)", () => {
    expect(repairText("a study of 120â€ˆ000 people")).toBe("a study of 120 000 people");
    expect(repairText("The patientâ€™s view")).toBe("The patient’s view");
    // Correct text with accents is left alone.
    expect(repairText("Sällman Almén and Gutiérrez")).toBe("Sällman Almén and Gutiérrez");
    expect(repairText("A â test")).toBe("A â test");
  });

  it("joins the largest lines into the printed title", () => {
    expect(printedTitle([
      { text: "CLINICAL RESEARCH", size: 13 }, { text: "High-density lipoprotein cholesterol,", size: 23 }, { text: "", size: 0 },
      { text: "and cardiovascular mortality", size: 23 }, { text: "A. Author and B. Author with C. Author", size: 13 }, { text: "M", size: 60 },
    ])).toBe("High-density lipoprotein cholesterol, and cardiovascular mortality");
    expect(printedTitle([{ text: "Short", size: 20 }])).toBeNull();
  });
});

describe("page text order", () => {
  const run = (str: string, left: number, width: number, hasEOL = false) => ({ str, transform: [10, 0, 0, 10, left, 0], width, hasEOL });
  it("keeps left-to-right runs as they are", () => {
    expect(pageLines([run("P", 0, 5), run("= 0.02", 6, 20, true), run("Next", 0, 10)])).toBe("P = 0.02\nNext ");
  });
  it("reads Arabic letter shapes from the right and keeps numbers whole", () => {
    // "سنة ٥١" printed as separate shapes from the left.
    expect(pageLines([run("٥١", 0, 10), run(" ", 10, 3), run("\ufe94", 13, 4), run("\ufee8", 17, 3), run("\ufeb3", 20, 6, true)])).toBe("سنة ٥١\n");
  });
});

describe("Word import", () => {
  it("creates a searchable paper, detects the same file, and keeps separate drafts", async () => {
    const library = openDatabase(join(root, "library"));
    try {
      const app = createApp(library.db, library.dataDirectory);
      const send = async (bytes: Buffer<ArrayBuffer>, name: string) => {
        const form = new FormData();
        form.set("file", new File([bytes], name));
        return app.request("/api/papers/import", { method: "POST", body: form });
      };
      const bytes = await wordFile("draft-1");
      const first = await send(bytes, "draft-1.docx");
      expect(first.status).toBe(201);
      const paper = paperSchema.parse(await first.json());
      expect(paper).toMatchObject({ title: "Lipoprotein results in a test cohort", doi: null, sourceFormat: "docx", hasTextLayer: true, aiPolicy: "local_only" });
      const text = JSON.stringify(await (await app.request(`/api/papers/${paper.id}/pages`)).json());
      expect(text).toMatch(/zephyrine participants/);
      expect(text).toMatch(/Exposed/);
      expect(await (await app.request("/api/papers?q=zephyrine")).json()).toHaveLength(1);

      const repeated = await send(bytes, "renamed.docx");
      expect(repeated.status).toBe(200);
      expect(paperSchema.parse(await repeated.json()).id).toBe(paper.id);
      const revised = await send(await wordFile("draft-2", ` ${"A longer revised discussion sentence. ".repeat(12)}`), "draft-2.docx");
      expect(revised.status).toBe(201);
      expect(paperSchema.parse(await revised.json())).toMatchObject({ hasTextLayer: true });

      const legacy = await send(Buffer.from([0xd0, 0xcf, 0x11, 0xe0, 0, 0]), "old.doc");
      expect(legacy.status).toBe(415);
      expect(await legacy.text()).toMatch(/save it as \.docx/);
      expect((await send(Buffer.from("PK\u0003\u0004 word/document.xml broken"), "broken.docx")).status).toBe(422);
    } finally {
      library.close();
    }
  }, 60_000);
});

it("restores an archive made before the M7 database update", async () => {
  const folder = join(root, "old-migrations");
  await cp("drizzle", folder, { recursive: true });
  const journalPath = join(folder, "meta/_journal.json");
  const journal = JSON.parse(await readFile(journalPath, "utf8")) as { entries: { idx: number }[] };
  journal.entries = journal.entries.filter(({ idx }) => idx <= 6);
  await writeFile(journalPath, JSON.stringify(journal));
  const oldDirectory = join(root, "old");
  await mkdir(oldDirectory);
  const old = new Database(join(oldDirectory, "library.sqlite"));
  migrate(drizzle(old), { migrationsFolder: folder });
  old.prepare("INSERT INTO papers (id,title,authors,read_status,ai_policy,has_text_layer,page_count,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?)")
    .run("01K00000000000000000000000", "Archived paper", "[]", "queued", "local_only", 1, 1, 1, 1);
  const archive = await createLibraryArchive(old, oldDirectory);
  const target = openDatabase(join(root, "new"));
  try {
    await restoreLibraryArchive(target.db.$client, target.dataDirectory, new File([await readFile(archive.path)], "old.gz"));
    expect(target.db.$client.prepare("SELECT title, source_format FROM papers").all()).toEqual([{ title: "Archived paper", source_format: null }]);
  } finally {
    await archive.cleanup();
    old.close();
    target.close();
  }
});
