import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { aiAnswerSchema } from "../../src/shared/ai";
import { startReader } from "./local-server";
import { importPaperFixture } from "./paper-fixtures";

test("chat keeps answering on other screens, remembers the conversation, collapses, and stops", async ({ page }) => {
  test.setTimeout(60_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-chat-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const paper = await importPaperFixture(page.request, url);
    const answers = async () => aiAnswerSchema.array().parse(await (await page.request.get(`${url}/api/papers/${paper.id}/ask`)).json());
    await page.goto(`${url}/paper/${paper.id}`);
    const tab = page.getByRole("tab", { name: "Ask AI", exact: true });
    await tab.click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    const question = chat.getByRole("textbox", { name: "Question" });

    // Leave for another screen while the answer is being written.
    await question.fill("Answer slowly with a quote.");
    await question.press("Enter");
    await expect(chat.getByRole("status").filter({ hasText: "Reading the paper" })).toBeVisible();
    await expect(question).toHaveValue("");
    await page.getByRole("link", { name: "Library", exact: true }).click();
    await expect(page.getByRole("link", { name: "Claude is answering. Open the chat." })).toBeVisible();
    const notice = page.getByRole("link", { name: /Your answer is ready/ });
    await expect(notice).toBeVisible({ timeout: 10_000 });
    await expect(page.getByRole("link", { name: "Claude is answering. Open the chat." })).toHaveCount(0);
    await notice.click();
    const first = chat.getByRole("article", { name: "Answer slowly with a quote." });
    await expect(first).toContainText("on long-term prognosis of elderly");
    await expect(notice).toHaveCount(0);

    // Close the page entirely during a follow-up.
    await question.fill("Slowly repeat my previous question.");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect.poll(async () => (await answers()).map(({ state }) => state)).toEqual(["complete", "pending"]);
    await page.goto("about:blank");
    await expect.poll(async () => (await answers()).map(({ state }) => state), { timeout: 10_000 }).toEqual(["complete", "complete"]);
    const saved = await answers();
    expect(saved[1].text).toBe("You asked: Answer slowly with a quote.");
    expect(saved[1].conversationId).toBe(saved[0].conversationId);
    await page.goto(`${url}/paper/${paper.id}?chat`);
    await expect(chat.getByText("You asked: Answer slowly with a quote.")).toBeVisible();

    // Collapse one answer, then all of them.
    const toggle = first.getByRole("button", { name: "Answer slowly with a quote." });
    await toggle.click();
    await expect(toggle).toHaveAttribute("aria-expanded", "false");
    await expect(first.getByText("on long-term prognosis of elderly")).toBeHidden();
    await chat.getByRole("button", { name: "Collapse all answers" }).click();
    await expect(chat.getByText("You asked: Answer slowly with a quote.")).toBeHidden();
    await chat.getByRole("button", { name: "Expand all answers" }).click();
    await expect(chat.getByText("You asked: Answer slowly with a quote.")).toBeVisible();

    // A new chat starts without the earlier questions. Stop ends an answer.
    await chat.getByRole("button", { name: "New chat" }).click();
    await expect(chat.getByRole("article")).toHaveCount(0);
    await question.fill("Slowly start something else.");
    await question.press("Enter");
    await chat.getByRole("button", { name: "Stop", exact: true }).click();
    await expect(chat.getByRole("alert")).toContainText("Stopped before the answer was finished.");
    await chat.getByRole("button", { name: "Ask again" }).click();
    await expect(question).toHaveValue("Slowly start something else.");
    const all = await answers();
    expect(all[2].state).toBe("failed");
    expect(all[2].conversationId).not.toBe(all[0].conversationId);

    // The unsent question and both conversations remain available.
    await page.getByRole("link", { name: "Usage", exact: true }).click();
    await page.goBack();
    await tab.click();
    await expect(question).toHaveValue("Slowly start something else.");
    await chat.getByRole("combobox", { name: "Conversation" }).selectOption(all[0].conversationId);
    await expect(chat.getByRole("article")).toHaveCount(2);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
