import { execFileSync } from "node:child_process";
import { mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { eq } from "drizzle-orm";
import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { openDatabase } from "../../src/server/database";
import type { ReaderDatabase } from "../../src/server/database";
import { assignCitekeys, renderReferences } from "../../src/server/reference-export";
import { papers } from "../../src/server/schema";

function withLibrary(run: (db: ReaderDatabase, ids: string[]) => void) {
  const directory = mkdtempSync(join(tmpdir(), "reader-reference-export-"));
  const database = openDatabase(directory);
  try {
    const now = new Date();
    const ids = ["Effect of {blood pressure} & prognosis", "Effect on follow-up"].map((title) => {
      const id = ulid();
      database.db.insert(papers).values({
        id, title, authors: ["Félix Gómez", "Cardiovascular Trial Group"], journal: "Clinical Research",
        year: 2024, readStatus: "queued", aiPolicy: "local_only", hasTextLayer: false, pageCount: 0,
        createdAt: now, updatedAt: now,
      }).run();
      return id;
    });
    run(database.db, ids);
  } finally {
    database.close();
    rmSync(directory, { recursive: true, force: true });
  }
}

describe("reference exports", () => {
  it("assigns distinct keys and retains them after metadata edits and repeated subset exports", () => {
    withLibrary((db, ids) => {
      const first = assignCitekeys(db);
      const keys = first.map(({ citekey }) => citekey);
      expect(new Set(keys)).toEqual(new Set(["gomez2024effect", "gomez2024effect-2"]));
      db.update(papers).set({ title: "New title", authors: ["New Author"] }).where(eq(papers.id, ids[0])).run();
      const second = assignCitekeys(db);
      expect(second.map(({ citekey }) => citekey)).toEqual(keys);
      expect(assignCitekeys(db, ids.slice(1)).map(({ citekey }) => citekey))
        .toEqual(first.filter(({ id }) => id === ids[1]).map(({ citekey }) => citekey));
      expect(assignCitekeys(db, [])).toEqual([]);
    });
  });

  it("exports BibTeX that Pandoc parses, including protected special characters", () => {
    withLibrary((db) => {
      const references = assignCitekeys(db);
      const input = renderReferences(references, "bibtex");
      const output = execFileSync(pandocCommand(), ["--from=bibtex", "--to=csljson"], { input, encoding: "utf8" });
      const parsed: unknown = JSON.parse(output);
      expect(parsed).toEqual(expect.arrayContaining(
        references.map(({ citekey, title }) => expect.objectContaining({ id: citekey, title })),
      ));
    });
  });

  it("writes a complete RIS record per paper and a CSL-JSON issued date", () => {
    withLibrary((db) => {
      const references = assignCitekeys(db);
      const text = renderReferences(references, "ris");
      expect(text.match(/^TY {2}- JOUR$/gm)).toHaveLength(2);
      expect(text.match(/^ER {2}-$/gm)).toHaveLength(2);
      expect(text).toContain("AU  - Félix Gómez");
      const output: unknown = JSON.parse(renderReferences(references, "csl-json"));
      expect(output).toEqual(expect.arrayContaining([
        expect.objectContaining({ type: "article-journal", issued: { "date-parts": [[2024]] } }),
      ]));
    });
  });
});
