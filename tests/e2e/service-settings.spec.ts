import { createServer } from "node:http";
import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import { apiKey, startAnthropic } from "./anthropic-stand-in";
import { startReader } from "./local-server";

const ncbiKey = "0123456789abcdef0123456789abcdef0a1b";
const fixture = new URL("../fixtures/cardiology.pdf", import.meta.url).pathname;

/** Local stand-ins for NCBI, Crossref, and a model server such as Ollama. Tests never contact the real services. */
async function startServices() {
  const received: { url: string; body: string }[] = [];
  const server = createServer(async (request, response) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk);
    const url = request.url ?? "";
    received.push({ url, body: Buffer.concat(chunks).toString() });
    if (url.startsWith("/eutils/")) {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ esearchresult: { count: "42", idlist: [] } }));
    } else if (url === "/v1/models") {
      response.writeHead(200, { "content-type": "application/json" }).end(JSON.stringify({ data: [{ id: "llama3.2" }, { id: "qwen3:8b" }] }));
    } else if (url === "/v1/chat/completions") {
      const chunks = [
        { choices: [{ delta: { content: "The cohort was followed for 6.2 years [p.1]." } }] },
        { choices: [{ delta: {}, finish_reason: "stop" }] },
        { choices: [], usage: { prompt_tokens: 900, completion_tokens: 20 } },
      ];
      response.writeHead(200, { "content-type": "text/event-stream" })
        .end(chunks.map((chunk) => `data: ${JSON.stringify(chunk)}\n\n`).join("") + "data: [DONE]\n\n");
    } else {
      response.writeHead(404).end();
    }
  });
  await new Promise<void>((resolve) => server.listen(0, "127.0.0.1", resolve));
  const address = server.address();
  if (!address || typeof address === "string") throw new Error("The stand-in did not start.");
  return {
    origin: `http://127.0.0.1:${address.port}`, received,
    stop: () => new Promise((resolve) => { server.closeAllConnections(); server.close(resolve); }),
  };
}

test("save an NCBI key, a Crossref email, and a local model in Settings", async ({ page }, info) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-services-e2e-"));
  const services = await startServices();
  const anthropic = await startAnthropic();
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(join(dir, "library"), {
      LLM_PROVIDER: "", LITERATURE_PROVIDER: "", NCBI_EMAIL: "reader@example.test", NCBI_API_KEY: "", CROSSREF_EMAIL: "",
      NCBI_BASE_URL: `${services.origin}/eutils/`, REFERENCES_PROVIDER: "fake", READER_ANTHROPIC_URL: anthropic.url,
    });
    const { url } = reader;
    await page.goto(url + "/settings?tab=literature");

    const pubmed = page.getByRole("region", { name: "NCBI key" });
    const key = pubmed.getByLabel("NCBI API key (optional)");
    await expect(key).toHaveAttribute("type", "password");
    await key.fill("not a key");
    await pubmed.getByRole("button", { name: "Save key" }).click();
    await expect(pubmed.getByRole("alert")).toContainText("doesn’t look like an NCBI API key");
    await key.fill(ncbiKey);
    await pubmed.getByRole("button", { name: "Save key" }).click();
    await expect(pubmed.getByRole("status")).toContainText("Key saved");
    await expect(key).toHaveValue("");
    await expect(key).toHaveAttribute("placeholder", "A key is saved");
    expect(await page.content()).not.toContain(ncbiKey);
    await page.reload();
    await expect(key).toHaveAttribute("placeholder", "A key is saved");
    expect(await page.content()).not.toContain(ncbiKey);
    // The saved key goes to PubMed with the next search.
    await page.request.post(url + "/api/literature/count", { data: { query: "heart failure" }, headers: { origin: url } });
    expect(new URLSearchParams(services.received.at(-1)?.body).get("api_key")).toBe(ncbiKey);
    await pubmed.getByRole("button", { name: "Remove key" }).click();
    await expect(pubmed.getByRole("status")).toContainText("Key removed");
    await expect(key).toHaveAttribute("placeholder", "");

    // One email (M86): Crossref gets it only when ticked, and loses it when unticked.
    const yours = page.getByRole("region", { name: "Your email" });
    const crossrefEmail = async () => (await (await page.request.get(url + "/api/contact/services")).json()).crossref.email;
    const crossref = yours.getByRole("checkbox", { name: /Give it to Crossref too/ });
    await expect(yours.getByLabel("Email for PubMed and free PDFs")).toHaveValue("reader@example.test");
    await expect(crossref).not.toBeChecked();
    await crossref.check();
    await yours.getByRole("button", { name: "Save email" }).click();
    await expect(yours.getByRole("status")).toContainText("Saved");
    expect(await crossrefEmail()).toBe("reader@example.test");
    await page.reload();
    await expect(crossref).toBeChecked();
    await crossref.uncheck();
    await yours.getByRole("button", { name: "Save email" }).click();
    await expect(yours.getByRole("status")).toContainText("Saved");
    expect(await crossrefEmail()).toBeNull();

    await page.goto(url + "/settings?tab=ai");

    const local = page.getByRole("region", { name: "Local AI model" });
    const claude = page.getByRole("region", { name: "Claude" });
    await claude.getByLabel("Anthropic API key").fill(apiKey);
    await claude.getByRole("button", { name: "Save", exact: true }).click();
    await expect(claude.getByText("Connected", { exact: true })).toBeVisible();
    const address = local.getByLabel("Address");
    await expect(address).toHaveValue("http://127.0.0.1:11434/v1");
    await address.fill("https://api.example.com/v1");
    await local.getByRole("button", { name: "Find models" }).click();
    await expect(local.getByRole("alert")).toContainText("address on this computer");
    await address.fill(`${services.origin}/v1`);
    await local.getByRole("button", { name: "Find models" }).click();
    await expect(local.getByRole("status")).toContainText("Found 2 models");
    await local.getByLabel("Model").selectOption("qwen3:8b");
    await local.getByRole("button", { name: "Use this model" }).click();
    await expect(local.getByText("In use", { exact: true })).toBeVisible();
    await expect(claude.getByText("Not in use", { exact: true })).toBeVisible();
    // The Claude card keeps its own model while the local one is in use.
    await page.reload();
    await expect(claude.getByLabel("Model")).toHaveValue("claude-opus-5-5");
    await page.screenshot({ path: info.outputPath("settings.png"), fullPage: true });

    // A paper kept to local AI can be asked at once, and nothing is charged.
    await page.getByRole("button", { name: "Add paper", exact: true }).click();
    await page.getByLabel("PDF or Word file").setInputFiles(fixture);
    await page.getByRole("button", { name: "Import PDF", exact: true }).click();
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    const chat = page.getByRole("region", { name: "Ask AI", exact: true });
    await chat.getByRole("textbox", { name: "Question" }).fill("How long was follow-up?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect(chat.getByRole("article")).toContainText("followed for 6.2 years");
    const asked = JSON.parse(services.received.find(({ url: path }) => path === "/v1/chat/completions")?.body ?? "{}");
    expect(asked.model).toBe("qwen3:8b");

    const paperPage = page.url();
    await page.goto(url + "/settings?tab=ai");
    await local.getByRole("button", { name: "Stop using it" }).click();
    await expect(local.getByRole("status")).toContainText("Reader no longer uses the local model");
    await expect(claude.getByText("Connected", { exact: true })).toBeVisible();

    // Claude answers again, with its own model.
    await page.goto(paperPage);
    await page.getByRole("tab", { name: "Ask AI", exact: true }).click();
    await chat.getByRole("button", { name: "Allow Claude for this paper" }).click();
    await chat.getByRole("textbox", { name: "Question" }).fill("And the cohort size?");
    await chat.getByRole("button", { name: "Ask", exact: true }).click();
    await expect.poll(() => anthropic.questions.length).toBe(1);
    expect(JSON.parse(anthropic.questions[0]).model).toBe("claude-opus-5-5");
  } finally {
    await anthropic.stop();
    await reader?.stop();
    await services.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
