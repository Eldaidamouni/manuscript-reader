import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema, paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { checkRows } from "./check-rows";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

// The owner's case in neutral words: the second sentence is the paper citing its reference 2.
const passage = [
  "Serum aldosterone reflects atrial function only in part.",
  "Its level also varies with factors that change muscle mass or turnover, among them diet, physical activity, smoking, obesity and inflammation.2",
  "Several cohorts have since reported that troponin C depends less on muscle mass and predicts cardiovascular events more closely.",
].join(" ");

test("the Checks under the page warn about copied wording and about what the paper cites from elsewhere", async ({ page }, info) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m43-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const request = page.request;
    const paper = await importPaperFixture(request, url);
    const paperUrl = url + "/api/papers/" + paper.id;
    const highlight = libraryHighlightSchema.parse(await (await request.post(paperUrl + "/highlights", {
      data: { kind: "text", pageNumber: 7, color: "yellow", quote: passage, rects: [{ left: 0.1, top: 0.6, right: 0.4, bottom: 0.62 }] },
    })).json());
    // A note on the highlighted passage makes the passage evidence for the checks.
    noteSchema.parse(await (await request.post(paperUrl + "/notes", {
      data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "good for intro" },
    })).json());
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", {
      data: { name: "Atrial markers", targetJournal: "", cslStyle: "vancouver" },
    })).json());
    const api = url + "/api/projects/" + project.id;
    await request.put(api + "/papers", { data: { paperIds: [paper.id] } });
    // The BibTeX export gives the paper its citation key.
    expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const key = paperSchema.parse(await (await request.get(paperUrl)).json()).citekey;
    expect(key).toBeTruthy();

    const copied = [
      `Its level also varies with factors that change muscle mass or turnover, such as diet and physical activity [@${key}].`,
      `Cohorts have since reported that troponin C depends less on muscle mass and predicts cardiovascular events more closely [@${key}].`,
    ];
    const current = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    const saved = manuscriptSchema.parse(await (await request.put(api + "/manuscript", {
      data: { markdown: `## Introduction\n\n${copied.join(" ")}\n`, expectedVersion: current.version },
    })).json());
    expect(saved.issues.map(({ code }) => code)).toEqual(["close-wording", "secondary-citation", "close-wording"]);

    for (const width of [1440, 700]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(url + "/projects/" + project.id + "?tab=write");
      await expect(page.getByRole("heading", { name: "Checks", level: 2 })).toBeVisible();
      await expect.poll(() => checkRows(page)).toEqual([
        // One sentence, quoted once, with both of its warnings.
        `“${copied[0]}” Close to the paper's wording. Rephrase before using. The paper cites another source for this. Cite the original if you use it.`,
        `“${copied[1]}” Close to the paper's wording. Rephrase before using.`,
      ]);
      await page.locator(".manuscript-checks").screenshot({ path: info.outputPath(`wording-${width}.png`) });
    }

    // Rewritten in fresh words, from the paper's own part, the page passes.
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    // The paragraph wraps over several screen lines, so a triple click selects all of it.
    await editor.locator(".cm-line", { hasText: "Its level" }).click({ clickCount: 3 });
    await page.keyboard.type(`Troponin C is less tied to muscle mass than aldosterone and tracks cardiovascular risk more closely [@${key}].`);
    await expect(page.getByRole("status").filter({ hasText: /^Saved$/u })).toBeVisible();
    await expect(page.getByRole("region", { name: "Checks" })).toHaveCount(0);
    const rewritten = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    expect(rewritten.issues).toEqual([]);
    expect(rewritten.markdown).not.toContain("Its level");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
