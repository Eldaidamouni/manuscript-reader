import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { aiAnswerSchema, aiSettingsSchema } from "../../src/shared/ai";
import { noteSchema } from "../../src/shared/library";
import { startReader } from "./local-server";
import { importPaperFixture, selectFixtureTitle } from "./paper-fixtures";

test("Ask AI verifies evidence, retains the thread, and saves a labeled note", async ({ page }) => {
  const dir = await mkdtemp(join(tmpdir(), "reader-m2-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    await page.route("**/*", (route) => new URL(route.request().url()).origin === url
      ? route.continue()
      : route.abort());
    const paper = await importPaperFixture(page.request, url);
    const paperUrl = url + "/api/papers/" + paper.id;
    await page.goto(url + "/paper/" + paper.id);
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    const question = chat.getByRole("textbox", { name: "Question" });
    const ask = chat.getByRole("button", { name: "Ask", exact: true });
    await expect(chat.getByText(/fake/i).first()).toBeVisible();

    await question.fill("Give a short exact quote from the paper title.");
    await ask.click();
    const citation = chat.getByRole("button", { name: "Page 1", exact: true }).first();
    await expect(citation).toBeVisible();
    const pageNumber = page.getByRole("textbox", { name: "Page number" });
    await pageNumber.fill("2");
    await pageNumber.press("Enter");
    await expect(pageNumber).toHaveValue("2");
    await citation.click();
    await expect(pageNumber).toHaveValue("1");
    const firstResponse = await page.request.get(paperUrl + "/ask");
    const [first] = aiAnswerSchema.array().parse(await firstResponse.json());
    expect(first.issues).toEqual([]);
    expect(first.text).toContain("on long-term prognosis of elderly");

    await selectFixtureTitle(page);
    await page.getByRole("button", { name: "Ask AI", exact: true }).click();
    await question.fill("Request a deliberately fabricated quote from the fake provider.");
    const selectionRequest = page.waitForRequest((request) =>
      request.method() === "POST" && request.url() === paperUrl + "/ask");
    await ask.click();
    expect((await selectionRequest).postDataJSON()).toMatchObject({
      scope: "selection",
      selection: { pageNumber: 1, text: "on long-term prognosis of elderly" },
    });
    await expect(chat.getByText(/quote not found on p\.1/i).first()).toBeVisible();
    const history = await page.request.get(paperUrl + "/ask");
    const answers = aiAnswerSchema.array().parse(await history.json());
    expect(answers).toHaveLength(2);
    expect(answers.find((answer) => answer.id !== first.id)?.issues).toContainEqual(
      expect.objectContaining({ code: "quote-not-found", pageNumber: 1 }),
    );

    await chat.getByRole("button", { name: "Save as note", exact: true }).first().click();
    await expect.poll(async () => {
      const response = await page.request.get(paperUrl + "/notes");
      return noteSchema.array().parse(await response.json());
    }).toContainEqual(expect.objectContaining({ aiWritten: true }));
    const settings = await page.request.get(url + "/api/ai/settings");
    expect(aiSettingsSchema.parse(await settings.json()).usedTokens).toBeGreaterThan(0);

    await page.reload();
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    await expect(chat.getByText(/quote not found on p\.1/i).first()).toBeVisible();
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
