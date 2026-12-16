import { describe, expect, it } from "vitest";
import { checkGroups, flipFor, pageMarks } from "../../src/client/manuscriptChecks";
import type { Manuscript, ManuscriptIssue } from "../../src/shared/projects";

const markdown = "## Introduction\n\nRisk rose 12%. It fell.\n\n## Discussion\n\nIn our cohort, the HR was 1.32.\n";
const place = (sentence: string) => ({ start: markdown.indexOf(sentence), end: markdown.indexOf(sentence) + sentence.length });
const hex = (character: string) => character.repeat(64);

function issue(sentence: string, code: ManuscriptIssue["code"], message: string, hash: string, extra: Partial<ManuscriptIssue> = {}): ManuscriptIssue {
  return {
    code, text: sentence, message, ...place(sentence), hash, sentenceHash: hex(sentence[0] === "R" ? "1" : sentence[0] === "I" ? "2" : "3"),
    section: "Introduction", about: "papers", dismissed: false, ...extra,
  };
}

const manuscript: Manuscript = {
  markdown, version: 4, ownTextAi: false,
  issues: [
    issue("Risk rose 12%.", "missing-citation", "This sentence needs a citation.", hex("a")),
    issue("Risk rose 12%.", "unsupported-number", "The cited papers' evidence does not contain 12%.", hex("b")),
    issue("It fell.", "missing-citation", "This sentence needs a citation.", hex("c"), { dismissed: true }),
    issue("In our cohort, the HR was 1.32.", "not-in-your-results", "Your Methods and Results do not contain 1.32.", hex("d"), { section: "Discussion", about: "study" }),
  ],
  studySentences: [{ ...place("In our cohort, the HR was 1.32."), sentenceHash: hex("2"), about: "study", override: null }],
};

describe("M56 checks on the page", () => {
  it("groups open warnings by sentence and keeps the checked ones apart", () => {
    const { open, checked } = checkGroups(manuscript);
    expect(open.map(({ sentence, warnings, about, override }) => [sentence, warnings.map(({ hash }) => hash), about, override])).toEqual([
      ["Risk rose 12%.", [hex("a"), hex("b")], "papers", null],
      ["In our cohort, the HR was 1.32.", [hex("d")], "study", null],
    ]);
    expect(checked.map(({ sentence, warnings }) => [sentence, warnings.map(({ message }) => message)])).toEqual([
      ["It fell.", ["This sentence needs a citation."]],
    ]);
    expect(open[0]).toMatchObject(place("Risk rose 12%."));
  });

  it("underlines each sentence with open warnings once, and tints the sentences about the study", () => {
    expect(pageMarks(manuscript).map(({ from, to, kind, title }) => [markdown.slice(from, to), kind, title])).toEqual([
      ["Risk rose 12%.", "check", "This sentence needs a citation. The cited papers' evidence does not contain 12%."],
      ["In our cohort, the HR was 1.32.", "check", "Your Methods and Results do not contain 1.32."],
      ["In our cohort, the HR was 1.32.", "study", "About your study"],
    ]);
  });

  it("offers the other reading, and takes back a choice instead of storing its opposite", () => {
    expect(flipFor("papers", null)).toEqual({ label: "About my study", method: "PUT", kind: "own" });
    expect(flipFor("papers", "literature")).toEqual({ label: "About my study", method: "DELETE" });
    expect(flipFor("study", null)).toEqual({ label: "About other papers", method: "PUT", kind: "literature" });
    expect(flipFor("study", "own")).toEqual({ label: "About other papers", method: "DELETE" });
    expect(flipFor(null, null)).toBeNull();
  });
});
