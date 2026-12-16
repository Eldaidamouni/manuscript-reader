import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type APIRequestContext } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { manuscriptSchema, projectSchema } from "../../src/shared/projects";
import { startReader } from "./local-server";

async function addReference(request: APIRequestContext, url: string, metadata: Record<string, unknown>) {
  const response = await request.post(url + "/api/references", {
    data: { journal: null, year: null, doi: null, pmid: null, pmcid: null, abstract: null, ...metadata },
  });
  expect(response.ok()).toBe(true);
  return paperSchema.parse(await response.json());
}

test("Write shows a numbered References list that follows the saved text", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-m51-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url ? route.continue() : route.abort());
    const request = page.request;
    const gamma = await addReference(request, url, { title: "Gamma trial", authors: ["Gamma, Gil"], journal: "Circulation", year: 2021 });
    const alpha = await addReference(request, url, {
      title: "Alpha cohort and blood pressure", authors: ["Alpha, Ann", "Beta, Bob"],
      journal: "Journal of the American Heart Association", year: 2020, doi: "10.1161/jaha.119.014567",
    });
    const project = projectSchema.parse(await (await request.post(url + "/api/projects", { data: { name: "Citation fixture", cslStyle: "ama" } })).json());
    const route = url + "/api/projects/" + project.id;
    expect((await request.put(route + "/papers", { data: { paperIds: [gamma.id, alpha.id] } })).ok()).toBe(true);
    // The BibTeX export gives the project's papers their citation keys.
    expect((await request.get(url + `/api/references/export?format=bibtex&projectId=${project.id}`)).ok()).toBe(true);
    const key = async (id: string) => paperSchema.parse(await (await request.get(url + "/api/papers/" + id)).json()).citekey;
    const gammaKey = await key(gamma.id);
    const alphaKey = await key(alpha.id);
    expect(gammaKey && alphaKey).toBeTruthy();

    // Without citations there is no list.
    await page.goto(url + `/projects/${project.id}?tab=write`);
    const editor = page.getByRole("textbox", { name: "Manuscript text" });
    await expect(editor).toHaveAttribute("contenteditable", "true");
    const references = page.getByRole("region", { name: "Cited references" });
    await expect(references).toHaveCount(0);

    const current = manuscriptSchema.parse(await (await request.get(route + "/manuscript")).json());
    expect((await request.put(route + "/manuscript", {
      data: {
        markdown: `## Introduction\n\nRisk rose [@${gammaKey}].\n\nBoth agree [@${alphaKey}; @${gammaKey}]. Missing [@zz2000none].\n`,
        expectedVersion: current.version,
      },
    })).ok()).toBe(true);
    await page.reload();
    await expect(references).toBeVisible();
    await expect(references.getByRole("heading", { name: "References", level: 2 })).toBeVisible();
    const numbered = references.getByRole("list", { name: "Numbered references" }).getByRole("listitem");
    await expect(numbered).toHaveText([
      /^1\.\s*Gamma G\. Gamma trial\. Circulation\. Published online 2021\.$/,
      /^2\.\s*Alpha A, Beta B\. Alpha cohort and blood pressure\. Journal of the American Heart Association\. Published online 2020\. doi:10\.1161\/jaha\.119\.014567$/,
    ]);
    await expect(numbered.nth(0).locator("i")).toHaveText("Circulation");
    await expect(references.getByRole("list", { name: "Citations without a reference" }).getByRole("listitem"))
      .toHaveText([/zz2000none.*not a paper in this project/]);
    // In the page, citations show the same numbers; a key outside the project is a red "?".
    await expect(editor.locator(".cm-citation")).toHaveText(["1", "1,2", "?"]);
    await expect(editor.locator(".cm-citation").nth(2)).toHaveAttribute("aria-label", "Citation: zz2000none is not a paper in this project");

    // A cited paper in Recently deleted says so, and points to where it can be restored.
    expect((await request.delete(url + "/api/papers/" + gamma.id)).ok()).toBe(true);
    await page.reload();
    await expect(numbered).toHaveText([/^1\.\s*Alpha A, Beta B\. Alpha cohort/]);
    await expect(references.getByRole("list", { name: "Citations without a reference" }).getByRole("listitem")).toHaveText([
      new RegExp(`${gammaKey}.*in Recently deleted.*Settings`),
      /zz2000none.*not a paper in this project/,
    ]);
    expect((await request.post(url + "/api/deleted/papers/restore", { data: { paperIds: [gamma.id] } })).ok()).toBe(true);
    await page.reload();
    await expect(numbered).toHaveCount(2);

    // Moving a paragraph up renumbers the list once the page has saved itself.
    const saved = page.getByRole("status").filter({ hasText: /^Saved$/u });
    await editor.locator(".cm-line", { hasText: "Both agree" }).click();
    await page.keyboard.press("Alt+ArrowUp");
    await page.keyboard.press("Alt+ArrowUp");
    await expect(saved).toBeVisible();
    await expect(numbered).toHaveText([/^1\.\s*Alpha A, Beta B\. Alpha cohort/, /^2\.\s*Gamma G\. Gamma trial/]);

    // Deleting the line with the first citations renumbers the list again.
    await page.keyboard.press("Shift+ControlOrMeta+k");
    await expect(saved).toBeVisible();
    await expect(numbered).toHaveText([/^1\.\s*Gamma G\. Gamma trial/]);
    await expect(references.getByRole("list", { name: "Citations without a reference" })).toHaveCount(0);
    expect(manuscriptSchema.parse(await (await request.get(route + "/manuscript")).json()).markdown).not.toContain("Both agree");

    // Switching the project to Vancouver changes the list's style.
    await page.getByRole("button", { name: "Edit project" }).click();
    await page.getByRole("dialog").getByRole("combobox", { name: /citation style/i }).selectOption("vancouver");
    await page.getByRole("dialog").getByRole("button", { name: /^Save/ }).click();
    await expect(numbered).toHaveText([/^1\.\s*Gamma G\. Gamma trial\. Circulation\. 2021\.$/]);

    // At a narrow width the list stays under the editor and readable.
    await page.setViewportSize({ width: 760, height: 900 });
    await references.scrollIntoViewIfNeeded();
    await expect(numbered.first()).toBeVisible();
    const box = await references.boundingBox();
    expect(box?.width ?? 0).toBeGreaterThan(300);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
