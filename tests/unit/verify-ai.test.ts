import { describe, expect, it } from "vitest";
import { verifyAnswer } from "../../src/server/verify-ai";

const pages = [
  { pageNumber: 1, text: "The study used a retrospective\n  cohort. The estimate was descriptive." },
  { pageNumber: 2, text: "The reported outcome was all-cause mortality." },
];
const codes = (answer: string, source = pages) => verifyAnswer(answer, source).map(({ code }) => code);

describe("AI quote and page verification", () => {
  it("accepts exact quotes with normalized whitespace and uses the nearest following reference", () => {
    expect(verifyAnswer('It used a “retrospective cohort” [p.1] and assessed "all-cause mortality" [p.2].', pages))
      .toEqual([]);
  });

  it("flags a quote on the wrong page and says where it is", () => {
    const answer = 'It used a "retrospective cohort" [p.2].';
    const [issue] = verifyAnswer(answer, pages);
    expect(issue).toMatchObject({ code: "quote-not-found", pageNumber: 2, message: "Quote not found on p.2. It appears on p.1." });
    expect(answer.slice(issue.start, issue.end)).toBe('"retrospective cohort"');
  });

  it("flags a fabricated quote and an unknown page", () => {
    const answer = 'The paper described "a randomized trial" [p.1]. The second result was positive [p.50].';
    expect(verifyAnswer(answer, pages).map((issue) => [issue.code, issue.pageNumber])).toEqual([
      ["quote-not-found", 1],
      ["unknown-page", 50],
    ]);
  });

  it("flags a sentence without a page reference even when a nearby claim has one", () => {
    const answer = "The authors measured mortality [p.2]. The study proves a treatment effect.";
    const [issue] = verifyAnswer(answer, pages);
    expect(issue.code).toBe("missing-reference");
    expect(answer.slice(issue.start, issue.end)).toBe("The study proves a treatment effect.");
  });
});

describe("quotes from typeset PDFs", () => {
  const typeset = [{ pageNumber: 6, text: [
    "we were not able to adjust for pos-\nsible moderate fluctuations of HDL cholesterol, or an increase of the\nstatin dose. 28 The major strength",
    "Coronary artery disease was defined by physician-\nreported CAD. 17,18",
    "separated using a com-\nbined ultracentrifugation – precipitation method ( b -quantification)",
    "The eﬀect was − 0.5 (95% CI, 0.70 – 0.96). HR = 0.82 in 1,250 adults. Rows 5 10 12",
  ].join("\n") }];

  it.each([
    "not able to adjust for possible moderate fluctuations of HDL cholesterol",
    "defined by physician-reported CAD.",
    "a combined ultracentrifugation–precipitation method (b-quantification)",
    "an increase of the statin dose. The major strength",
    "not able to adjust ... an increase of the statin dose",
    "The effect was −0.5 (95% CI, 0.70-0.96)",
    "HR=0.82 in 1,250 adults",
  ])("accepts “%s”", (quote) => {
    expect(codes(`It says "${quote}" [p.6].`, typeset)).toEqual([]);
  });

  it.each([
    "The effect was 0.5", "0.5 (95% CI, 0.70-0.96)", "HR = 0.8", "HR = 0.28", "in 250 adults", "in 1,25 adults", "Rows 510",
    "an increase of the statin dose ... not able to adjust", "able to adjust for moderate fluctuations",
  ])("still catches “%s”", (quote) => {
    expect(codes(`It says "${quote}" [p.6].`, typeset)).toEqual(["quote-not-found"]);
  });

  it("ignores named punctuation and words repeated from the question", () => {
    const answer = 'For "those two", a "<" was printed as "," [p.6].';
    expect(verifyAnswer(answer, typeset, "Which of those two matters?")).toEqual([]);
    expect(verifyAnswer(answer, typeset, "Which matters?").map(({ code }) => code)).toEqual(["quote-not-found"]);
  });

  it("checks a quotation that has no page reference", () => {
    expect(codes('The authors wrote "this treatment cures everyone".', typeset)).toContain("quote-not-found");
    expect(codes('The authors wrote "defined by physician-reported CAD".', typeset)).toEqual(["missing-reference"]);
  });
});

describe("statements that need a page reference", () => {
  it("ignores headings, labels, and lead-ins, and lets a closing reference cover its paragraph", () => {
    expect(codes([
      "# Main limitations", "", "**Some data were incomplete.**", "The paper reports two limits:", "",
      "- Outcomes were narrow. Only mortality was assessed [p.2].", "1. **Design.** It was retrospective [p.1].",
      "", "| Item | Page |", "|---|---|", "| Cohort | [p.1] |",
    ].join("\n"))).toEqual([]);
  });

  it("lets the text beside a table cover its rows", () => {
    const table = "| Group | HR |\n|---|---|\n| A | 0.37 |\n| B | 0.81 |";
    const source = [{ pageNumber: 1, text: "The hazard ratios were 0.37 and 0.81." }];
    expect(codes(`Results by group [p.1]:\n\n${table}`, source)).toEqual([]);
    expect(codes(`Results by group:\n\n${table}\n\nAn unrelated line.`, source)).toEqual(["missing-reference", "missing-reference", "missing-reference"]);
  });

  it("accepts a statement that the paper has no answer", () => {
    expect(codes("The source does not answer this question.")).toEqual([]);
  });

  it("flags an uncited bullet or paragraph and reports its exact position", () => {
    const answer = "# Findings\n\n- Mortality was assessed [p.2].\n- **Cure.** The drug cured everyone.";
    const issues = verifyAnswer(answer, pages);
    expect(issues.map(({ start, end }) => answer.slice(start, end))).toEqual(["**Cure.** The drug cured everyone."]);
  });
});

describe("numbers in an answer", () => {
  const results = [
    { pageNumber: 1, text: "We enrolled 1,250 adults from 2003 to 2009. Twelve were excluded." },
    { pageNumber: 2, text: "The hazard ratio was 1.45 (95% CI, 1.20 to 1.75), and the slope was −0.52. Two groups were formed." },
  ];
  const problems = (answer: string) => verifyAnswer(answer, results).map(({ start, end, message }) => [answer.slice(start, end), message]);

  it("accepts numbers printed on the cited page", () => {
    expect(problems("Mortality was higher (HR 1.45, 95% CI 1.20–1.75) [p.2] among 1250 adults [p.1].")).toEqual([]);
    expect(problems("The slope was -0.52 [p.2], and 12 adults were excluded [p.1].")).toEqual([]);
  });

  it("flags a number that the paper does not contain, at its exact position", () => {
    expect(problems("Mortality was higher (HR 1.54, 95% CI 1.20–1.75) [p.2].")).toEqual([["1.54", "1.54 was not found in the supplied pages."]]);
  });

  it("says where a number is when it is not on the cited page", () => {
    expect(problems("The hazard ratio was 1.45 [p.1].")).toEqual([["1.45", "1.45 was not found on p.1. It appears on p.2."]]);
  });

  it("flags a lost minus sign", () => {
    expect(problems("The slope was −1.45 [p.2].")).toEqual([["−1.45", "−1.45 appears without a minus sign."]]);
  });

  it("accepts a number on any of several pages cited together", () => {
    expect(problems("Among 1,250 adults the hazard ratio was 1.45 [p.1][p.2].")).toEqual([]);
    expect(problems("Among 1,250 adults the hazard ratio was 1.45 [p.1], [p.2].")).toEqual([]);
  });

  it("checks table rows", () => {
    expect(problems("| Model | HR |\n|---|---|\n| Model 12 | 1.45 |\n| Full | 1.99 |\n\nSee the table [p.2].").map(([text]) => text)).toEqual(["1.99"]);
  });

  it("leaves out list numbers, small counts, study years, and quotations, which have their own check", () => {
    expect(problems("12. There are 3 reasons, as in Hu et al. 2024 and Table 14 [p.2].")).toEqual([]);
    expect(codes('It says "a ratio of 7.77" [p.2].', results)).toEqual(["quote-not-found"]);
  });
});
