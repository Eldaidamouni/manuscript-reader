import { SaxesParser } from "saxes";
import { pmidSchema, pubMedRecordSchema, type PubMedRecord } from "../../../shared/literature";

interface XmlElement {
  name: string;
  attributes: Record<string, string>;
  children: (XmlElement | string)[];
}

function parseXml(source: string): XmlElement {
  const parser = new SaxesParser();
  const stack: XmlElement[] = [];
  let root: XmlElement | undefined;
  let nodeCount = 0;
  parser.on("doctype", (declaration) => {
    // A normal NCBI external DTD declaration is informational. Disallow
    // internal subsets, and never give the parser a resolver or custom entities.
    if (declaration.includes("[")) throw new Error("Unsupported XML declaration.");
  });
  parser.on("opentag", ({ name, attributes }) => {
    if (stack.length >= 80 || ++nodeCount > 150_000) throw new Error("PubMed XML is too large.");
    const element: XmlElement = { name, attributes, children: [] };
    const parent = stack.at(-1);
    if (parent) parent.children.push(element);
    else root = element;
    stack.push(element);
  });
  parser.on("closetag", () => { stack.pop(); });
  const append = (text: string) => { stack.at(-1)?.children.push(text); };
  parser.on("text", append);
  parser.on("cdata", append);
  parser.write(source).close();
  if (!root) throw new Error("PubMed XML has no root.");
  return root;
}

function elements(node: XmlElement | undefined, name: string): XmlElement[] {
  return node?.children.filter((part): part is XmlElement => typeof part !== "string" && part.name === name) ?? [];
}

function child(node: XmlElement | undefined, ...path: string[]): XmlElement | undefined {
  return path.reduce<XmlElement | undefined>((element, name) => elements(element, name)[0], node);
}

function innerText(element: XmlElement): string {
  return element.children.map((part) => typeof part === "string" ? part : innerText(part)).join("");
}

function text(element: XmlElement | undefined): string {
  return element ? innerText(element).replace(/\s+/g, " ").trim() : "";
}

function abstractText(element: XmlElement | undefined): string | null {
  const paragraphs = elements(element, "AbstractText").map((part) => {
    const body = text(part);
    const label = part.attributes.Label?.trim();
    return body && label ? `${label}: ${body}` : body;
  }).filter(Boolean);
  return paragraphs.join("\n\n") || null;
}

function publicationYear(...values: (XmlElement | undefined)[]): number | null {
  for (const value of values) {
    const year = /\b\d{4}\b/.exec(text(value));
    if (year) return Number(year[0]);
  }
  return null;
}

function authorNames(parent: XmlElement | undefined): string[] {
  return elements(parent, "Author").map((author) => {
    const collective = text(child(author, "CollectiveName"));
    return collective || [
      text(child(author, "ForeName")) || text(child(author, "Initials")),
      text(child(author, "LastName")),
      text(child(author, "Suffix")),
    ].filter(Boolean).join(" ");
  }).filter(Boolean);
}

/** A detail as stored: trimmed, bounded, and null when empty. */
function detail(value: string, limit = 100): string | null {
  return value.slice(0, limit).trim() || null;
}

/**
 * MedlinePgn, else StartPage and EndPage, else an article number given as a pii ELocationID ("e014567").
 * A publisher pii such as "S0140-6736(20)30000-1" is an internal code, not a page, and a DOI never is.
 * The pii counts only once the article has a volume: ahead of print, a numeric pii can be a publisher's own id.
 */
function articlePages(article: XmlElement | undefined, hasVolume: boolean): string | null {
  const pagination = child(article, "Pagination");
  const medline = text(child(pagination, "MedlinePgn"));
  if (medline) return detail(medline);
  const range = [text(child(pagination, "StartPage")), text(child(pagination, "EndPage"))].filter(Boolean).join("-");
  if (range) return detail(range);
  const pii = text(elements(article, "ELocationID").find((id) => id.attributes.EIdType?.toLowerCase() === "pii"));
  return hasVolume && /^[a-z]?\d{1,12}$/i.test(pii) ? pii : null;
}

/** PubMed's publication types, such as Meta-Analysis or Randomized Controlled Trial, once each. */
function publicationTypes(article: XmlElement | undefined): string[] {
  return [...new Set(elements(child(article, "PublicationTypeList"), "PublicationType").map(text).filter(Boolean))];
}

function recordFromNode(node: XmlElement): PubMedRecord | null {
  const citation = child(node, "MedlineCitation") ?? child(node, "BookDocument");
  const article = child(citation, "Article") ?? citation;
  const journal = child(article, "Journal") ?? child(article, "Book");
  const date = child(journal, "JournalIssue", "PubDate") ?? child(journal, "PubDate");
  const metadata = child(node, "PubmedData") ?? child(node, "PubmedBookData");
  const articleIds = elements(child(metadata, "ArticleIdList"), "ArticleId")
    .concat(elements(child(article, "ArticleIdList"), "ArticleId"));
  const doi = text(articleIds.find((id) => id.attributes.IdType?.toLowerCase() === "doi"))
    || text(elements(article, "ELocationID").find((id) => id.attributes.EIdType?.toLowerCase() === "doi"));
  const pmcid = text(articleIds.find((id) => ["pmc", "pmcid"].includes(id.attributes.IdType?.toLowerCase())));
  const title = text(child(article, "ArticleTitle")) || text(child(article, "VernacularTitle"))
    || text(child(journal, "BookTitle"));
  if (!title) return null;
  const volume = detail(text(child(journal, "JournalIssue", "Volume")));

  return pubMedRecordSchema.parse({
    pmid: text(child(citation, "PMID")),
    title,
    authors: authorNames(child(article, "AuthorList")),
    journal: text(child(journal, "Title")) || text(child(journal, "ISOAbbreviation"))
      || text(child(journal, "BookTitle")) || null,
    year: publicationYear(child(date, "Year"), child(date, "MedlineDate"), child(article, "ArticleDate", "Year")),
    abstract: abstractText(child(article, "Abstract")) ??
      abstractText(elements(citation, "OtherAbstract").find((value) => value.attributes.Language === "eng")),
    doi: doi.toLowerCase() || null,
    pmcid: /^PMC\d+$/i.test(pmcid) ? pmcid.toUpperCase() : null,
    volume,
    issue: detail(text(child(journal, "JournalIssue", "Issue"))),
    pages: articlePages(article, volume !== null),
    journalAbbrev: detail(text(child(journal, "ISOAbbreviation")) || text(child(citation, "MedlineJournalInfo", "MedlineTA")), 1_000),
    publicationTypes: publicationTypes(article),
  });
}

export function parsePubMedRecords(source: string): PubMedRecord[] {
  const root = parseXml(source);
  if (root.name !== "PubmedArticleSet" || child(root, "ERROR")) {
    throw new Error("Unexpected PubMed record response.");
  }
  return root.children.flatMap((node) => {
    if (typeof node === "string" || !["PubmedArticle", "PubmedBookArticle"].includes(node.name)) return [];
    const record = recordFromNode(node);
    return record ? [record] : [];
  });
}

export function parseSimilarPmids(source: string): string[] {
  const root = parseXml(source);
  if (root.name !== "eLinkResult" || child(root, "ERROR")) {
    throw new Error("Unexpected PubMed link response.");
  }
  return elements(root, "LinkSet").flatMap((links) => {
    if (child(links, "ERROR")) throw new Error("Unexpected PubMed link response.");
    return elements(links, "LinkSetDb")
      .filter((entries) => text(child(entries, "LinkName")) === "pubmed_pubmed")
      .flatMap((entries) => elements(entries, "Link").map((link) => pmidSchema.parse(text(child(link, "Id")))));
  });
}
