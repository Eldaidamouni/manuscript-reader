import type { WordSection } from "../shared/word-upload";

/** Where one part of an uploaded Word file goes: into a section of the page (by its place), a new section, or nowhere. */
export type WordTarget = { to: "section"; index: number } | { to: "new" } | { to: "skip" };
export type WordMode = "replace" | "below";
export interface PlacedPart extends WordSection { target: WordTarget }
/** A "## " section of the page: its heading, and the text under it up to the next "## " heading. */
export interface PageSection { heading: string; text: string }

const sectionHeading = /^ {0,3}##(?:[ \t]+(.*?))?(?:[ \t]+#+)?[ \t\r]*$/u;
const fence = /^ {0,3}(`{3,}|~{3,})/u;

/** The page cut at its "## " headings, outside fenced code: the text before the first one, then each section as written. */
function cut(page: string) {
  const lines = page.split(/(?<=\n)/u);
  const pieces: { heading: string | null; raw: string }[] = [{ heading: null, raw: "" }];
  let open: string | null = null;
  for (const line of lines) {
    const fenced = fence.exec(line);
    if (open !== null) {
      if (fenced && fenced[1][0] === open[0] && fenced[1].length >= open.length) open = null;
    } else if (fenced) {
      open = fenced[1];
    } else {
      const heading = sectionHeading.exec(line.replace(/\n$/u, ""));
      if (heading) {
        pieces.push({ heading: (heading[1] ?? "").trim(), raw: line });
        continue;
      }
    }
    pieces[pieces.length - 1].raw += line;
  }
  return pieces;
}

export function pageSections(page: string): PageSection[] {
  return cut(page).slice(1).map(({ heading, raw }) => ({ heading: heading ?? "", text: raw.replace(/^[^\n]*\n?/u, "") }));
}

/** A heading as compared: lower case, without numbering, "&" read as "and", without a closing colon or full stop. */
function plain(heading: string) {
  return heading.toLowerCase().replace(/\\(.)/gu, "$1").replace(/^(?:\d+(?:\.\d+)*|[ivx]+)[.)]?\s+/u, "").replace(/&/gu, "and")
    .replace(/[\s:.]+$/u, "").replace(/\s+/gu, " ").trim();
}

/** Headings about the author's own study, by the section they belong to. The list follows the manuscript checks. */
const ownKinds: Record<string, string> = {
  abstract: "abstract",
  methods: "methods",
  "materials and methods": "methods",
  "methods and materials": "methods",
  "patients and methods": "methods",
  participants: "methods",
  "study population": "methods",
  "statistical analysis": "methods",
  "statistical analyses": "methods",
  results: "results",
  conclusion: "conclusion",
  conclusions: "conclusion",
};

/**
 * Where a part goes unless the owner chooses: the section of the same name; for a heading about the owner's study, the
 * section of the same kind (Study population goes to Methods); text before the first heading nowhere; anything else
 * a new section.
 */
export function defaultTarget(heading: string | null, sections: PageSection[]): WordTarget {
  if (heading === null) return { to: "skip" };
  const name = plain(heading);
  const same = sections.findIndex((section) => plain(section.heading) === name);
  if (same >= 0) return { to: "section", index: same };
  const kind = ownKinds[name];
  const alike = kind ? sections.findIndex((section) => ownKinds[plain(section.heading)] === kind) : -1;
  return alike >= 0 ? { to: "section", index: alike } : { to: "new" };
}

/**
 * Where each part of a file goes unless the owner chooses. A heading Reader does not know (Tables, Figure legends)
 * stays with the owner's study when the part before it went into a section about the study, as a "###" part of it.
 * As a new section of its own it would be read as a section about the literature, and its sentences checked for
 * citations.
 */
export function defaultTargets(headings: (string | null)[], sections: PageSection[]): WordTarget[] {
  const targets: WordTarget[] = [];
  headings.forEach((heading, index) => {
    const target = defaultTarget(heading, sections);
    const before = targets[index - 1];
    const own = before?.to === "section" && ownKinds[plain(sections[before.index]?.heading ?? "")] !== undefined;
    targets.push(target.to === "new" && own ? before : target);
  });
  return targets;
}

/** A heading as Markdown text. "@", "[" and "]" would make it a citation or a link, so they are escaped. */
const headingText = (title: string) => title.replace(/\s+/gu, " ").trim().replace(/[\\@[\]]/gu, "\\$&");

/** Every heading in a part one level deeper, outside fenced code, at most "######". */
function deeper(markdown: string) {
  let open: string | null = null;
  return markdown.split("\n").map((line) => {
    const fenced = fence.exec(line);
    if (open !== null) {
      if (fenced && fenced[1][0] === open[0] && fenced[1].length >= open.length) open = null;
      return line;
    }
    if (fenced) {
      open = fenced[1];
      return line;
    }
    return line.replace(/^( {0,3})(#{1,5})(?=[ \t]|$)/u, "$1$2#");
  }).join("\n");
}

/** A part's text as it goes into a section: under its own heading as "### " when the section has another name. */
function partText(part: PlacedPart, sectionName: string | null) {
  const text = part.markdown.trim();
  if (part.heading === null || (sectionName !== null && plain(part.heading) === plain(sectionName))) return text;
  return ["### " + headingText(part.heading), deeper(text)].filter(Boolean).join("\n\n");
}

/**
 * The page with the parts of a Word file in it. Replace puts the parts in place of a section's text; Add below puts
 * them after it. Sections that receive nothing stay exactly as they were. A new section goes after the section the
 * part before it went to; when no earlier part went into the page, before the section the next part goes to;
 * otherwise at the end. The file's own reference list is never a part, so it never reaches the page.
 */
export function applyWordParts(page: string, parts: PlacedPart[], mode: WordMode): string {
  const pieces = cut(page);
  const sectionCount = pieces.length - 1;
  const added = new Map<number, string[]>();
  /** New sections by the place they follow: -1 is before the first section, sectionCount is the end. */
  const created = new Map<number, string[]>();

  parts.forEach((part, order) => {
    const { target } = part;
    if (target.to === "skip") return;
    if (target.to === "section") {
      if (target.index < 0 || target.index >= sectionCount) return;
      const text = partText(part, pieces[target.index + 1].heading);
      if (text) added.set(target.index, [...added.get(target.index) ?? [], text]);
      return;
    }
    const earlier = parts.slice(0, order).reverse().find(({ target: before }) => before.to === "section");
    const later = parts.slice(order + 1).find(({ target: after }) => after.to === "section");
    const anchor = earlier?.target.to === "section" ? earlier.target.index
      : later?.target.to === "section" ? later.target.index - 1 : sectionCount;
    const section = ["## " + headingText(part.heading ?? "From Word"), part.markdown.trim()].filter(Boolean).join("\n\n");
    created.set(anchor, [...created.get(anchor) ?? [], section]);
  });

  const out: string[] = [];
  let lastWritten = false;
  /** New or changed text starts after a blank line. Two sections left as they were meet as they did. */
  const push = (text: string, written: boolean) => {
    if (out.length && (written || lastWritten)) {
      const last = out[out.length - 1];
      if (!last.endsWith("\n")) out[out.length - 1] = last + "\n\n";
      else if (!last.endsWith("\n\n")) out[out.length - 1] = last + "\n";
    }
    out.push(text);
    lastWritten = written;
  };
  const pushCreated = (anchor: number) => {
    for (const section of created.get(anchor) ?? []) push(section + "\n\n", true);
  };

  if (pieces[0].raw) push(pieces[0].raw, false);
  pushCreated(-1);
  for (let index = 0; index < sectionCount; index += 1) {
    const { raw } = pieces[index + 1];
    const texts = added.get(index);
    if (texts) {
      const [headingLine, ...rest] = raw.split("\n");
      const before = mode === "below" ? rest.join("\n").trim() : "";
      push([headingLine.trimEnd(), before, ...texts].filter(Boolean).join("\n\n") + "\n\n", true);
    } else {
      push(raw, false);
    }
    pushCreated(index);
  }
  pushCreated(sectionCount);

  if (!added.size && !created.size) return page;
  const text = out.join("");
  // The page ends with one line break after written text, as it would after typing.
  return lastWritten ? text.replace(/\n+$/u, "\n") : text;
}
