import { describe, expect, it } from "vitest";
import { parseModelJson, splitSentences } from "../../src/server/model-text";
import { verifyPubmedSummary } from "../../src/server/verify-pubmed";
import { verifyProjectAnswer } from "../../src/server/verify-draft";

describe("model replies", () => {
  it.each([
    '{"fields":{"a":1}}',
    '```json\n{"fields":{"a":1}}\n```',
    '```json\n{"fields":{"a":1}}\n```\n\nI left out two fields:\n- **Relevance:** no {context}.',
    'Here is the result: {"fields":{"a":1}} Let me know.',
  ])("reads JSON from %j", (reply) => {
    expect(parseModelJson(reply)).toEqual({ fields: { a: 1 } });
  });
  it.each(["No JSON here.", "", '{"fields": {"a": 1', '"text"'])("rejects %j", (reply) => {
    expect(() => parseModelJson(reply)).toThrow();
  });
  it("does not end a sentence at an abbreviation", () => {
    expect(splitSentences("Silbernagel et al. (2013) compared high vs. low HDL. It mattered.").map(({ segment }) => segment.trim()))
      .toEqual(["Silbernagel et al. (2013) compared high vs. low HDL.", "It mattered."]);
    expect(verifyProjectAnswer("Silbernagel et al. (2013) found a link [note:n1].", ["n1"])).toEqual([]);
  });
  it("keeps bullets in an abstract summary and still removes unknown PMIDs", () => {
    expect(verifyPubmedSummary("Intro [PMID:1].\n\n- **One** held [PMID:1].\n- Two was invented [PMID:9].\n- Three had none.", ["1"]))
      .toEqual({ text: "Intro [PMID:1].\n\n- **One** held [PMID:1].", omitted: 2 });
  });
});
