import { describe, expect, it } from "vitest";
import { evidencePages } from "../../src/server/evidence";
import { reviewSource, verifyReviewSentence, type ReviewSource } from "../../src/server/review-check";

// Neutral fixture words: two cohorts and one genetic study of a cardiac marker.
const cohortPages = [
  { pageNumber: 1, text: "Methods. We followed 4,812 adults in a prospective cohort for incident heart failure." },
  { pageNumber: 2, text: "Results. Each SD higher troponin was associated with heart\nfailure (HR 1.32, 95% CI 1.10-1.58) after full adjustment." },
];
const secondPages = [{ pageNumber: 3, text: "In this registry of 2,100 patients, NT-proBNP predicted death (HR 1.21, 95% CI 1.05-1.40)." }];
const geneticPages = [{ pageNumber: 4, text: "Genetically higher troponin was associated with heart failure (OR 1.08 per SD)." }];

const sources = new Map<string, ReviewSource>([
  ["p01", reviewSource({ paperId: "PAPER-A", design: "Prospective cohort study", pages: evidencePages(cohortPages), abstract: null,
    values: ["4,812 adults", "HR 1.32 (1.10-1.58) per SD"] })],
  ["p02", reviewSource({ paperId: "PAPER-B", design: "Retrospective registry cohort", pages: evidencePages(secondPages),
    abstract: "Background. Natriuretic peptides were measured at entry in 2,100 patients.", values: [] })],
  ["p03", reviewSource({ paperId: "PAPER-C", design: "Two-sample Mendelian randomization", pages: evidencePages(geneticPages), abstract: null, values: [] })],
]);
const check = (text: string, cites: { paper: string; quotes: string[] }[]) => verifyReviewSentence({ text, cites }, sources);
const codes = (sentence: ReturnType<typeof check>) => sentence.issues.map(({ code }) => code);

describe("M78 Reader's checks of a review sentence", () => {
  it("passes a sentence whose quote is on the page and whose numbers are in it, and keeps the page", () => {
    const sentence = check("Higher troponin was associated with heart failure (HR 1.32) [@p01].", [
      { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure (HR 1.32, 95% CI 1.10-1.58)"] },
    ]);
    expect(sentence.issues).toEqual([]);
    expect(sentence.text).toBe("Higher troponin was associated with heart failure (HR 1.32) [@PAPER-A].");
    expect(sentence.cites).toEqual([{ paperId: "PAPER-A", quotes: [
      { text: "Each SD higher troponin was associated with heart failure (HR 1.32, 95% CI 1.10-1.58)", pageNumber: 2, found: true },
    ] }]);
  });

  it("flags an invented number", () => {
    const sentence = check("Higher troponin was associated with heart failure (HR 1.47) [@p01].", [
      { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure"] },
    ]);
    expect(codes(sentence)).toEqual(["number-not-found"]);
    expect(sentence.issues[0].message).toContain("1.47");
  });

  it("flags a quote that is not in the paper, and a cite without a quote", () => {
    expect(codes(check("Troponin predicted heart failure [@p01].", [{ paper: "p01", quotes: ["troponin strongly predicted every outcome"] }])))
      .toEqual(["quote-not-found"]);
    expect(codes(check("Troponin predicted heart failure [@p01].", [{ paper: "p01", quotes: [] }]))).toEqual(["no-quote"]);
  });

  it("removes a token for a paper that was not sent and flags it", () => {
    const sentence = check("Two cohorts agreed [@p01] [@p09].", [
      { paper: "p01", quotes: ["We followed 4,812 adults in a prospective cohort"] },
      { paper: "p09", quotes: ["anything"] },
    ]);
    expect(codes(sentence)).toEqual(["unknown-paper"]);
    expect(sentence.text).toBe("Two cohorts agreed [@PAPER-A].");
    expect(sentence.cites.map(({ paperId }) => paperId)).toEqual(["PAPER-A"]);
  });

  it("flags a number stated without a citation, and lets an uncited sentence without numbers pass", () => {
    expect(codes(check("About 4,812 adults were followed.", []))).toEqual(["uncited-number"]);
    expect(check("The cohorts point the same way.", []).issues).toEqual([]);
  });

  it("flags causal wording when every cited study is observational, not when one is genetic", () => {
    const cohort = { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure"] };
    const registry = { paper: "p02", quotes: ["NT-proBNP predicted death"] };
    expect(codes(check("Troponin causes heart failure [@p01] [@p02].", [cohort, registry]))).toEqual(["causal-wording"]);
    expect(codes(check("Higher troponin leads to heart failure [@p01].", [cohort]))).toEqual(["causal-wording"]);
    expect(check("Troponin may cause heart failure [@p01] [@p03].", [cohort, { paper: "p03", quotes: ["Genetically higher troponin was associated with heart failure"] }]).issues)
      .toEqual([]);
  });

  it("flags a causal claim, not the words of cause in a measure, a method or a denial (M81)", () => {
    // From a real review of cohort studies (words made neutral): every one of these was flagged before M81.
    const cohort = { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure"] };
    const fine = [
      "Very high troponin was associated with higher all-cause mortality and a higher all-cause hazard.",
      "Cause-specific and causes of death analyses agreed.",
      "All of these analyses show association or prediction only, not causation.",
      "The registry argues against but does not eliminate reverse causation.",
      "The association should not be read as causal.",
      "Its relation with all-cause mortality was U-shaped, which is an observational finding that cannot establish cause.",
      "It shows association and prediction, not that troponin causes outcomes.",
      "This is best read as prediction, rather than as evidence that lowering troponin would prevent events.",
      "Replication would be needed before drawing a causal conclusion.",
      "Genetic evidence, which bears on causation, lies outside these cohorts.",
      "The design says little about causal effects.",
      "This fits the genetic result in only a weak, indirect way.",
      "It remains unclear whether troponin is causal at extreme values.",
      "So the authors judged a causal role possible but uncertain.",
      "Genetic evidence concerns concentration, so a causal role for troponin function is not excluded.",
    ];
    for (const text of fine) expect(codes(check(`${text.slice(0, -1)} [@p01].`, [cohort])), text).toEqual([]);
    const claims = [
      "Troponin causes heart failure.",
      "Higher troponin leads to heart failure.",
      "Lowering troponin would prevent events.",
      "Troponin protects against death.",
      "Troponin has a causal role in heart failure.",
      "Troponin was causally associated with heart failure.",
      "Each rise in troponin resulted in more admissions.",
    ];
    for (const text of claims) expect(codes(check(`${text.slice(0, -1)} [@p01].`, [cohort])), text).toEqual(["causal-wording"]);
  });

  it("finds a quote across a line break and in the abstract", () => {
    const sentence = check("Troponin was associated with heart failure [@p01], and peptides were measured in 2,100 patients [@p02].", [
      { paper: "p01", quotes: ["associated with heart failure (HR 1.32"] },
      { paper: "p02", quotes: ["Natriuretic peptides were measured at entry in 2,100 patients"] },
    ]);
    expect(sentence.issues).toEqual([]);
    expect(sentence.cites.map(({ quotes }) => quotes.map(({ pageNumber, found }) => [pageNumber, found]))).toEqual([[[2, true]], [[null, true]]]);
  });

  it("checks numbers against everything the sentence cites: a number from one paper passes with two papers cited", () => {
    // Attribution is per sentence, not per citation: the second reading looks at which paper each number belongs to.
    expect(check("Cohorts of 4,812 and 2,100 adults agreed [@p01] [@p02].", [
      { paper: "p01", quotes: ["We followed 4,812 adults"] },
      { paper: "p02", quotes: ["In this registry of 2,100 patients"] },
    ]).issues).toEqual([]);
  });

  it("accepts a number from the cited paper's table values", () => {
    expect(check("The HR was 1.32 (1.10-1.58) per SD [@p01].", [{ paper: "p01", quotes: ["after full adjustment"] }]).issues).toEqual([]);
  });

  it("keeps a token for a sent paper that has no cite as a citation without quotes, and flags it (M80)", () => {
    // The other reading of the 0.2.16 run: tokens in the text and an empty cites list. Both kinds of failure now show.
    const sentence = check("Both agreed [@p01] [@P2].", [{ paper: "p01", quotes: ["prospective cohort"] }]);
    expect(codes(sentence)).toEqual(["no-quote"]);
    expect(sentence.text).toBe("Both agreed [@PAPER-A] [@PAPER-B].");
    expect(sentence.cites).toEqual([
      { paperId: "PAPER-A", quotes: [expect.objectContaining({ found: true })] }, { paperId: "PAPER-B", quotes: [] },
    ]);
    const none = check("A cohort followed 4,812 adults [@p01].", []);
    expect(codes(none)).toEqual(["no-quote"]);
    expect(none.cites).toEqual([{ paperId: "PAPER-A", quotes: [] }]);
  });

  it("places a cite whose token Claude left out of the text at the end of the sentence, and checks it (M80)", () => {
    // One reading of a real review in which every citation was dropped: cites with quotes, but no token in the text.
    const sentence = check("Each SD higher troponin was associated with heart failure (HR 1.32, 95% CI 1.10-1.58).", [
      { paper: "p01", quotes: ["Each SD higher troponin was associated with heart\nfailure (HR 1.32, 95% CI 1.10-1.58)"] },
    ]);
    expect(sentence.issues).toEqual([]);
    expect(sentence.text).toBe("Each SD higher troponin was associated with heart failure (HR 1.32, 95% CI 1.10-1.58) [@PAPER-A].");
    expect(sentence.cites).toEqual([{ paperId: "PAPER-A", quotes: [expect.objectContaining({ pageNumber: 2, found: true })] }]);

    const two = check("Both designs found it", [
      { paper: "p01", quotes: ["prospective cohort"] }, { paper: "p02", quotes: ["NT-proBNP predicted death"] }, { paper: "p01", quotes: ["incident heart failure"] },
    ]);
    expect(two.text).toBe("Both designs found it [@PAPER-A] [@PAPER-B]");
    expect(two.cites.map(({ paperId, quotes }) => [paperId, quotes.length])).toEqual([["PAPER-A", 2], ["PAPER-B", 1]]);
    expect(two.issues).toEqual([]);

    // A left-out cite for a study that was not sent is still flagged.
    expect(codes(check("A cohort agreed.", [{ paper: "p09", quotes: ["anything"] }]))).toEqual(["unknown-paper"]);
  });

  it("pairs each token with a cite of the same study, whatever the cites' order (M80)", () => {
    const sentence = check("The registry [@p02] and the cohort [@p01] agreed.", [
      { paper: "p01", quotes: ["prospective cohort"] }, { paper: "p02", quotes: ["NT-proBNP predicted death"] },
    ]);
    expect(sentence.issues).toEqual([]);
    expect(sentence.text).toBe("The registry [@PAPER-B] and the cohort [@PAPER-A] agreed.");
    expect(sentence.cites.map(({ paperId }) => paperId)).toEqual(["PAPER-B", "PAPER-A"]);
  });

  it("ignores the digits of a real paper id in a token when checking numbers", () => {
    const ulids = new Map([["p01", reviewSource({ paperId: "01JFZ8K2R5M3N4P6Q7S8T9V0W1", design: "Prospective cohort study",
      pages: evidencePages(cohortPages), abstract: null, values: [] })]]);
    const sentence = verifyReviewSentence({ text: "Troponin was associated with heart failure [@p01].", cites: [
      { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure"] },
    ] }, ulids);
    expect(sentence.text).toBe("Troponin was associated with heart failure [@01JFZ8K2R5M3N4P6Q7S8T9V0W1].");
    expect(sentence.issues).toEqual([]);
    // Checked again as stored, with the real id in the token.
    expect(verifyReviewSentence({ text: "Troponin was associated with heart failure [@p01] in 2 groups.", cites: [
      { paper: "p01", quotes: ["Each SD higher troponin was associated with heart failure"] },
    ] }, ulids).issues.map(({ code }) => code)).toEqual(["number-not-found"]);
  });
});
