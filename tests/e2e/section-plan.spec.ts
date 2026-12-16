import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext, type Page } from "@playwright/test";
import { manuscriptPlanSchema } from "../../src/shared/manuscript-plan";
import { noteSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

async function withReader(run: (url: string) => Promise<void>) {
  const dir = await mkdtemp(join(tmpdir(), "reader-m59-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    await run(reader.url);
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
}

async function setUp(request: APIRequestContext, url: string, notes: string[], markdown?: string) {
  const paper = await importPaperFixture(request, url);
  const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Frailty project", cslStyle: "ama" } })).json());
  const api = url + "/api/projects/" + project.id;
  expect((await request.put(api + "/papers", { data: { paperIds: [paper.id] } })).ok()).toBe(true);
  for (const bodyMd of notes) {
    const response = await request.post(`${url}/api/papers/${paper.id}/notes`, { data: { bodyMd, noteType: "paper" } });
    expect(response.ok()).toBe(true);
    noteSchema.parse(await response.json());
  }
  if (markdown) {
    const start = manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
    expect((await request.put(api + "/manuscript", { data: { markdown, expectedVersion: start.version } })).ok()).toBe(true);
  }
  return { api, write: `${url}/projects/${project.id}?tab=write` };
}

const manuscript = async (request: APIRequestContext, api: string) => manuscriptSchema.parse(await (await request.get(api + "/manuscript")).json());
const plans = async (request: APIRequestContext, api: string) => manuscriptPlanSchema.array().parse(await (await request.get(api + "/manuscript/plans")).json());
const editorOf = (page: Page) => page.getByRole("textbox", { name: "Manuscript text" });
const paragraphOf = (page: Page) => page.getByRole("group", { name: "Claude's paragraph" });
const planOf = (page: Page) => page.getByRole("complementary", { name: "Project notes" }).getByRole("region", { name: "Plan a section" });

/** Counts the requests that ask Claude for a plan or for one of its paragraphs. */
function countPlanning(page: Page) {
  const counts = { plan: 0, item: 0 };
  page.on("request", (request) => {
    if (request.method() !== "POST") return;
    if (request.url().endsWith("/manuscript/plans")) counts.plan += 1;
    if (/\/manuscript\/plans\/[^/]+\/items\/[^/]+\/draft$/u.test(request.url())) counts.item += 1;
  });
  return counts;
}

const findings = [
  "Frail adults had 12.5% mortality at 5 years.",
  "Frailty predicted heart failure in 640 older patients.",
  "Grip strength fell by 4.1 kg over follow-up.",
];

test("Plan a section: paragraphs in order, drag, untick and delete, kept through a reload; Write next proposes each ticked paragraph and Keep marks it written", async ({ page }, info) => {
  test.setTimeout(120_000);
  await withReader(async (url) => {
    const fixture = await setUp(page.request, url, findings);
    const counts = countPlanning(page);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const plan = planOf(page);
    const start = await manuscript(page.request, fixture.api);

    // Planning needs a section: the cursor is placed in the Introduction.
    await editor.locator(".cm-line", { hasText: "Introduction" }).click();
    await plan.getByRole("button", { name: "Plan this section" }).click();
    const items = plan.getByRole("listitem");
    await expect(items).toHaveCount(3);
    for (const [index, finding] of findings.entries()) await expect(items.nth(index)).toContainText(finding);
    await expect(items.nth(0)).toContainText("Uses your note on");
    expect(counts.plan).toBe(1);
    await page.locator(".project-write").screenshot({ path: info.outputPath("plan.png") });

    // A paragraph dropped beside the list, on the page, changes neither the text nor the plan.
    await items.nth(0).dragTo(editor.locator(".cm-line", { hasText: "Methods" }));
    // The same drop as the browser would deliver it, with what the paragraph put on the drag, straight onto the text.
    await page.evaluate(() => {
      const item = document.querySelector(".section-plan-item");
      const line = [...document.querySelectorAll(".cm-line")].find((node) => node.textContent?.includes("Methods"));
      if (!item || !line) throw new Error("Missing the paragraph or the line.");
      const dataTransfer = new DataTransfer();
      const box = line.getBoundingClientRect();
      const at = { bubbles: true, cancelable: true, dataTransfer, clientX: box.left + 5, clientY: box.top + box.height / 2 };
      item.dispatchEvent(new DragEvent("dragstart", at));
      line.dispatchEvent(new DragEvent("dragover", at));
      line.dispatchEvent(new DragEvent("drop", at));
      item.dispatchEvent(new DragEvent("dragend", at));
    });
    await page.waitForTimeout(1_600);
    const untouched = await manuscript(page.request, fixture.api);
    expect([untouched.markdown, untouched.version]).toEqual([start.markdown, start.version]);
    await expect(editor.locator(".cm-line").filter({ hasText: /^\d+$/u })).toHaveCount(0);
    await expect(items.nth(0)).toContainText(findings[0]);

    // Drag the third paragraph to the top, then move it down one with the button.
    await items.nth(2).dragTo(items.nth(0));
    await expect(items.nth(0)).toContainText(findings[2]);
    await items.nth(0).getByRole("button", { name: "Move down" }).click();
    await expect(items.nth(1)).toContainText(findings[2]);
    await expect(items.nth(0)).toContainText(findings[0]);
    // Untick it, and delete the heart-failure paragraph.
    await items.nth(1).getByRole("checkbox", { name: "Include this paragraph" }).uncheck();
    await items.nth(2).getByRole("button", { name: "Delete paragraph" }).click();
    await expect(items).toHaveCount(2);
    await expect.poll(async () => (await plans(page.request, fixture.api))[0].items.map(({ says, included }) => [says, included]))
      .toEqual([[findings[0], true], [findings[2], false]]);

    // The plan survives a reload.
    await page.reload();
    await expect(editor).toHaveAttribute("contenteditable", "true");
    await editor.locator(".cm-line", { hasText: "Introduction" }).click();
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText(findings[0]);
    await expect(items.nth(1).getByRole("checkbox", { name: "Include this paragraph" })).not.toBeChecked();

    // Write next proposes the first ticked paragraph; nothing enters the page before Keep.
    const next = plan.getByRole("button", { name: "Write next" });
    await next.click();
    const block = paragraphOf(page);
    await expect(block).toContainText("Claude's paragraph for Introduction");
    await expect(block).toContainText("Reported values included 12.5 and 5");
    await expect(items.nth(0)).toContainText("Waiting in the page");
    // The block is drawn inside the editor, but it is not a line of the text.
    await expect(editor.locator(".cm-line", { hasText: "Reported values" })).toHaveCount(0);
    // The unticked paragraph is skipped, so there is nothing more to write.
    await expect(next).toBeDisabled();
    await page.waitForTimeout(1_400);
    expect((await manuscript(page.request, fixture.api)).markdown).toBe(start.markdown);

    await block.getByRole("button", { name: "Keep" }).click();
    await expect(block).toHaveCount(0);
    await expect(editor).toContainText("Reported values included 12.5 and 5");
    await expect(items.nth(0)).toContainText("Written");
    await expect.poll(async () => (await plans(page.request, fixture.api))[0].items.map(({ written }) => written)).toEqual([true, false]);

    await items.nth(1).getByRole("checkbox", { name: "Include this paragraph" }).check();
    await next.click();
    await expect(block).toContainText("Reported values included 4.1");
    await block.getByRole("button", { name: "Keep" }).click();
    await expect(items.nth(1)).toContainText("Written");
    await expect(next).toBeDisabled();
    await expect.poll(async () => (await manuscript(page.request, fixture.api)).markdown).toContain("Reported values included 4.1");
    expect(counts).toEqual({ plan: 1, item: 2 });
    // After Undo, a paragraph can be written again.
    await items.nth(1).getByRole("button", { name: "Mark as not written" }).click();
    await expect(items.nth(1)).not.toContainText("Written");
    await expect(next).toBeEnabled();
    await expect.poll(async () => (await plans(page.request, fixture.api))[0].items.map(({ written }) => written)).toEqual([true, false]);

    await page.locator(".project-write").screenshot({ path: info.outputPath("written.png") });
    await plan.getByRole("button", { name: "Delete plan" }).click();
    await expect(items).toHaveCount(0);
    expect(await plans(page.request, fixture.api)).toEqual([]);
  });
});

test("Plan the Discussion: your Results are compared only with your permission; Stop drops a paragraph being written", async ({ page }, info) => {
  test.setTimeout(120_000);
  await withReader(async (url) => {
    const markdown = "## Introduction\n\nFrailty is common.\n\n## Methods\n\nWe enrolled 5,000 adults.\n\n## Results\n\nThe HR for death was 1.32 in frail adults.\n\n## Discussion\n";
    const fixture = await setUp(page.request, url, [findings[0], "Frailty predicted heart failure in 640 older patients, slowly."], markdown);
    const counts = countPlanning(page);
    await page.goto(fixture.write);
    const editor = editorOf(page);
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const plan = planOf(page);

    await editor.locator(".cm-line", { hasText: "Discussion" }).click();
    await plan.getByRole("button", { name: "Plan this section" }).click();
    await expect(plan).toContainText("Claude compares your Results with these papers.");
    await expect(plan.getByRole("listitem")).toHaveCount(0);
    expect(counts.plan).toBe(1);
    await plan.getByRole("button", { name: "Allow and plan" }).click();
    const items = plan.getByRole("listitem");
    await expect(items).toHaveCount(2);
    await expect(items.nth(0)).toContainText(/Consistent with \S+/u);
    await expect(items.nth(1)).toContainText(/Differs from .+, older patients/u);
    await page.locator(".project-write").screenshot({ path: info.outputPath("discussion.png") });
    await page.setViewportSize({ width: 760, height: 900 });
    await page.screenshot({ path: info.outputPath("narrow.png"), fullPage: true });
    await page.setViewportSize({ width: 1280, height: 900 });

    const next = plan.getByRole("button", { name: "Write next" });
    await next.click();
    const block = paragraphOf(page);
    await expect(block).toContainText("Claude's paragraph for Discussion");
    await block.getByRole("button", { name: "Keep" }).click();
    await expect(items.nth(0)).toContainText("Written");

    // The second paragraph is slow; Stop drops it and it stays to be written.
    await next.click();
    await expect(items.nth(1)).toContainText("Writing");
    await plan.getByRole("button", { name: "Stop" }).click();
    await expect(block).toHaveCount(0);
    await expect(next).toBeEnabled();
    await expect.poll(async () => (await plans(page.request, fixture.api))[0].items.map(({ written }) => written)).toEqual([true, false]);
    await expect(editor.locator(".cm-line", { hasText: "640" })).toHaveCount(0);
    expect(counts).toEqual({ plan: 2, item: 2 });

    // A section of your own is not planned.
    await editor.locator(".cm-line", { hasText: "We enrolled" }).click();
    await plan.getByRole("button", { name: "Plan this section" }).click();
    await expect(plan.getByRole("alert")).toContainText("not for your Methods or Results");
  });
});
