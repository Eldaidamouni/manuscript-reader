import { describe, expect, it } from "vitest";
import { verifyPubmedSummary } from "../../src/server/verify-pubmed";

describe("abstract summary PMID verification", () => {
  it("retains sentences with one or more known trailing PMIDs", () => {
    const answer = "The first abstract reports mortality [PMID:100]. The studies differ [PMID:100] [PMID:200].";
    expect(verifyPubmedSummary(answer, ["100", "200"])).toEqual({ text: answer, omitted: 0 });
  });

  it("removes an entire sentence carrying an unknown citation, including mixed evidence", () => {
    const answer = "One abstract reports mortality [PMID:100]. Fabricated evidence appears [PMID:100] [PMID:999].";
    expect(verifyPubmedSummary(answer, ["100"])).toEqual({
      text: "One abstract reports mortality [PMID:100].",
      omitted: 1,
    });
  });

  it("omits an unreferenced sentence and a sentence whose citation does not trail the claim", () => {
    const answer = "The authors disagree. [PMID:100] The effect was certain. Another abstract used a registry [PMID:100].";
    expect(verifyPubmedSummary(answer, ["100"])).toEqual({
      text: "Another abstract used a registry [PMID:100].",
      omitted: 2,
    });
  });

  it("removes a list whose introduction was removed, because its items lose their meaning", () => {
    const answer = [
      "- Over 57 months, 52 patients died [PMID:100].",
      "- In univariate analysis, troponin was associated with:",
      "  - overall mortality (HR 5.35) [PMID:100]",
      "  - cardiovascular events (HR 5.06) [PMID:100]",
      "- The adjusted HR was 3.05 [PMID:100].",
      "",
      "In unadjusted models, the HRs were:",
      "",
      "- 2.10 for death [PMID:100]",
      "",
      "Another cohort agreed [PMID:100].",
    ].join("\n");
    expect(verifyPubmedSummary(answer, ["100"])).toEqual({
      text: "- Over 57 months, 52 patients died [PMID:100].\n- The adjusted HR was 3.05 [PMID:100].\n\nAnother cohort agreed [PMID:100].",
      omitted: 5,
    });
  });

  it("keeps a list whose introduction has a known citation, and checks its items", () => {
    const answer = "In univariate analysis, the HRs were [PMID:100]:\n- 5.35 for death [PMID:100]\n- 9.99 for stroke [PMID:999]";
    expect(verifyPubmedSummary(answer, ["100"])).toEqual({
      text: "In univariate analysis, the HRs were [PMID:100]:\n- 5.35 for death [PMID:100]",
      omitted: 1,
    });
    expect(verifyPubmedSummary(answer, ["999"])).toEqual({ text: "", omitted: 3 });
  });

  it("joins a bold label to its sentence, and drops a label on its own line without counting it", () => {
    const answer = "**Study design.** A cohort enrolled 476 patients [PMID:100].\n\n**Other evidence**\n\n- **KORONEF cohort.** Mortality was higher [PMID:100].\n- **One** result held [PMID:100].";
    expect(verifyPubmedSummary(answer, ["100"])).toEqual({
      text: "**Study design:** A cohort enrolled 476 patients [PMID:100].\n\n- **KORONEF cohort:** Mortality was higher [PMID:100].\n- **One** result held [PMID:100].",
      omitted: 0,
    });
  });

  it("still counts a bold claim that has no citation", () => {
    expect(verifyPubmedSummary("**The hazard ratio for death was 9.99.** It was a cohort [PMID:100].", ["100"]))
      .toEqual({ text: "It was a cohort [PMID:100].", omitted: 1 });
  });
});
