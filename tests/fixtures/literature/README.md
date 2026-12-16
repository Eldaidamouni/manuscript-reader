# Literature adapters and offline fixtures

The ESearch, EFetch, ELink, and Unpaywall responses are constructed test fixtures. They follow the documented response formats and are loaded from disk without calling the services. The first record uses the real identifiers and bibliographic metadata for the CC BY paper in the [PDF fixture documentation](../README.md). Its short fixture abstract describes the study question. The other 19 records explicitly use fictional bibliographic content and synthetic test IDs. [PubMed citation](https://pubmed.ncbi.nlm.nih.gov/38682102/) · [NCBI E-utilities](https://www.ncbi.nlm.nih.gov/books/NBK25499/) · [Unpaywall data format](https://unpaywall.org/data-format)

With `LITERATURE_PROVIDER=fake`, queries about orthostatic hypotension or cardiovascular outcomes can load the fixture records. Other topics return no records. Only the real fixture DOI can return a PDF, which is read from the bundled source instead of its publisher URL.

`efetch-publication-types.xml` holds three fictional records with synthetic IDs for PubMed's `PublicationTypeList`: one with a repeated type, one without a list, and one with extra spacing and an empty entry.
