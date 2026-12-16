import type { Manuscript, ManuscriptIssue, StudySentence } from "../shared/projects";

type About = ManuscriptIssue["about"];
type Override = StudySentence["override"];

/** One warning on a sentence: "I checked this" stores its hash. */
export interface CheckWarning { hash: string; message: string }

/** A sentence with its warnings, as the Checks list shows it. */
export interface CheckGroup {
  /** The sentence's place in the saved text, which also names its marks in the page. */
  key: string;
  start: number;
  end: number;
  sentence: string;
  sentenceHash: string;
  about: About;
  /** What the author chose for this sentence, or null. */
  override: Override;
  warnings: CheckWarning[];
}

/** An underline (a sentence with open warnings) or a tint (a sentence about the author's study) in the page. */
export interface PageMark { from: number; to: number; kind: "check" | "study"; key: string; title: string }

const keyOf = ({ start, end }: { start: number; end: number }) => `${start}:${end}`;

function overrideOf(manuscript: Manuscript, issue: ManuscriptIssue): Override {
  return manuscript.studySentences.find(({ start, sentenceHash }) => start === issue.start && sentenceHash === issue.sentenceHash)?.override ?? null;
}

function grouped(manuscript: Manuscript, issues: ManuscriptIssue[]) {
  const groups = new Map<string, CheckGroup>();
  for (const issue of issues) {
    const key = keyOf(issue);
    let group = groups.get(key);
    if (!group) {
      group = {
        key, start: issue.start, end: issue.end, sentence: manuscript.markdown.slice(issue.start, issue.end).trim(),
        sentenceHash: issue.sentenceHash, about: issue.about, override: overrideOf(manuscript, issue), warnings: [],
      };
      groups.set(key, group);
    }
    if (!group.warnings.some(({ hash }) => hash === issue.hash)) group.warnings.push({ hash: issue.hash, message: issue.message });
  }
  return [...groups.values()];
}

/** Each sentence with warnings once, in the order of the page: those still open, and those marked "I checked this". */
export function checkGroups(manuscript: Manuscript): { open: CheckGroup[]; checked: CheckGroup[] } {
  return {
    open: grouped(manuscript, manuscript.issues.filter(({ dismissed }) => !dismissed)),
    checked: grouped(manuscript, manuscript.issues.filter(({ dismissed }) => dismissed)),
  };
}

/** The sentences read as about the author's study, and those the author marked as about other papers. */
export function studyGroups(manuscript: Manuscript) {
  return manuscript.studySentences.map((sentence) => ({
    ...sentence, key: keyOf(sentence), sentence: manuscript.markdown.slice(sentence.start, sentence.end).trim(),
  }));
}

/** The underlines and tints for the saved text, in the order of the page. */
export function pageMarks(manuscript: Manuscript): PageMark[] {
  const marks: PageMark[] = [
    ...checkGroups(manuscript).open.map(({ start, end, key, warnings }) => ({
      from: start, to: end, kind: "check" as const, key, title: warnings.map(({ message }) => message).join(" "),
    })),
    ...studyGroups(manuscript).filter(({ about }) => about === "study")
      .map(({ start, end, key }) => ({ from: start, to: end, kind: "study" as const, key, title: "About your study" })),
  ];
  return marks.sort((a, b) => a.from - b.from || (a.kind === b.kind ? 0 : a.kind === "check" ? -1 : 1));
}

/**
 * The other reading of a sentence in a section about other papers. A choice the author made is taken back (DELETE)
 * rather than stored as its opposite, so Reader's own reading applies again. Null in the author's own sections.
 */
export function flipFor(about: About, override: Override):
  { label: string; method: "PUT"; kind: "own" | "literature" } | { label: string; method: "DELETE" } | null {
  if (about === "papers") return override === "literature" ? { label: "About my study", method: "DELETE" } : { label: "About my study", method: "PUT", kind: "own" };
  if (about === "study") return override === "own" ? { label: "About other papers", method: "DELETE" } : { label: "About other papers", method: "PUT", kind: "literature" };
  return null;
}
