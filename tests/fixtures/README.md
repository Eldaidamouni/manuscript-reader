# PDF fixtures

## Published cardiology paper

`cardiology.pdf` is the unchanged 11-page publisher PDF of Hu J, Chi J, Cai H, Wu N, Li P, Huang Y, Lin C, Lai Y, Huang J, Li W, Su P, Li M, Lin Z, Xu L. Effect of orthostatic hypotension on long-term prognosis of elderly patients with stable coronary artery disease: a retrospective cohort study. *Front Cardiovasc Med.* 2024;11:1342379. doi:10.3389/fcvm.2024.1342379.

© 2024 Hu, Chi, Cai, Wu, Li, Huang, Lin, Lai, Huang, Li, Su, Li, Lin and Xu. [Publisher article](https://www.frontiersin.org/journals/cardiovascular-medicine/articles/10.3389/fcvm.2024.1342379/full) · [Publisher PDF](https://public-pages-files-2025.frontiersin.org/journals/cardiovascular-medicine/articles/10.3389/fcvm.2024.1342379/pdf) · [CC BY 4.0](https://creativecommons.org/licenses/by/4.0/)

The page 1 title line `on long-term prognosis of elderly` is selectable. Page 4 shows two text columns and a full-width table. The publisher file's SHA-256 is `958ded1aa2f08262ef79f925bf5b2d11999ead3a6733e7ac6fdecb3c49a53cc6`.

## Synthetic PDFs

| File | Content | Poppler verification |
| --- | --- | --- |
| `scanned.pdf` | One grayscale raster image with a visible title and checklist | One page, zero non-whitespace characters in extracted text |
| `300-pages.pdf` | Two columns of selectable text plus a page number on each page | 300 pages, with `Page 300 of 300` extractable on the last page |

The PDF files are checked in so the app and tests can use them locally. To regenerate the synthetic files, run this from the project root in a Python virtual environment.

```sh
python -m pip install reportlab==4.4.4 pillow==13.0.0
python tests/fixtures/generate-pdfs.py
```

Page counts and selectable text were checked with `pdfinfo` and `pdftotext`. The cardiology title and table pages, the scanned page, and page 300 were rendered with `pdftoppm` and inspected.

## AI stream fixtures

The files under `llm/` are synthetic test responses with invented usage counts. The adapter tests serve the files on loopback and use no provider account or key. The event structures follow the provider documentation. [OpenAI Chat Completions](https://developers.openai.com/api/reference/resources/chat) · [Anthropic message streaming](https://platform.claude.com/docs/en/build-with-claude/streaming)
