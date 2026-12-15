import { existsSync } from "node:fs";
import { homedir, tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron, expect } from "@playwright/test";

// READER_APP_ARCH chooses the Intel build, which runs through Rosetta.
const architecture = process.env.READER_APP_ARCH ?? "arm64";
export const executable = process.env.READER_APP_PATH ?? join(homedir(), "Library/Caches/manuscript-reader-build/release",
  architecture === "x64" ? "mac" : "mac-arm64", "Manuscript Reader.app/Contents/MacOS/Manuscript Reader");

/** Start the packaged app on a library of its own. Nothing on the path gives it Pandoc or Chrome. */
export async function launchApp(root: string, { port = "4329", library = "library", env = {} }: {
  port?: string; library?: string; env?: Record<string, string>;
} = {}) {
  expect(existsSync(executable), `Build the app first: ${executable}`).toBe(true);
  const app = await electron.launch({
    executablePath: executable,
    env: {
      HOME: process.env.HOME ?? homedir(),
      TMPDIR: process.env.TMPDIR ?? tmpdir(),
      PATH: "/usr/bin:/bin",
      READER_DATA_DIR: join(root, library),
      READER_APP_PORT: port,
      READER_APP_PROFILE: join(root, `profile-${library}`),
      READER_APP_DOWNLOADS: join(root, "downloads"),
      READER_APP_NO_UPDATES: "1",
      READER_APP_NO_MOVE: "1",
      // Word import must not fall back to an installed Chrome.
      READER_CHROME_PATH: join(root, "no-chrome-here"),
      ...env,
    },
  });
  const page = await app.firstWindow();
  return { app, page, origin: `http://127.0.0.1:${port}` };
}
