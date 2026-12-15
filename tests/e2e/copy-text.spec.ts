import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

test("text selected in a PDF can be copied", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-copy-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir);
    const paper = await importPaperFixture(page.request, reader.url);
    await page.goto(`${reader.url}/paper/${paper.id}`);
    await selectFixtureTitle(page);

    // ⌘C sends this event to the selected text, and the browser puts on the clipboard what its handlers set.
    const copied = await page.evaluate(() => {
      const data = new DataTransfer();
      const start = document.getSelection()?.anchorNode?.parentElement;
      start?.dispatchEvent(new ClipboardEvent("copy", { clipboardData: data, bubbles: true, cancelable: true }));
      return data.getData("text/plain");
    });
    expect(copied).toBe("on long-term prognosis of elderly");
  } finally {
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
