# Reader

Reader is a local manuscript workspace for reading and annotating papers and organizing Markdown notes.

## Run locally

Use Node 24 and run these commands from the repository root.

```sh
npm ci
npm run dev
```

Open [Reader](http://127.0.0.1:4173) and choose **Add paper**, or drop a PDF or Word (.docx) file anywhere in the window. Select text to highlight it, attach a Markdown note, ask AI, or search PubMed. You can add several files together. Reader looks up missing authors, journal, and year by sending only the DOI to Crossref. Press Command-K to search papers and screens. Reader stores PDFs and SQLite data under `~/ReaderData`. Set `READER_DATA_DIR` to use a separate folder.

Point at a citation or a table number to preview it, click to go there, and use **Back** to return. The toolbar also lists the paper's figures and tables and opens a second view of the same paper. Mark text as a highlight, underline, or strikethrough. Turn on highlighter mode in the toolbar to mark each selection at once. **Copy with citation** copies a passage with its study and page. Bookmark pages, zoom, or read in full screen from the same toolbar. Click a highlight to change its color or style, add a note, ask AI, or remove it. **Undo** and **Redo** above the paper, or Command-Z and Shift-Command-Z, step through highlight changes made since the tab was opened.

**Evidence table** compares the saved Summary values of your papers, for the whole library or one project. Click a cell to check its quotes and confirm it. **Fill blank cells** asks Claude to read the papers after showing the likely cost. Export the table to Excel or Word; values you have not confirmed are marked.

A project has four tabs: **Papers**, **Evidence table**, **Write**, and **Ask AI**. Write shows the outline, the paragraph you are working on, and the notes from the project’s papers.

**Notes** lists every note, including those attached to papers. Search it, filter by paper, project, or tag, and open a note's highlight in its paper.

Delete a paper from **Paper details** or a project from **Edit project**. Both stay under **Recently deleted** in Settings until you restore them or delete them permanently. Unsaved notes, drafts, summary edits, and questions are kept in the browser, and each paper reopens where you stopped reading.

Word files are converted to PDF on this computer with Pandoc and an installed Chrome, Edge, Chromium, or Brave. Set `READER_CHROME_PATH` for another location. Pages may break differently than in Word, tracked changes appear as accepted, and comments are omitted. Reader does not keep the Word file.

## Ask AI

Open **Settings**, paste an Anthropic API key, choose a model, and save. The key is stored in `ai-credentials.json` in the data folder, readable only by your account. Backups and library archives leave it out. The connection test lists the available models and sends no paper text.

To use a local Ollama or another compatible endpoint, copy the settings from `.env.example` to `.env` and restart Reader. A provider set there takes priority over a saved key. Use `fake` for an offline smoke test.

Ask AI is a chat. Claude sees the earlier questions in the same conversation, and answers finish on the server even when you open another screen or close the tab. Select a question to collapse its answer. Reader asks Anthropic to keep the paper's text ready for about five minutes, so follow-up questions in that time cost much less.

**Usage** shows the estimated cost, tokens, and requests by day, feature, paper, and model, and sets monthly dollar and token limits. Prices are in `config/model-prices.json`. The provider's bill is the final figure.

The per-paper AI policy controls which provider may receive its text. New imports default to local-only access. Claude always counts as a cloud provider, so local-only papers are never sent to it.

## PubMed lookup

Set `NCBI_EMAIL` in `.env` to use live PubMed lookup. `NCBI_API_KEY` is optional. Set `UNPAYWALL_EMAIL` to try attaching published open-access PDFs when you add an article to the queue. If the PDF is unavailable, the reference still appears in the library.

In a project, **Find articles** writes a PubMed search, shows how many articles match, and ranks up to 300 by abstract. Choose which to add. Reader then looks for free PDFs in PubMed Central's public store and through Unpaywall, and lists the papers that still need one.

Open **Find papers** or choose **Look up in PubMed** from selected paper text. Review and edit the query before sending it to PubMed. Saved searches keep their results and the source selection. AI summaries draw on the returned abstracts.

## References

Use **Add paper** to resolve a DOI or PMID, enter metadata manually, or import from Zotero. Use **Export** in the Library for BibTeX, RIS, or CSL-JSON. Reader keeps citekeys stable once assigned.

To import a collection, set `ZOTERO_LOCAL_API=on` and enable Zotero's local API. Reader reads Zotero metadata and stored PDF attachments through its desktop API. Set `ZOTERO_STORAGE_DIR` if the storage directory differs from the default.

## Manuscript projects

Use **Projects** to add papers, build an outline, and assign notes to outline points. Review suggested fields in each paper's **Summary** tab. A paragraph draft uses its assigned notes and confirmed summary fields and shows any unsupported citations or numbers.

Export a project as Markdown, BibTeX, and Word with AMA or Vancouver citations. The Markdown and bibliography are available when Pandoc is missing.

## Back up and restore

Open **Settings** to create a SQLite snapshot or download a portable library archive. Reader creates daily snapshots while it runs and keeps the latest 14 snapshots. The archive includes the library database and its PDFs, including the data behind notes and drafts.

Keep the data folder out of iCloud Drive, OneDrive, and similar services, because syncing a database while it is in use can damage it. Set `READER_ARCHIVE_DIR` to a synced folder instead. Reader saves a complete archive there every week and keeps the newest 4. Archives contain your papers but never the API key.

Restore into a separate empty library by starting Reader with a new `READER_DATA_DIR` and choosing the archive in Settings. Stored PDF bytes and records are checked and restored together. The archive supports up to 512 MiB compressed and 2 GiB uncompressed.

## Verify

The verification suite uses a runnable Pandoc to parse the BibTeX fixture, and Pandoc with Chrome to convert a Word fixture. Install Pandoc for your machine or set `PANDOC_PATH` to its executable. You can also place the executable at `.tools/pandoc`. [Pandoc installation](https://pandoc.org/installing.html)

```sh
npx playwright install chromium webkit
npm run check
```

Browser tests run in Chrome's engine, and in Safari's when WebKit is installed. Set `READER_WEBKIT_PATH` to use an existing WebKit build. The check uses a temporary data directory and a local copy of the fixture. Use `npm run db:migrate` to apply migrations on their own. For the production build, run `npm run build` followed by `npm start`.

## A Reader for several people

`npm run gateway` starts a sign-in page that gives each invited person a separate Reader and library. It listens on this computer only and keeps its data in `~/ReaderPeople` (`READER_PEOPLE_DIR`). It is not ready for the internet.

## Status

This is a personal project that has been used and tested on a Mac only. It is meant for published literature. Do not import files that contain patient data. Check AI answers, summaries, and drafts against the papers before you rely on them.

## License

Reader is released under the [MIT License](LICENSE). Some bundled files have their own terms:

- The AMA and Vancouver citation styles in `src/server/adapters/pandoc/styles/` come from the Citation Style Language project and are licensed under [CC BY-SA 3.0](https://creativecommons.org/licenses/by-sa/3.0/). Their authors are named in the files.
- The sample paper `tests/fixtures/cardiology.pdf` is licensed under [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/). Its authors and source are in [the fixture notes](tests/fixtures/README.md).
