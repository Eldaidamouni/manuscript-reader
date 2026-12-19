import { mkdtemp, rm } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { expect, test } from "@playwright/test";
import type { Page } from "@playwright/test";
import { startReader } from "./local-server";
import { importPaperFixture, moreTool } from "./paper-fixtures";

/** Text that is hard to read against what is behind it. Disabled controls and pictures of the paper are left out. */
const faintText = (page: Page) => page.evaluate(() => {
  const canvas = document.createElement("canvas");
  canvas.width = canvas.height = 1;
  const context = canvas.getContext("2d", { willReadFrequently: true })!;
  const read = (color: string) => {
    context.clearRect(0, 0, 1, 1);
    context.fillStyle = color;
    context.fillRect(0, 0, 1, 1);
    const [red, green, blue, alpha] = context.getImageData(0, 0, 1, 1).data;
    return { rgb: [red, green, blue], alpha: alpha / 255 };
  };
  const over = (top: { rgb: number[]; alpha: number }, below: number[]) => top.rgb.map((value, index) => value * top.alpha + below[index] * (1 - top.alpha));
  const light = (rgb: number[]) => {
    const [red, green, blue] = rgb.map((value) => { const part = value / 255; return part <= 0.03928 ? part / 12.92 : ((part + 0.055) / 1.055) ** 2.4; });
    return 0.2126 * red + 0.7152 * green + 0.0722 * blue;
  };
  const behind = (element: Element): number[] => {
    const layers = [];
    for (let at: Element | null = element; at; at = at.parentElement) {
      const layer = read(getComputedStyle(at).backgroundColor);
      if (layer.alpha) layers.push(layer);
      if (layer.alpha > 0.99) break;
    }
    return layers.reduceRight((below, layer) => over(layer, below), [255, 255, 255]);
  };
  const found = new Set<string>();
  const walker = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
  for (let node = walker.nextNode(); node; node = walker.nextNode()) {
    const element = node.parentElement;
    if (!element || !node.textContent?.trim() || !element.checkVisibility() || !element.getClientRects().length) continue;
    if (element.closest(".PdfHighlighter, script, style, :disabled, [aria-disabled='true'], option")) continue;
    const ground = behind(element);
    const [one, two] = [light(over(read(getComputedStyle(element).color), ground)), light(ground)];
    const ratio = (Math.max(one, two) + 0.05) / (Math.min(one, two) + 0.05);
    if (ratio < 4.5) found.add(`${element.tagName.toLowerCase()}.${element.className}: ${ratio.toFixed(2)} “${node.textContent.trim().slice(0, 30)}”`);
  }
  return [...found];
});
const ground = (page: Page) => page.evaluate(() => getComputedStyle(document.documentElement).backgroundColor);
const white = "rgb(255, 255, 255)";

test("choose a theme, follow the computer, keep pages white, and dim them", async ({ page }) => {
  test.setTimeout(90_000);
  const dir = await mkdtemp(join(tmpdir(), "reader-theme-e2e-"));
  let reader: Awaited<ReturnType<typeof startReader>> | undefined;
  try {
    reader = await startReader(dir, { LLM_PROVIDER: "fake" });
    const { url } = reader;
    const headers = { Origin: url };
    const paper = await importPaperFixture(page.request, url);
    await page.request.post(`${url}/api/papers/${paper.id}/notes`, { headers, data: { bodyMd: "A **bold** idea with `code`.", noteType: "paper" } });
    const asked = await page.request.post(`${url}/api/papers/${paper.id}/ask`, { headers, data: { question: "Request a deliberately fabricated quote from the fake provider.", scope: "paper" } });
    expect(asked.ok()).toBe(true);
    const project = await (await page.request.post(`${url}/api/projects`, { headers, data: { name: "Review", targetJournal: null, cslStyle: "ama" } })).json() as { id: string };
    await page.request.put(`${url}/api/projects/${project.id}/papers`, { headers, data: { paperIds: [paper.id] } });

    // It follows the computer until a theme is chosen, also while it is open.
    await page.emulateMedia({ colorScheme: "light" });
    await page.goto(`${url}/settings?tab=keys`);
    const choices = page.getByRole("radiogroup", { name: "Theme" });
    await expect(choices.getByRole("radio", { name: /^Match/ })).toBeChecked();
    expect(await ground(page)).toBe(white);
    await page.emulateMedia({ colorScheme: "dark" });
    await expect.poll(() => ground(page)).not.toBe(white);
    await choices.getByRole("radio", { name: "Light" }).check();
    await expect.poll(() => ground(page)).toBe(white);
    await page.emulateMedia({ colorScheme: "light" });
    await choices.getByRole("radio", { name: "Dark" }).check();
    const dark = await ground(page);
    expect(dark).not.toBe(white);

    // The choice is applied before Reader's own code runs, so the screen does not flash.
    await page.route("**/main*", (route) => route.abort());
    await page.route("**/assets/*.js", (route) => route.abort());
    await page.reload();
    await expect(page.locator("html")).toHaveAttribute("data-theme", "dark");
    await page.unrouteAll();

    const screens = ["/", "/settings", "/settings?tab=literature", "/settings?tab=data", "/settings?tab=keys", "/notes", "/literature", "/projects", `/projects/${project.id}`,
      `/projects/${project.id}?tab=write`, `/projects/${project.id}?tab=ask`, `/projects/${project.id}?tab=evidence`];
    for (const screen of screens) {
      await page.goto(url + screen);
      await expect(page.locator("main")).toBeVisible();
      await page.waitForLoadState("networkidle");
      expect(await ground(page), screen).toBe(dark);
      expect(await faintText(page), screen).toEqual([]);
    }

    await page.goto(`${url}/paper/${paper.id}`);
    const sheet = page.locator('.page[data-page-number="1"]');
    await expect(sheet.locator(".textLayer")).toContainText("orthostatic");
    for (const tab of ["Notes", "Ask AI", "Summary"]) {
      await page.getByRole("tab", { name: tab, exact: true }).click();
      await page.waitForLoadState("networkidle");
      if (tab === "Ask AI") await expect(page.getByText(/Quote not found/).first()).toBeVisible();
      expect(await faintText(page), tab).toEqual([]);
    }
    for (const list of ["Contents", "Figures and tables", "Highlights and bookmarks"]) {
      await page.getByRole("button", { name: list, exact: true }).click();
      expect(await faintText(page), list).toEqual([]);
    }
    await page.getByRole("button", { name: "Find in PDF" }).click();
    await page.getByRole("searchbox", { name: "Find in PDF" }).fill("mortality");
    await expect(page.locator(".reader-rail-item mark").first()).toBeVisible();
    expect(await faintText(page), "Find").toEqual([]);
    await page.getByRole("searchbox", { name: "Find in PDF" }).fill("");

    // The page keeps its printed colors until it is dimmed, and the shade does not block the text.
    const corner = async () => {
      const box = await sheet.boundingBox();
      if (!box) throw new Error("Page 1 is not visible.");
      const picture = (await page.screenshot({ clip: { x: box.x + 8, y: Math.max(box.y, 110) + 8, width: 4, height: 4 } })).toString("base64");
      return page.evaluate(async (data) => {
        const image = new Image();
        image.src = `data:image/png;base64,${data}`;
        await image.decode();
        const canvas = document.createElement("canvas");
        const context = canvas.getContext("2d")!;
        context.drawImage(image, 0, 0);
        return context.getImageData(1, 1, 1, 1).data[0];
      }, picture);
    };
    await expect.poll(corner).toBe(255);
    await (await moreTool(page, "Dim pages")).click();
    await expect(await moreTool(page, "Dim pages")).toHaveAttribute("aria-pressed", "true");
    expect(await faintText(page), "More tools").toEqual([]);
    await page.keyboard.press("Escape");
    await expect.poll(corner).toBeLessThan(215);
    expect(await corner()).toBeGreaterThan(130);
    await page.reload();
    await expect(await moreTool(page, "Dim pages")).toHaveAttribute("aria-pressed", "true");
    await page.keyboard.press("Escape");
    const line = sheet.locator(".textLayer").getByText("on long-term prognosis of elderly", { exact: true });
    await line.dblclick();
    await expect.poll(() => page.evaluate(() => window.getSelection()?.toString().trim().length ?? 0)).toBeGreaterThan(0);
  } finally {
    await page.goto("about:blank").catch(() => {});
    await reader?.stop();
    await rm(dir, { recursive: true, force: true });
  }
});
