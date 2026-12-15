import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema } from "../../src/shared/library";
import { outlineNodeSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

// The owner's case in neutral words: the second sentence is the paper citing its reference 2.
const passage = [
  "Serum natriuretic reflects cardiac strain only in part.",
  "Its level also varies with factors that change muscle mass or turnover, among them diet, physical activity, smoking, obesity and inflammation.2",
  "Several cohorts have since reported that troponin T depends less on muscle mass and predicts cardiovascular events more closely.",
].join(" ");

test("the check list warns about copied wording and about what the paper cites from elsewhere", async ({ page }, info) => {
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
    const note = noteSchema.parse(await (await request.post(paperUrl + "/notes", {
      data: { noteType: "highlight", highlightId: highlight.id, bodyMd: "good for intro" },
    })).json());
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", {
      data: { name: "Cardiac markers", targetJournal: "", cslStyle: "vancouver" },
    })).json());
    const api = url + "/api/projects/" + project.id;
    await request.put(api + "/papers", { data: { paperIds: [paper.id] } });
    const section = outlineNodeSchema.parse(await (await request.post(api + "/outline", { data: { title: "Introduction" } })).json());
    const point = outlineNodeSchema.parse(await (await request.post(api + "/outline", { data: { title: "Why two markers", parentId: section.id } })).json());
    const pointUrl = api + "/outline/" + point.id;
    await request.put(pointUrl + "/notes", { data: { noteIds: [note.id] } });

    // The first draft gives the paper's citation key; the fake writes it in its own words, with no warnings.
    const drafted = outlineNodeSchema.parse(await (await request.post(pointUrl + "/draft", { data: { expectedVersion: 0 } })).json());
    expect(drafted.issues).toEqual([]);
    const key = /\[@([^\]]+)\]/u.exec(drafted.draftMd)?.[1];
    expect(key).toBeTruthy();

    const copied = [
      `Its level also varies with factors that change muscle mass or turnover, such as diet and physical activity [@${key}].`,
      `Cohorts have since reported that troponin T depends less on muscle mass and predicts cardiovascular events more closely [@${key}].`,
    ];
    const saved = outlineNodeSchema.parse(await (await request.patch(pointUrl, { data: { draftMd: copied.join(" ") } })).json());
    expect(saved.issues.map(({ code }) => code)).toEqual(["close-wording", "secondary-citation", "close-wording"]);

    for (const width of [1440, 700]) {
      await page.setViewportSize({ width, height: 1000 });
      await page.goto(url + "/projects/" + project.id + "?tab=write");
      await page.getByRole("button", { name: "Why two markers", exact: true }).click();
      await expect(page.getByText("Check before using")).toBeVisible();
      await expect(page.getByRole("list", { name: "Draft verification issues" }).getByRole("listitem")).toHaveText([
        // One sentence, quoted once, with both of its warnings.
        `“${copied[0]}” Close to the paper's wording. Rephrase before using. The paper cites another source for this. Cite the original if you use it.`,
        `“${copied[1]}” Close to the paper's wording. Rephrase before using.`,
      ]);
      await page.locator(".project-issues").screenshot({ path: info.outputPath(`wording-${width}.png`) });
    }

    // Rewritten in fresh words, from the paper's own part, the draft passes.
    const editor = page.getByRole("textbox", { name: "Draft text" });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.fill(`Troponin T is less tied to muscle mass than natriuretic and tracks cardiovascular risk more closely [@${key}].`);
    await page.getByRole("button", { name: "Save draft", exact: true }).click();
    await expect(page.getByRole("status").filter({ hasText: "Saved. No problems found." })).toBeVisible();
    await expect(page.getByText("Check before using")).toHaveCount(0);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
