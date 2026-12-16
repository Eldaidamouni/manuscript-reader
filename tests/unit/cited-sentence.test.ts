import { describe, expect, it } from "vitest";
import { citedSentenceAt } from "../../src/client/citedSentence";
import { sentenceAt, splitSentences } from "../../src/shared/sentences";

const papers = [
  { id: "01HZX0000000000000000SMITH", citekey: "smith2020" },
  { id: "01HZX0000000000000000JONES", citekey: "Jones2019" },
  { id: "01HZX00000000000000NOKEY1", citekey: null },
];

const text = [
  "## Introduction",
  "",
  "Heart failure is common. Higher hsTnT was linked to incident heart failure, HR 1.32 (95% CI 1.10-1.58) [@smith2020; @jones2019].",
  "Smith et al. found the same in 4,812 adults [@other2018].",
  "",
  "## Methods",
  "We enrolled adults.",
].join("\n");

const at = (fragment: string, shift = 0) => text.indexOf(fragment) + shift;

describe("the sentence at the cursor", () => {
  it("keeps splitting sentences as the checks do, not at et al.", () => {
    expect(splitSentences("Smith et al. found it. Then more.").map(({ segment }) => segment.trim())).toEqual(["Smith et al. found it.", "Then more."]);
  });

  it("finds the sentence around a place, with its offsets in the text", () => {
    const found = sentenceAt(text, at("hsTnT"));
    expect(found?.text).toBe("Higher hsTnT was linked to incident heart failure, HR 1.32 (95% CI 1.10-1.58) [@smith2020; @jones2019].");
    expect(found && text.slice(found.from, found.to)).toBe(found?.text);
    // The end of a sentence still belongs to it; the next line starts another.
    expect(sentenceAt(text, at("@jones2019].", "@jones2019].".length))?.text).toMatch(/^Higher hsTnT/u);
    expect(sentenceAt(text, at("Smith et al."))?.text).toBe("Smith et al. found the same in 4,812 adults [@other2018].");
  });

  it("gives nothing on a heading or a blank line, and does not join a heading to the paragraph under it", () => {
    expect(sentenceAt(text, at("Introduction"))).toBeNull();
    expect(sentenceAt(text, at("## Methods") - 1)).toBeNull();
    expect(sentenceAt(text, at("We enrolled"))?.text).toBe("We enrolled adults.");
    expect(sentenceAt("", 0)).toBeNull();
  });

  it("offers a sentence only when it cites a paper, and names the project papers it cites", () => {
    const cited = citedSentenceAt(text, at("hsTnT"), papers);
    expect(cited).toMatchObject({ keys: ["smith2020", "jones2019"], sourcePaperIds: ["01HZX0000000000000000SMITH", "01HZX0000000000000000JONES"] });
    expect(cited?.sentence).toMatch(/^Higher hsTnT.*\]\.$/u);
    // A key that is no paper of the project is kept as a key but sends no paper.
    expect(citedSentenceAt(text, at("Smith et al."), papers)).toMatchObject({ keys: ["other2018"], sourcePaperIds: [] });
    expect(citedSentenceAt(text, at("Heart failure is common"), papers)).toBeNull();
    expect(citedSentenceAt(text, at("We enrolled"), papers)).toBeNull();
    expect(citedSentenceAt(text, at("Introduction"), papers)).toBeNull();
  });

  it("ignores an e-mail address and inline code, and names each paper once", () => {
    const mail = "Write to ann@example.org about `@smith2020` first.";
    expect(citedSentenceAt(mail, 3, papers)).toBeNull();
    const twice = "Risk rose [@smith2020] and rose again [@SMITH2020; @jones2019].";
    expect(citedSentenceAt(twice, 2, papers)?.sourcePaperIds).toEqual(["01HZX0000000000000000SMITH", "01HZX0000000000000000JONES"]);
  });
});
