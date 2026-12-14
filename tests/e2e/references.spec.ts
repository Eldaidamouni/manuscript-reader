import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { zoteroCollectionsSchema, zoteroImportResultSchema } from "../../src/shared/references";
import { startReader } from "./local-server";

test("resolve references, export stable keys, and import a Zotero fixture collection", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m4-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, {
      LITERATURE_PROVIDER: "fake", REFERENCES_PROVIDER: "fake", ZOTERO_LOCAL_API: "on",
    });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url
      ? route.continue()
      : route.abort());
    await page.goto(url + "/references");
    const identifier = page.getByRole("textbox", { name: "Identifier", exact: true });
    const add = page.getByRole("button", { name: "Add paper", exact: true });
    async function resolve(type: "doi" | "pmid", value: string) {
      await add.click();
      await page.getByRole("button", { name: "Look up a DOI or PMID" }).click();
      await page.getByLabel("Identifier type").selectOption(type);
      await identifier.fill(value);
      const pending = page.waitForResponse((response) =>
        response.request().method() === "POST" && new URL(response.url()).pathname === "/api/references/resolve");
      await page.getByRole("button", { name: "Resolve reference" }).click();
      const found = paperSchema.parse(await (await pending).json());
      await expect(page).toHaveURL(new RegExp(`/paper/${found.id}$`));
      return found;
    }

    const byPmid = await resolve("pmid", "38682102");
    expect(byPmid.doi).toBe("10.3389/fcvm.2024.1342379");
    const byDoi = await resolve("doi", "10.3389/fcvm.2024.1342379");
    expect(byDoi.id).toBe(byPmid.id);

    await expect(page.getByText(byDoi.title, { exact: true }).first()).toBeVisible();
    await add.click();
    await page.getByRole("button", { name: "Enter details yourself" }).click();
    await page.getByLabel("Title", { exact: true }).fill("An independently entered reference");
    const savedReference = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/references");
    await page.getByRole("button", { name: "Save reference", exact: true }).click();
    const manuallyAdded = paperSchema.parse(await (await savedReference).json());
    expect(manuallyAdded.title).toBe("An independently entered reference");
    await page.goto(url + `/references?paperId=${manuallyAdded.id}`);
    const details = page.getByRole("dialog", { name: "Paper details" });
    await details.getByLabel("Journal", { exact: true }).fill("Fixture Journal");
    await details.getByLabel("Read status").selectOption("done");
    await details.getByRole("button", { name: "Save details" }).click();
    await expect(details).toBeHidden();
    const edited = paperSchema.parse(await (await page.request.get(url + "/api/papers/" + manuallyAdded.id)).json());
    expect(edited).toMatchObject({ journal: "Fixture Journal", readStatus: "done" });
    await page.getByText("Export", { exact: true }).click();
    const formats = ["BibTeX", "RIS", "CSL-JSON"];
    for (const format of formats) {
      await expect(page.getByRole("link", { name: format, exact: true })).toBeVisible();
    }
    const bibUri = url + "/api/references/export?format=bibtex";
    const firstExport = await page.request.get(bibUri);
    expect(firstExport.headers()["content-disposition"]).toMatch(/attachment.*\.bib/);
    const bibtex = await firstExport.text();
    expect(bibtex).toMatch(/@article\{[^,]+,/);
    expect(await (await page.request.get(bibUri)).text()).toBe(bibtex);

    const collections = await page.request.get(url + "/api/references/zotero/collections");
    const { available, collections: availableCollections } = zoteroCollectionsSchema.parse(await collections.json());
    expect(available).toBe(true);
    const [collection] = availableCollections;
    expect(collection).toBeTruthy();
    await add.click();
    await page.getByRole("button", { name: "Import from Zotero" }).click();
    await page.getByLabel("Zotero collection").selectOption(collection.key);
    const pendingImport = page.waitForResponse((response) =>
      response.request().method() === "POST" && new URL(response.url()).pathname === "/api/references/zotero/import");
    await page.getByRole("button", { name: "Import collection" }).click();
    const counts = zoteroImportResultSchema.parse(await (await pendingImport).json());
    expect(counts.imported + counts.matched).toBeGreaterThan(0);
    const updated = paperSchema.array().parse(await (await page.request.get(url + "/api/papers")).json());
    expect(updated.find(({ id }) => id === byDoi.id)?.citekey).toBeTruthy();
    expect(updated.some(({ fileSha256 }) => fileSha256 !== null)).toBe(true);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
