// Build the Mac app into release/.
// The result is in ~/Library/Caches/manuscript-reader-build/release, or READER_BUILD_DIR.
//   node scripts/build-app.mjs            unsigned Apple silicon and Intel apps, for testing
//   READER_SIGN=1 node scripts/build-app.mjs   signed with the Developer ID certificate and notarized
//   READER_NOTARIZE=0 skips notarization of a signed build, and READER_APP_VERSION sets its version, for update tests.
// Signing reads the notarization profile saved with `xcrun notarytool store-credentials` (READER_NOTARY_PROFILE).
// The project's own node_modules are never rebuilt for Electron: the app is put together in build/stage.
import { execFileSync } from "node:child_process";
import { createHash } from "node:crypto";
import { chmodSync, cpSync, existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from "node:fs";
import { homedir } from "node:os";
import { join } from "node:path";
import { build } from "esbuild";

const root = new URL("..", import.meta.url).pathname;
// Outside the project: macOS syncs Documents to iCloud, and the attributes iCloud adds to files make code signing fail.
const output = process.env.READER_BUILD_DIR ?? join(homedir(), "Library/Caches/manuscript-reader-build");
const stage = join(output, "stage");
const release = join(output, "release");
const project = JSON.parse(readFileSync(join(root, "package.json"), "utf8"));
const sign = process.env.READER_SIGN === "1";
const architectures = (process.env.READER_APP_ARCH ?? "arm64,x64").split(",");

// Packages the server loads from disk instead of from the bundle: a native module, and PDF.js with its fonts.
const unbundled = ["better-sqlite3", "pdfjs-dist"];

// Official Pandoc builds. The digests are the ones GitHub lists for the release files.
const pandoc = {
  version: "3.14",
  arm64: { file: "pandoc-3.14-arm64-macOS.zip", sha256: "58d6593884fec9d4424b641b92503c316d9c36decb2891ff8d73ae74dd3b6304" },
  x64: { file: "pandoc-3.14-x86_64-macOS.zip", sha256: "891708579061e7b1c1a6ce0df30ebb3cb2b6d0ca045ed3c8554ab830c1e0c270" },
};

function step(text) {
  console.log(`\n== ${text}`);
}

function exec(command, args, options = {}) {
  execFileSync(command, args, { stdio: "inherit", cwd: root, ...options });
}

async function bundleMain(directory) {
  await build({
    entryPoints: [join(root, "electron/main.ts")],
    outfile: join(directory, "build/electron/main.mjs"),
    bundle: true,
    platform: "node",
    format: "esm",
    target: "node24",
    sourcemap: false,
    legalComments: "linked",
    // Vite is only used while developing the screens.
    external: ["electron", "vite", ...unbundled],
    // Bundled packages written as CommonJS still call require().
    banner: { js: "import { createRequire as readerRequire } from 'node:module'; const require = readerRequire(import.meta.url);" },
    logLevel: "warning",
  });
  await build({
    entryPoints: [join(root, "electron/preload.ts")],
    outfile: join(directory, "build/electron/preload.cjs"),
    bundle: true,
    platform: "node",
    format: "cjs",
    target: "node24",
    external: ["electron"],
    logLevel: "warning",
  });
  // Pandoc reads the citation styles, so they are packed beside the app's archive, not inside it.
  cpSync(join(root, "src/server/adapters/pandoc/styles"), join(directory, "styles"), { recursive: true });
}

function screens(directory) {
  // A separate folder, so the running Reader's own dist/ is not touched.
  exec("npx", ["vite", "build", "--outDir", join(directory, "dist"), "--emptyOutDir"]);
}

async function pandocFor(architecture) {
  const { file, sha256 } = pandoc[architecture];
  const cache = join(output, "pandoc-download", architecture);
  const zip = join(cache, file);
  if (!existsSync(zip)) {
    mkdirSync(cache, { recursive: true });
    const url = `https://github.com/jgm/pandoc/releases/download/${pandoc.version}/${file}`;
    console.log(`Downloading ${url}`);
    const response = await fetch(url);
    if (!response.ok) throw new Error(`Pandoc download failed: HTTP ${response.status}`);
    writeFileSync(zip, Buffer.from(await response.arrayBuffer()));
  }
  const digest = createHash("sha256").update(readFileSync(zip)).digest("hex");
  if (digest !== sha256) {
    rmSync(zip);
    throw new Error(`The Pandoc download for ${architecture} does not match its published digest.`);
  }
  const unpacked = join(cache, "unpacked");
  rmSync(unpacked, { recursive: true, force: true });
  exec("ditto", ["-x", "-k", zip, unpacked]);
  const binary = join(unpacked, `pandoc-${pandoc.version}-${architecture === "x64" ? "x86_64" : "arm64"}`, "bin", "pandoc");
  if (!existsSync(binary)) throw new Error(`No pandoc executable in ${file}.`);
  const target = join(stage, "pandoc", architecture);
  mkdirSync(target, { recursive: true });
  cpSync(binary, join(target, "pandoc"));
  chmodSync(join(target, "pandoc"), 0o755);
  writeFileSync(join(target, "COPYRIGHT.txt"), [
    `Pandoc ${pandoc.version} by John MacFarlane and contributors, from https://github.com/jgm/pandoc/releases/tag/${pandoc.version}`,
    "Pandoc is free software released under the GNU General Public License, version 2 or later.",
    `Its source code is at https://github.com/jgm/pandoc/tree/${pandoc.version}.`,
    "",
  ].join("\n"));
}

function stagePackage() {
  const pick = (names) => Object.fromEntries(names.map((name) => [name, project.dependencies[name]]));
  writeFileSync(join(stage, "package.json"), JSON.stringify({
    name: "manuscript-reader",
    productName: "Manuscript Reader",
    version: process.env.READER_APP_VERSION ?? project.version,
    description: "A local app for reading, annotating, and citing research papers",
    author: "Eldaidamouni",
    license: "MIT",
    type: "module",
    main: "build/electron/main.mjs",
    dependencies: pick(unbundled),
  }, null, 2) + "\n");
  // The project's lockfile keeps the packages' own dependencies at the tested versions.
  cpSync(join(root, "package-lock.json"), join(stage, "package-lock.json"));
  exec("npm", ["install", "--omit=dev", "--omit=optional", "--ignore-scripts", "--no-audit", "--no-fund"], { cwd: stage });
}

async function main() {
  step("Preparing build/stage");
  rmSync(stage, { recursive: true, force: true });
  mkdirSync(stage, { recursive: true });
  screens(stage);
  await bundleMain(stage);
  cpSync(join(root, "drizzle"), join(stage, "drizzle"), { recursive: true });
  cpSync(join(root, "config"), join(stage, "config"), { recursive: true });
  cpSync(join(root, "LICENSE"), join(stage, "LICENSE.txt"));
  stagePackage();
  for (const architecture of architectures) {
    step(`Pandoc for ${architecture}`);
    await pandocFor(architecture);
  }

  step(`Packaging for ${architectures.join(" and ")}${!sign ? ", unsigned" : process.env.READER_NOTARIZE === "0" ? ", signed" : ", signed and notarized"}`);
  const environment = { ...process.env };
  // Apple's timestamp server refuses some of the hundreds of signatures when busy; each one is retried (see the script).
  if (sign) environment.PATH = `${join(root, "scripts/codesign-retry")}:${environment.PATH}`;
  if (sign && environment.READER_NOTARIZE !== "0") {
    if (!environment.READER_NOTARY_PROFILE) throw new Error("Set READER_NOTARY_PROFILE to the notarization profile's name.");
    environment.APPLE_KEYCHAIN_PROFILE = environment.READER_NOTARY_PROFILE;
  }
  exec("npx", [
    "electron-builder", "--mac", ...architectures.map((architecture) => `--${architecture}`),
    "--projectDir", stage, "--config", join(root, "electron/builder.config.cjs"), "--publish", "never",
    `--config.directories.output=${release}`,
  ], { env: environment });
  console.log(`\nThe app is in ${release}`);
}

await main();
