import { createHash } from "node:crypto";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { libraryHighlightSchema, noteSchema, paperSchema } from "../../src/shared/library";
import { outlineNodeSchema, paperSummarySchema, projectDetailsSchema, projectSchema } from "../../src/shared/projects";
import { readerStorageSchema } from "../../src/shared/storage";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("storage export and restore preserve a tagged library and its project in a fresh data directory", async ({ page }) => {
  test.setTimeout(60_000);
  const sourceDir = await mkdtemp(join(tmpdir(), "reader-m6-source-"));
  const restoreDir = await mkdtemp(join(tmpdir(), "reader-m6-restore-"));
  let source: Awaited<ReturnType<typeof startReader>> | undefined;
  let target: Awaited<ReturnType<typeof startReader>> | undefined;
  let allowedOrigin: string;
  await page.route("**/*", (route) => new URL(route.request().url()).origin === allowedOrigin
    ? route.continue() : route.abort());
  try {
    source = await startReader(sourceDir, { LLM_PROVIDER: "fake" });
    allowedOrigin = source.url;
    const paper = await importPaperFixture(page.request, source.url);
    const paperPath = "/api/papers/" + paper.id;
    const highlight = libraryHighlightSchema.parse(await (await page.request.post(
      source.url + paperPath + "/highlights", {
        data: {
          kind: "text", pageNumber: 1, quote: "on long-term prognosis of elderly", color: "green",
          rects: [{ left: 0.25, top: 0.2, right: 0.6, bottom: 0.23 }],
        },
      },
    )).json());
    const note = noteSchema.parse(await (await page.request.post(source.url + paperPath + "/notes", {
      data: {
        highlightId: highlight.id, bodyMd: "Follow-up is described in the assigned source.",
        tags: ["Follow-up", "follow-up"], noteType: "claim", sectionHint: "results",
      },
    })).json());
    expect(note.tags).toEqual(["Follow-up"]);
    const summary = paperSummarySchema.parse(await (await page.request.put(source.url + paperPath + "/summary", {
      data: { fields: { studyDesign: { text: "retrospective cohort study", status: "confirmed", pageNumber: 1 } } },
    })).json());

    const project = projectSchema.parse(await (await page.request.post(source.url + "/api/projects", {
      data: { name: "Portable manuscript", cslStyle: "ama" },
    })).json());
    const projectPath = "/api/projects/" + project.id;
    expect((await page.request.put(source.url + projectPath + "/papers", { data: { paperIds: [paper.id] } })).ok()).toBe(true);
    const section = outlineNodeSchema.parse(await (await page.request.post(source.url + projectPath + "/outline", {
      data: { title: "Results" },
    })).json());
    const point = outlineNodeSchema.parse(await (await page.request.post(source.url + projectPath + "/outline", {
      data: { title: "Follow-up", parentId: section.id },
    })).json());
    const pointUrl = source.url + projectPath + "/outline/" + point.id;
    expect((await page.request.put(pointUrl + "/notes", { data: { noteIds: [note.id] } })).ok()).toBe(true);
    const draft = outlineNodeSchema.parse(await (await page.request.post(pointUrl + "/draft", { data: {} })).json());
    expect(draft.issues).toEqual([]);
    const expectedProject = projectDetailsSchema.parse(await (await page.request.get(source.url + projectPath)).json());
    const expectedPapers = paperSchema.array().parse(await (await page.request.get(source.url + "/api/papers")).json());

    await page.goto(source.url + "/settings?tab=data");
    const storage = page.getByRole("region", { name: "Storage", exact: true });
    const snapshot = page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/storage/backup");
    await storage.getByRole("button", { name: "Backup now" }).click();
    expect(readerStorageSchema.parse(await (await snapshot).json()).backups.length).toBeGreaterThan(0);
    const downloaded = page.waitForEvent("download");
    await storage.getByRole("link", { name: "Download library archive" }).click();
    const download = await downloaded;
    const buffer = await readFile(await download.path());
    expect([...buffer.subarray(0, 2)]).toEqual([0x1f, 0x8b]);

    await page.goto("about:blank");
    await source.stop();
    target = await startReader(restoreDir, { LLM_PROVIDER: "fake" });
    allowedOrigin = target.url;
    await page.goto(target.url + "/settings?tab=data");
    await expect(storage.getByRole("button", { name: "Restore library", exact: true })).toBeEnabled();
    await storage.getByLabel("Library archive", { exact: true }).setInputFiles({
      name: download.suggestedFilename(), mimeType: "application/gzip", buffer,
    });
    const confirmed = page.waitForResponse((response) => response.request().method() === "POST"
      && new URL(response.url()).pathname === "/api/storage/restore");
    await page.getByRole("dialog", { name: "Restore library archive" })
      .getByRole("button", { name: "Confirm restore", exact: true }).click();
    const response = await confirmed;
    const restoreBody: unknown = await response.json();
    expect(response.status(), JSON.stringify(restoreBody)).toBe(200);
    const restored = readerStorageSchema.parse(restoreBody);
    expect(restored.restoreAvailable).toBe(false);
    await expect(page.getByText("Library restored.", { exact: true })).toBeVisible();

    expect(paperSchema.array().parse(await (await page.request.get(target.url + "/api/papers")).json())).toEqual(expectedPapers);
    expect(libraryHighlightSchema.array().parse(await (await page.request.get(target.url + paperPath + "/highlights")).json()))
      .toEqual([highlight]);
    expect(noteSchema.array().parse(await (await page.request.get(target.url + paperPath + "/notes")).json())).toEqual([note]);
    expect(paperSummarySchema.parse(await (await page.request.get(target.url + paperPath + "/summary")).json())).toEqual(summary);
    expect(projectDetailsSchema.parse(await (await page.request.get(target.url + projectPath)).json())).toEqual(expectedProject);
    const markdown = await (await page.request.get(target.url + paperPath + "/notes.md")).text();
    expect(markdown).toContain("## Summary");
    expect(markdown).toContain("retrospective cohort study");
    expect(markdown).toContain("Tags Follow-up");
    const pdf = await (await page.request.get(target.url + paperPath + "/pdf")).body();
    expect(createHash("sha256").update(pdf).digest("hex")).toBe(paper.fileSha256);

    const repeat = await page.request.post(target.url + "/api/storage/restore", {
      multipart: { file: { name: download.suggestedFilename(), mimeType: "application/gzip", buffer } },
    });
    expect(repeat.status()).toBe(409);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await target?.stop();
    await source?.stop();
    await Promise.all([rm(sourceDir, { recursive: true, force: true }), rm(restoreDir, { recursive: true, force: true })]);
  }
});

test("the weekly archive folder is chosen, saved to, and turned off in Settings", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-archive-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "library"));
    await importPaperFixture(page.request, reader.url);
    await page.goto(reader.url + "/settings?tab=data");
    const storage = page.getByRole("region", { name: "Storage" });
    await expect(storage.getByText("Weekly full archive")).toBeVisible();
    await expect(storage.getByText("Off", { exact: true })).toBeVisible();

    await storage.getByRole("button", { name: "Choose archive folder" }).click();
    const field = storage.getByLabel("Archive folder");
    await field.fill("relative/folder");
    await storage.getByRole("button", { name: "Save folder" }).click();
    await expect(storage.getByRole("alert")).toContainText("full path");

    const folder = join(dir, "Synced", "Reader Archives");
    await field.fill(folder);
    await storage.getByRole("button", { name: "Save folder" }).click();
    await expect(storage.getByText("Archive folder saved.")).toBeVisible();
    await expect(storage.locator("code", { hasText: folder })).toBeVisible();
    // Choosing a folder saves the first archive at once.
    await expect(storage.getByText(/Last saved/)).toBeVisible();
    const status = readerStorageSchema.parse(await (await page.request.get(reader.url + "/api/storage")).json());
    expect(status.archives).toMatchObject({ directory: folder, source: "saved", entries: [expect.anything()] });

    await storage.getByRole("button", { name: "Turn off weekly archive" }).click();
    await expect(storage.getByText("Weekly archive turned off.")).toBeVisible();
    await expect(storage.getByText("Off", { exact: true })).toBeVisible();
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
