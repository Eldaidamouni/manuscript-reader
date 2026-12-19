import { spawn, type ChildProcess } from "node:child_process";
import { randomBytes } from "node:crypto";
import { once } from "node:events";
import { mkdtemp, readFile, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test, type Page } from "@playwright/test";

const newPassword = () => randomBytes(18).toString("base64url");

async function run(directory: string, args: string[], wanted: RegExp, port = "0") {
  const child = spawn(process.execPath, ["--import", "tsx", "src/gateway/index.ts", ...args], {
    env: { ...process.env, READER_PEOPLE_DIR: directory, READER_GATEWAY_PORT: port, READER_TEST_PROVIDERS: "fake" }, stdio: ["ignore", "pipe", "pipe"],
  });
  let output = "";
  const found = await new Promise<string>((resolve, reject) => {
    const read = (text: string) => { output += text; const match = wanted.exec(output)?.[1]; if (match) resolve(match); };
    child.stdout.setEncoding("utf8").on("data", read);
    child.stderr.setEncoding("utf8").on("data", read);
    child.once("exit", () => reject(new Error(output)));
  });
  return { child, found };
}
async function stop(child: ChildProcess, signal: NodeJS.Signals = "SIGTERM") {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const ended = once(child, "exit");
  child.kill(signal);
  await ended;
}

test("two people share a browser: join, read, sign out, and never see each other’s work", async ({ page }) => {
  test.setTimeout(90_000);
  const directory = await mkdtemp(join(tmpdir(), "reader-people-"));
  let gateway: ChildProcess | undefined;
  try {
    const started = await run(directory, [], /available at (http:\/\/127\.0\.0\.1:\d+)/);
    gateway = started.child;
    const url = started.found;
    const path = (await run(directory, ["invite-owner", "ann@example.test"], /(\/join\/[\w-]{43})/)).found;
    const passwords = { ann: newPassword(), bo: newPassword() };
    const enter = async (person: Page, name: string, password: string) => {
      await person.getByLabel("Your name").fill(name);
      await person.getByLabel("Password").fill(password);
      await person.getByRole("button", { name: "Create my Reader" }).click();
      await expect(person.getByRole("heading", { name: "Your library is empty" })).toBeVisible({ timeout: 30_000 });
    };
    const account = (name: string) => page.getByLabel(`Account: ${name}`);

    await page.goto(url);
    await expect(page).toHaveURL(`${url}/sign-in`);
    await page.goto(url + path);
    await enter(page, "Ann", passwords.ann);

    // A PDF passes through in both directions, and an unsaved draft stays in this browser.
    const imported = await page.request.post(`${url}/api/papers/import`, { headers: { Origin: url }, multipart: { file: {
      name: "cardiology.pdf", mimeType: "application/pdf", buffer: await readFile(new URL("../fixtures/cardiology.pdf", import.meta.url)),
    } } });
    expect(imported.status()).toBe(201);
    const paper = await imported.json() as { id: string; title: string };
    await page.goto(`${url}/paper/${paper.id}`);
    await expect(page.locator(".page[data-page-number='1'] .textLayer span[role='presentation']").first()).toBeVisible({ timeout: 20_000 });
    await page.getByRole("button", { name: "Note about the whole paper" }).click();
    const body = page.getByRole("textbox", { name: "Note text" });
    await expect(body).toHaveAttribute("contenteditable", "true");
    // While a note cannot be saved, its text waits in the browser.
    await page.route("**/api/papers/*/notes", (route) => route.request().method() === "POST" ? route.abort() : route.fallback());
    await body.fill("Ann’s private draft");
    await expect.poll(() => page.evaluate(() => JSON.stringify(localStorage))).toContain("private draft");

    await page.goto(`${url}/settings?tab=data`);
    await expect(page.getByRole("heading", { name: "Storage" })).toBeVisible();
    await expect(page.getByText("Data folder")).toHaveCount(0);
    // A model on the server's own computer is the host's, so a shared Reader offers none.
    await page.goto(`${url}/settings?tab=ai`);
    await expect(page.getByRole("region", { name: "Claude" })).toBeVisible();
    await expect(page.getByRole("region", { name: "Local AI model" })).toHaveCount(0);
    await page.goto(`${url}/settings?tab=literature`);
    const pubmed = page.getByRole("region", { name: "Your email" });
    await pubmed.getByLabel("Email for PubMed and free PDFs").fill("ann@example.test");
    await pubmed.getByRole("button", { name: "Save email" }).click();
    await expect(page.getByText("Saved. You can search PubMed.")).toBeVisible();

    await account("Ann").click();
    await page.getByRole("link", { name: "People" }).click();
    await page.getByLabel("Email").fill("bo@example.test");
    await page.getByRole("button", { name: "Create invitation" }).click();
    const invitation = await page.getByLabel("Link to send").inputValue();

    // Bo joins in the same browser without Ann signing out first.
    await page.goto(invitation);
    await enter(page, "Bo", passwords.bo);
    const kept = await page.evaluate(() => JSON.stringify([{ ...localStorage }, { ...sessionStorage }]));
    expect(kept).not.toContain("private draft");
    expect(kept).not.toContain(paper.id);
    expect((await page.request.get(`${url}/api/papers/${paper.id}`)).status()).toBe(404);
    await page.getByRole("link", { name: "Settings", exact: true }).click();
    await account("Bo").click();
    await expect(page.getByRole("link", { name: "People" })).toHaveCount(0);
    await page.getByRole("button", { name: "Sign out" }).click();
    await expect(page).toHaveURL(`${url}/sign-in`);
    expect(await page.evaluate(() => localStorage.length + sessionStorage.length)).toBe(0);
    // Back leads to a Library screen that was open before, which must not return from memory.
    await page.goBack();
    await expect(page).toHaveURL(`${url}/sign-in`);
    await expect(page.getByRole("button", { name: "Sign in" })).toBeVisible();

    await page.getByLabel("Email").fill("ann@example.test");
    await page.getByLabel("Password").fill("not the password");
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("alert")).toHaveText("The email or password is not right.");
    await page.getByLabel("Password").fill(passwords.ann);
    await page.getByRole("button", { name: "Sign in" }).click();
    await expect(page.getByRole("link", { name: paper.title })).toBeVisible({ timeout: 20_000 });

    // A session that ended elsewhere leads to sign-in and not to an error.
    await page.context().clearCookies();
    await page.getByRole("link", { name: "Notes", exact: true }).click();
    await expect(page).toHaveURL(`${url}/sign-in`);
  } finally {
    if (gateway) await stop(gateway);
    await rm(directory, { recursive: true, force: true });
  }
});
