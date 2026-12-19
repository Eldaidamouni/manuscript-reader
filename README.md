# Manuscript Reader

Read, highlight, and annotate research papers, ask Claude about them, search PubMed, and turn your notes into a cited manuscript draft. Your papers and notes stay on your Mac.

![Home: the paper you were reading, recent notes, and projects](screenshots/home.png)

## Download for Mac

**[Download Manuscript Reader](https://github.com/Eldaidamouni/manuscript-reader/releases/latest/download/Manuscript-Reader-mac-arm64.zip)** for Macs with Apple silicon (M1 or newer) and macOS 13 or later. The download is about 165 MB.

1. Open the download. Safari unzips it into **Manuscript Reader**.
2. Double-click **Manuscript Reader**. macOS asks once whether to open an app from the internet. Choose **Open**. The app is signed and checked by Apple.
3. Choose **Move to Applications** when Reader offers it, so that it can update itself.
4. Choose **Add paper**, or drop a PDF or Word file on the window.

**Optional settings**

- **Ask Claude about your papers:** paste your own Anthropic API key in **Settings**. Anthropic bills you for what you use, and **Settings › AI and usage** shows the cost. Reader sends a paper's text only when you ask about that paper, and only if you allowed it for that paper.
- **Search PubMed and find free PDFs:** enter your email in **Settings › Literature**. PubMed and Unpaywall ask for one; tick the box to give it to Crossref too.
- **Import from Zotero:** in Zotero's settings, under Advanced, allow other applications on this computer to communicate with Zotero.
- **Keep a weekly copy elsewhere:** in **Settings › Library and data**, under Storage, choose an archive folder, such as one in iCloud Drive.

**Your data.** Reader keeps your papers, notes, and settings in the ReaderData folder in your home folder. Nothing is sent to the author of Reader. When the app opens, it checks this page for a new version; turn that off in the app's menu. Reader is meant for published literature. Do not import files that contain patient data, and check AI answers against the paper.

![Reading a paper with a highlight and its note](screenshots/reading.png)

## What Reader does

Choose **Add paper**, or drop a PDF or Word (.docx) file anywhere in the window. Select text to highlight it, attach a Markdown note, ask AI, or search PubMed. You can add several files together. Reader looks up missing authors, journal, and year by sending only the DOI to Crossref. Press Command-K to search papers and screens. Reader stores PDFs and its SQLite database in `~/ReaderData`.

Point at a citation or a table number to preview it, click to go there, and use **Back** to return. The toolbar also lists the paper's figures and tables and opens a second view of the same paper. Mark text as a highlight, underline, or strikethrough. Turn on highlighter mode in the toolbar to mark each selection at once. **Copy with citation** copies a passage with its study and page. Bookmark pages, zoom, or read in full screen from the same toolbar. Click a highlight to change its color or style, add a note, ask AI, or remove it. **Undo** and **Redo** above the paper, or Command-Z and Shift-Command-Z, step through highlight changes made since the tab was opened.

A project has four tabs: **Papers**, **Evidence table**, **Write**, and **Ask AI**. Write is the manuscript as one page, with the headings Introduction, Methods, Results and Discussion. It saves itself as you type, and **History** keeps earlier copies of the page to restore. The notes from the project’s papers are beside it: tick notes or papers and choose **Draft a paragraph**, or select text and choose **Revise with Claude** (⌘J). Claude’s text waits in a grey block with its citations until you press **Keep** or **Replace**, and Undo takes it back. In your Methods and Results Claude may only reword, and only after you allow it to read them (Edit project). When you write a note on a paper that is in a project, Reader asks once whether to draft a paragraph from it.

The **Evidence table** tab compares the saved Summary values of the project's papers. A line above it says how many papers Claude has read, and how many have no PDF. A cell shows Claude's short form of a value; click it to see the whole value, check its quotes and confirm it. **Fill blank cells** asks Claude to read the papers after showing the likely cost. Each read fills every column, including **What it studies**, and replaces Claude's earlier unchecked values; checked and removed values stay. A row's ⋯ menu can read one paper again. A paper without a PDF is read from its abstract for fewer columns; its row says **Abstract only**, each of its values says **From the abstract**, and it has **Add PDF** (click, or drop the file on it) and, when there is one, **Open free copy**. When the PDF arrives, the table offers to read the paper again from its full text. Export the table to Excel or Word; values you have not confirmed are marked, and so are values from an abstract. Each project keeps its own columns.

**Notes** lists every note, including those attached to papers. Search it, filter by paper, project, or tag, and open a note's highlight in its paper.

Delete a paper from **Paper details** or a project from **Edit project**. Both stay under **Recently deleted** in Settings until you restore them or delete them permanently. Unsaved notes, drafts, summary edits, and questions are kept in the browser, and each paper reopens where you stopped reading.

Word files are converted to PDF on this computer. The Mac app does this by itself. Run from source, Reader needs Pandoc and an installed Chrome, Edge, Chromium, or Brave (`READER_CHROME_PATH` for another location). Pages may break differently than in Word, tracked changes appear as accepted, and comments are omitted. Reader does not keep the Word file.

## Ask AI

Open **Settings**, paste an Anthropic API key, choose a model, and save. The key is stored in `ai-credentials.json` in the data folder, readable only by your account. Backups and library archives leave it out. The connection test lists the available models and sends no paper text.

To use a model on your own computer, such as one from Ollama, open **Local AI model** in **Settings**, choose **Find models**, pick one, and choose **Use this model**. The address must be on this computer. While a local model is on, Reader uses it instead of Claude, so papers set to local AI only can be asked about. A saved Claude key stays saved. Run from source, the AI settings in `.env.example` can also be copied to `.env`. A provider set there takes priority over both. Use `fake` for an offline smoke test.

Ask AI is a chat. Claude sees the earlier questions in the same conversation, and answers finish on the server even when you open another screen or close the tab. Select a question to collapse its answer. Reader asks Anthropic to keep the paper's text ready for about five minutes, so follow-up questions in that time cost much less.

**Settings › AI and usage** shows this month's estimated cost and sets monthly dollar and token limits; **Show details** adds the cost, tokens, and requests by day, feature, paper, and model. ⌘, opens Settings. Prices are in `config/model-prices.json`. The provider's bill is the final figure.

The per-paper AI policy controls which provider may receive its text. New imports default to local-only access. Claude always counts as a cloud provider, so local-only papers are never sent to it.

## PubMed lookup

Enter your email in **Settings** to search PubMed and to attach published open-access PDFs through Unpaywall. An NCBI API key is optional and lets PubMed answer faster. Reader keeps it in `ncbi-api-key.json` in the data folder, readable only by your account, and never shows it again. Backups and library archives leave it out. An email for Crossref, which fills in details from a DOI, is optional too. Run from source, `NCBI_EMAIL`, `UNPAYWALL_EMAIL`, `NCBI_API_KEY`, and `CROSSREF_EMAIL` in `.env` do the same, and values saved in Settings replace them. If the PDF is unavailable, the reference still appears in the library.

In a project, **Find articles** writes a PubMed search, shows how many articles match, and ranks up to 300 by abstract. Choose which to add. Reader then looks for free PDFs in PubMed Central's public store and through Unpaywall, and lists the papers that still need one.

**Follow citations**, under Find articles, lists the papers that two or more of a project's papers cite. Reader sends each project paper's DOI or PMID to OpenAlex, a free index of scholarly papers, for its references, and counts them itself; Claude is not used. Add makes the library record from PubMed or Crossref.

Open **Find papers** or choose **Look up in PubMed** from selected paper text. Review and edit the query before sending it to PubMed. Saved searches keep their results and the source selection. AI summaries draw on the returned abstracts.

## References

Use **Add paper** to resolve a DOI or PMID, enter metadata manually, or import from Zotero. Use **Export** in the Library for BibTeX, RIS, or CSL-JSON. Reader keeps citekeys stable once assigned.

To import a collection, allow other applications to communicate with Zotero in Zotero's settings. Run from source, also set `ZOTERO_LOCAL_API=on`. Reader reads Zotero metadata and stored PDF attachments through its desktop API. Set `ZOTERO_STORAGE_DIR` if the storage directory differs from the default.

## Manuscript projects

Use **Projects** to add papers and write the manuscript on the Write tab. Cite a paper as `[@citekey]`; until citation numbers come, the page shows each citation as author and year, and the References list under the page is numbered. **Checks** under the page list sentences that need a citation and numbers that are not in the cited papers' evidence. Review suggested fields in each paper's **Summary** tab.

Export a project as Markdown, BibTeX, and Word with AMA or Vancouver citations. The Markdown and bibliography are available when Pandoc is missing.

## Back up and restore

Open **Settings** to create a SQLite snapshot or download a portable library archive. Reader creates daily snapshots while it runs and keeps the latest 14 snapshots. The archive includes the library database and its PDFs, including the data behind notes and drafts.

Keep the data folder out of iCloud Drive, OneDrive, and similar services, because syncing a database while it is in use can damage it. Choose a synced folder as the archive folder in **Settings** instead, or set `READER_ARCHIVE_DIR`. Reader saves a complete archive there every week and keeps the newest 4. Archives contain your papers but never the API key.

Restore into an empty library, such as the one a new Mac starts with, by choosing the archive in Settings. Run from source, start Reader with a new `READER_DATA_DIR`. Stored PDF bytes and records are checked and restored together. The archive supports up to 512 MiB compressed and 2 GiB uncompressed.

## Run from source

Use Node 24 and run these commands from the repository root. Set `READER_DATA_DIR` to use another library folder.

```sh
npm ci
npm run dev
```

Then open http://127.0.0.1:4173. Settings that the Mac app offers on its Settings screen can also be set in `.env`; see `.env.example`.

## Verify

The verification suite uses a runnable Pandoc to parse the BibTeX fixture, and Pandoc with Chrome to convert a Word fixture. Install Pandoc for your machine or set `PANDOC_PATH` to its executable. This workspace can also use `.tools/pandoc`. [Pandoc installation](https://pandoc.org/installing.html)

```sh
npx playwright install chromium webkit
npm run check
```

Browser tests run in Chrome's engine, and in Safari's when WebKit is installed. Set `READER_WEBKIT_PATH` to use an existing WebKit build. The check uses a temporary data directory and a local copy of the fixture. Use `npm run db:migrate` to apply migrations on their own. For the production build, run `npm run build` followed by `npm start`.

## Build the Mac app

`npm run app:build` builds Manuscript Reader for Apple silicon and Intel Macs in `~/Library/Caches/manuscript-reader-build/release` (`READER_BUILD_DIR`), outside iCloud Drive. It bundles Pandoc, prints Word documents with its own browser, and opens the library in `~/ReaderData`. `npm run test:app` drives the built app with temporary libraries and local stand-ins for Claude, PubMed, and Zotero. Test a signed build: on a Mac with a Developer ID certificate, an unsigned one does not start under the test driver. `READER_SIGN=1 READER_NOTARIZE=0 READER_APP_ARCH=arm64 npm run app:build` signs without notarizing. Set `READER_APP_ARCH=x64` to test the Intel build, which needs Rosetta. `node scripts/screenshots.mjs` retakes the pictures on this page, and `node scripts/test-update.mjs` checks that a signed build updates itself.

To sign and notarize, create a Developer ID Application certificate in Xcode and save a notarization profile with `xcrun notarytool store-credentials`. Then run `READER_SIGN=1 READER_NOTARY_PROFILE=<profile name> npm run app:build`.

Only one Reader can open a library at a time. A second one, from `npm start` or the app, says that the library is in use.

## A Reader for several people

`npm run gateway` starts a sign-in page that gives each invited person a separate Reader and library. It listens on this computer only and keeps its data in `~/ReaderPeople` (`READER_PEOPLE_DIR`). It is not ready for the internet.

## Status

Reader is a personal project, used and tested on Macs. Check AI answers, summaries, and drafts against the papers before you rely on them.

## License

Reader is released under the [MIT License](LICENSE). Some bundled files have their own terms:

- The AMA and Vancouver citation styles in `src/server/adapters/pandoc/styles/` come from the Citation Style Language project and are licensed under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). Their authors are named in the files.
- The sample paper `tests/fixtures/cardiology.pdf` is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its authors and source are in [the fixture notes](tests/fixtures/README.md).
- The Mac app includes [Pandoc](https://pandoc.org), which is released under the GNU General Public License, version 2 or later, and [Electron](https://www.electronjs.org), released under the MIT License.
