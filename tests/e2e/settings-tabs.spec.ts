import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("Settings in tabs: a line on what is set up, Usage inside, ⌘, and Back between tabs (M86)", async ({ page }, info) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-settings-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake", NCBI_EMAIL: "" });
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    expect((await page.request.post(`${url}/api/papers/${paper.id}/summary/suggest`, { headers: { Origin: url } })).ok()).toBe(true);
    await page.goto(`${url}/library`);
    // The page listens for keys once it has drawn.
    await expect(page.getByRole("heading", { name: "Library", exact: true })).toBeVisible();

    // ⌘, (Ctrl+, elsewhere) opens Settings at "AI and usage".
    const mac = await page.evaluate(() => /Mac/.test(navigator.platform));
    await page.keyboard.press(mac ? "Meta+Comma" : "Control+Comma");
    await expect(page).toHaveURL(`${url}/settings`);
    const tabs = page.getByRole("navigation", { name: "Settings sections" });
    await expect(tabs.getByRole("link")).toHaveText(["AI and usage", "Literature", "Library and data", "Appearance and keys"]);
    await expect(tabs.getByRole("link", { name: "AI and usage" })).toHaveAttribute("aria-current", "page");
    await expect(page.getByRole("region", { name: "AI and usage" }).getByRole("region", { name: "Claude" })).toBeVisible();
    // Usage is here, its details on request.
    const usage = page.getByRole("region", { name: "Usage", exact: true });
    await expect(usage).toContainText("1 request");
    await expect(usage.getByRole("region", { name: "By paper" })).toHaveCount(0);
    await usage.getByRole("button", { name: /^Show details/ }).click();
    await expect(usage.getByRole("region", { name: "By paper" })).toContainText(paper.title);
    // The sidebar has no Usage entry any more.
    await expect(page.getByRole("navigation", { name: "Screens" }).getByRole("link", { name: "Usage" })).toHaveCount(0);

    // The line says what is set up and what is missing, and leads to its tab.
    const setup = page.getByRole("list", { name: "Setup" });
    await expect(setup).toContainText("Claude connected");
    await expect(setup).toContainText("PubMed needs an email");
    await expect(setup).toContainText("No library link");
    await setup.getByRole("link", { name: /PubMed needs an email/ }).click();
    await expect(page).toHaveURL(`${url}/settings?tab=literature`);
    await expect(page.getByRole("region", { name: "Your email" })).toBeVisible();

    // A longer explanation is one click away.
    const help = page.getByRole("region", { name: "Your library" });
    await expect(help.getByText("Paste the start of your library’s off-campus link")).toBeHidden();
    await help.getByText("More", { exact: true }).click();
    await expect(help.getByText(/Paste the start of your library’s off-campus link/)).toBeVisible();
    await page.screenshot({ path: info.outputPath("literature.png"), fullPage: true });

    // Tabs are places: Back returns to the one before.
    await tabs.getByRole("link", { name: "Library and data" }).click();
    await expect(page.getByRole("region", { name: "Storage", exact: true })).toBeVisible();
    await tabs.getByRole("link", { name: "Appearance and keys" }).click();
    await expect(page.getByRole("radiogroup", { name: "Theme" })).toBeVisible();
    await page.goBack();
    await expect(page).toHaveURL(`${url}/settings?tab=data`);
    await page.goBack();
    await expect(page).toHaveURL(`${url}/settings?tab=literature`);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
