import { describe, expect, it } from "vitest";
import { sourceNumbers, verifyDraft, verifyProjectAnswer } from "../../src/server/verify-draft";

const evidence = {
  citekeys: ["gomez2024effect", "hu2024effect-2"],
  texts: ["The 1,234 participants had a median follow-up of 6.5 years.", "The reported estimate was −0.25."],
};

describe("manuscript verification", () => {
  it("accepts assigned citekeys and exact evidence values without counting citekey years", () => {
    expect(verifyDraft("The cohort included 1234 participants over 6.5 years [@gomez2024effect; @hu2024effect-2]. The estimate was -0.25 [@hu2024effect-2].", evidence)).toEqual([]);
  });

  it("flags a citekey outside the assigned notes", () => {
    expect(verifyDraft("Follow-up was 6.5 years [@other2025study].", evidence)).toEqual([
      expect.objectContaining({ code: "unknown-citekey", text: "other2025study" }),
    ]);
  });

  it("flags a missing citation even when the number is available elsewhere", () => {
    expect(verifyDraft("The cohort included 1,234 participants [@gomez2024effect]. Follow-up was 6.5 years.", evidence)).toEqual([
      expect.objectContaining({ code: "missing-citation", text: "Follow-up was 6.5 years." }),
    ]);
  });

  it("flags unsupported numbers, including a sign difference and rounded near-match", () => {
    expect(verifyDraft("The estimate was 0.25 over 6.6 years [@gomez2024effect].", evidence)).toEqual([
      expect.objectContaining({ code: "unsupported-number", text: "0.25" }),
      expect.objectContaining({ code: "unsupported-number", text: "6.6" }),
    ]);
  });

  it("requires project questions to cite a note supplied to the model", () => {
    const note = "01JNBW6VWPXGRAP5W00DW58KGT";
    const unknown = "01JNBW6VWPXGRAP5W00DW58KGA";
    expect(verifyProjectAnswer(`The assigned note describes follow-up [note:${note}].`, [note])).toEqual([]);
    expect(verifyProjectAnswer(`The note shows no effect [note:${unknown}]. A separate sentence claims benefit.`, [note]))
      .toEqual([expect.objectContaining({ code: "unknown-note" }), expect.objectContaining({ code: "missing-note" })]);
  });
});

describe("unlinked references from an uploaded Word file (M58)", () => {
  it("reads no number inside \"[unlinked reference N]\", as with a citekey", () => {
    expect(sourceNumbers("We followed a protocol [unlinked reference 12].")).toEqual([]);
    expect(sourceNumbers("Prior work agrees.[unlinked reference 1-3] Grouped [unlinked reference 3, 4] and 45 (12).")).toEqual(["45", "12"]);
  });
});
