// electron-builder settings for the Mac app. scripts/build-app.mjs runs it on the folder build/stage.
const sign = process.env.READER_SIGN === "1";
const notarize = sign && process.env.READER_NOTARIZE !== "0";

module.exports = {
  appId: "io.github.eldaidamouni.manuscript-reader",
  productName: "Manuscript Reader",
  copyright: "Copyright © 2026 Eldaidamouni",
  electronVersion: "45.7.0",
  files: ["build/electron/**", "dist/**", "drizzle/**", "config/**", "LICENSE.txt", "package.json", "!node_modules/better-sqlite3/{src,deps}/**", "!node_modules/better-sqlite3/prebuilds/{linux,linuxmusl,win32}-*",
    // Only the build tools need these. The server reads PDFs with PDF.js's legacy build, its fonts, and its maps.
    "!node_modules/node-addon-api/**", "!node_modules/pdfjs-dist/{build,web,types,image_decoders}/**", "!node_modules/pdfjs-dist/**/*.map"],
  // better-sqlite3 ships ready-built binaries that work in Electron, so nothing is compiled.
  npmRebuild: false,
  extraResources: [{ from: "pandoc/${arch}", to: "pandoc" }, { from: "styles", to: "styles" }],
  asar: true,
  // Unsigned test builds get an ad-hoc signature, which Apple silicon requires to run them at all.
  mac: {
    // A zip, which Safari opens by itself. The updater needs it too. Disk images fail on this Mac (M37).
    target: ["zip"],
    category: "public.app-category.productivity",
    // Reader's own icon (M42). An absolute path, because the build runs from build/stage. electron/icon/make-icon.sh makes it.
    icon: `${__dirname}/icon/icon.icns`,
    identity: sign ? undefined : "-",
    hardenedRuntime: true,
    notarize,
    minimumSystemVersion: "13.0",
    // Get PDFs (M63) reads new PDFs in Downloads while its dialog is open. macOS shows this when it asks once.
    extendInfo: { NSDownloadsFolderUsageDescription: "Reader adds the PDFs you download while Get PDFs is open." },
    // The same name in every release, so the download link on the GitHub page never changes.
    artifactName: "Manuscript-Reader-mac-${arch}.${ext}",
  },
  electronFuses: {
    runAsNode: false,
    enableCookieEncryption: true,
    enableNodeOptionsEnvironmentVariable: false,
    // The packaged-app test drives the app through the inspector, as Playwright requires.
    enableNodeCliInspectArguments: true,
    enableEmbeddedAsarIntegrityValidation: true,
    onlyLoadAppFromAsar: true,
    grantFileProtocolExtraPrivileges: false,
    resetAdHocDarwinSignature: true,
  },
  publish: { provider: "github", owner: "Eldaidamouni", repo: "manuscript-reader" },
};
