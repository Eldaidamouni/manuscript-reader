import { existsSync, mkdtempSync, rmSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { defineConfig, devices, webkit } from "@playwright/test";

// READER_TEST_PORT lets two copies of the code run their browser tests at the same time.
const port = process.env.READER_TEST_PORT || "4317";
const url = `http://127.0.0.1:${port}`;
let dataDir = process.env.READER_PLAYWRIGHT_DATA_DIR;
if (!dataDir) {
  const temporaryDir = mkdtempSync(join(tmpdir(), "reader-playwright-"));
  process.env.READER_PLAYWRIGHT_DATA_DIR = temporaryDir;
  process.once("exit", () => rmSync(temporaryDir, { recursive: true, force: true }));
  dataDir = temporaryDir;
}

const viewport = { width: 1440, height: 1000 };
const chrome = { name: "chrome", use: { ...devices["Desktop Chrome"], viewport } };
// Set READER_WEBKIT_PATH to use a WebKit build that is already installed.
const webkitPath = process.env.READER_WEBKIT_PATH || webkit.executablePath();
const webkitAvailable = existsSync(webkitPath);
const safari = { name: "safari", use: { ...devices["Desktop Safari"], viewport, launchOptions: { executablePath: webkitPath } } };
if (!webkitAvailable) console.warn("Safari tests will not run. Install the engine with: npx playwright install webkit");

export default defineConfig({
  testDir: "./tests/e2e",
  use: {
    baseURL: url,
    serviceWorkers: "block",
    screenshot: "only-on-failure",
  },
  projects: webkitAvailable ? [chrome, safari] : [chrome],
  webServer: {
    command: "npm run dev",
    env: { READER_PORT: port, READER_DATA_DIR: dataDir, REFERENCES_PROVIDER: "fake" },
    url: `${url}/api/health`,
    reuseExistingServer: false,
  },
});
