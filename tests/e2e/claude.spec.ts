import { execFileSync } from "node:child_process";
import { mkdtemp, rm, writeFile } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { paperSchema } from "../../src/shared/library";
import { pandocCommand } from "../../src/server/adapters/pandoc";
import { startReader } from "./local-server";

const apiKey = "sk-ant-api03-browser-fixture-ABCD";

/** A local stand-in for Anthropic. Tests never contact the real service. */
async function startAnthropic() {
  const questions: string[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    if (request.headers["x-api-key"] !== apiKey) {
      response.writeHead(401, { "content-type": "application/json" }).end("{}");
      return;
    }
    if (request.url?.startsWith("/v1/models")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "claude-opus-5-5" }] }));
      return;
    }
    questions.push(Buffer.concat(chunks).toString());
    const events: object[] = [
      { type: "message_start", message: { usage: { input_tokens: 12_000, output_tokens: 1 } } },
      { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "The cohort was followed for 6.2 years [p.1]." } },
      { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 600 } },
      { type: "message_stop" },
    ];
    response.writeHead(200, { "content-type": "text/event-stream" })
      .end(events.map((event) => `event: ${(event as { type: string }).type}\ndata: ${JSON.stringify(event)}\n\n`).join(""));
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in did not start.");
  return {
    url: `http://127.0.0.1:${address.port}/v1`, questions,
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

test("connect Claude, import a Word file, ask about it, and see the cost", async ({ page }, info) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-claude-e2e-"));
  const anthropic = await startAnthropic();
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    const markdown = join(dir, "source.md");
    const word = join(dir, "Draft manuscript.docx");
    await writeFile(markdown, `---\ntitle: Follow-up in a sample manuscript\n---\n\n# Methods\n\n${"The cohort was followed for 6.2 years. ".repeat(12)}\n`);
    execFileSync(pandocCommand(), [markdown, "-o", word]);
    reader = await startReader(join(dir, "library"), { LLM_PROVIDER: "", READER_ANTHROPIC_URL: anthropic.url });
    const { url } = reader;
    await page.goto(url + "/settings");
    const claude = page.getByRole("region", { name: "Claude" });
    const key = claude.getByLabel("Anthropic API key");
    await expect(key).toHaveAttribute("type", "password");
    await key.fill("sk-ant-api03-wrong");
    await claude.getByRole("button", { name: "Test connection" }).click();
    await expect(claude.getByRole("alert")).toContainText("rejected the API key");
    await key.fill(apiKey);
    await claude.getByRole("button", { name: "Test connection" }).click();
    await expect(claude.getByRole("status")).toContainText("The key works");
    await claude.getByRole("button", { name: "Save", exact: true }).click();
    await expect(claude.getByText("Connected", { exact: true })).toBeVisible();
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("placeholder", "Saved key ending in ABCD");
    expect(await page.content()).not.toContain(apiKey);

    await page.getByRole("button", { name: "Add paper", exact: true }).click();
    await page.getByLabel("PDF or Word file").setInputFiles(word);
    const imported = page.waitForResponse((response) => new URL(response.url()).pathname === "/api/papers/import");
    await page.getByRole("button", { name: "Import Word document", exact: true }).click();
    const paper = paperSchema.parse(await (await imported).json());
    expect(paper).toMatchObject({ title: "Follow-up in a sample manuscript", sourceFormat: "docx", aiPolicy: "local_only" });
    await expect(page.locator('.page[data-page-number="1"] .textLayer').getByText(/cohort was followed/).first()).toBeVisible();

    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    await expect(chat.getByRole("textbox", { name: "Question" })).toBeDisabled();
    expect(anthropic.questions).toHaveLength(0);
    await chat.getByRole("button", { name: "Allow Claude for this paper" }).click();
    // The sidebar learns that an answer is ready a little after the chat shows it. Here, that is after leaving the chat.
    let late = true;
    await page.route("**/api/ai/activity", async (route) => {
      const response = await route.fetch();
      const running = await response.json() as object[];
      await route.fulfill({ response, json: late ? running.map((item) => ({ ...item, state: "pending" })) : running });
    });
    const answering = page.getByRole("link", { name: "Claude is answering. Open the chat." });
    await chat.getByRole("textbox", { name: "Question" }).fill("How long was follow-up?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    // 12,000 input tokens at $4 and 600 output tokens at $20 per million.
    await expect(chat.getByRole("article")).toContainText("$0.060");
    expect(anthropic.questions).toHaveLength(1);
    await page.screenshot({ path: info.outputPath("ask.png") });
    await expect(answering).toBeVisible();

    await page.getByRole("link", { name: "Usage", exact: true }).click();
    late = false;
    await expect(answering).toHaveCount(0);
    // An answer that was already read is not announced again, where the notice could cover a button.
    await expect(page.getByRole("link", { name: /Your answer is ready/ })).toHaveCount(0);
    await expect(page.getByRole("region", { name: "Month total" })).toContainText("$0.060");
    await expect(page.getByRole("region", { name: "By paper" })).toContainText(paper.title);
    const limits = page.getByRole("region", { name: "Monthly limits" });
    await limits.getByLabel("Dollar limit").fill("0.10");
    await limits.getByRole("button", { name: "Save limits" }).click();
    await expect(page.getByRole("meter")).toHaveAttribute("aria-valuenow", "60");

    await page.goBack();
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    await chat.getByRole("textbox", { name: "Question" }).fill("And now?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(chat.getByRole("alert")).toContainText("monthly dollar limit");
    expect(anthropic.questions).toHaveLength(1);

    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await claude.getByRole("button", { name: "Remove key" }).click();
    await expect(claude.getByText("Not connected", { exact: true })).toBeVisible();
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await anthropic.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
