// Checks that a signed app updates itself: the installed version downloads a newer build from a local server, restarts,
// and runs the newer version. Both builds must carry the same Developer ID signature.
//   node scripts/test-update.mjs <older Manuscript Reader.app> <folder with the newer zip and latest-mac.yml>
import { execFileSync } from "node:child_process";
import { createReadStream, existsSync, mkdtempSync, rmSync, statSync } from "node:fs";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { _electron as electron } from "@playwright/test";

const [olderApp, feed] = process.argv.slice(2);
if (!olderApp || !feed) throw new Error("Usage: node scripts/test-update.mjs <older app> <feed folder>");
const root = mkdtempSync(join(tmpdir(), "reader-update-"));
const app = join(root, "Manuscript Reader.app");
const version = () => execFileSync("defaults", ["read", join(app, "Contents/Info"), "CFBundleShortVersionString"], { encoding: "utf8" }).trim();
const running = () => {
  try {
    return execFileSync("pgrep", ["-f", `${app}/Contents/MacOS/Manuscript Reader`], { encoding: "utf8" }).trim().split("\n").filter(Boolean);
  } catch {
    return [];
  }
};

const server = createServer((request, response) => {
  const file = join(feed, decodeURIComponent(new URL(request.url, "http://x").pathname));
  if (!file.startsWith(feed) || !existsSync(file) || !statSync(file).isFile()) return response.writeHead(404).end();
  response.writeHead(200, { "content-length": statSync(file).size });
  createReadStream(file).pipe(response);
});
await new Promise((resolve) => server.listen(0, "127.0.0.1", resolve));
const url = `http://127.0.0.1:${server.address().port}/`;

try {
  execFileSync("ditto", [olderApp, app]);
  const before = version();
  console.log(`installed ${before}, offering the build in ${feed}`);
  const electronApp = await electron.launch({
    executablePath: join(app, "Contents/MacOS/Manuscript Reader"),
    env: {
      HOME: process.env.HOME, TMPDIR: process.env.TMPDIR ?? tmpdir(), PATH: "/usr/bin:/bin",
      READER_DATA_DIR: join(root, "library"), READER_APP_PORT: "4349", READER_APP_PROFILE: join(root, "profile"), READER_APP_NO_MOVE: "1", READER_UPDATE_URL: url,
    },
  });
  // Answer "Restart Now" when the app asks.
  await electronApp.evaluate(({ dialog }) => {
    dialog.showMessageBox = async () => ({ response: 0, checkboxChecked: false });
  });
  const started = Date.now();
  while (Date.now() - started < 180_000) {
    if (version() !== before && running().length) break;
    await new Promise((resolve) => setTimeout(resolve, 1000));
  }
  const after = version();
  console.log(`after: ${after}, running: ${running().length > 0}, ${Math.round((Date.now() - started) / 1000)} s`);
  execFileSync("codesign", ["--verify", "--deep", "--strict", app]);
  console.log("signature of the updated app: valid");
  if (after === before || !running().length) process.exitCode = 1;
} finally {
  for (const pid of running()) process.kill(Number(pid), "SIGTERM");
  await new Promise((resolve) => setTimeout(resolve, 2000));
  server.close();
  rmSync(root, { recursive: true, force: true });
}
