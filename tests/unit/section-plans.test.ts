import { ulid } from "ulid";
import { describe, expect, it } from "vitest";
import { comparisonLine, editsOf, moveItem, nextItem, usesLine } from "../../src/client/sectionPlans";
import type { PlanItem } from "../../src/shared/manuscript-plan";

const jones = { id: ulid(), authors: ["Jones, Ann"], year: 2020 };
const lee = { id: ulid(), authors: ["Bo Lee", "Cy Park"], year: 2019 };
const park = { id: ulid(), authors: [], year: null };
const item = (says: string, extra: Partial<PlanItem> = {}): PlanItem => ({
  id: ulid(), says, unitIds: [ulid()], comparisons: [], included: true, written: false, ...extra,
});

describe("a section's plan on the page", () => {
  it("writes next the first ticked paragraph not yet written and not already waiting in the page", () => {
    const items = [item("One", { written: true }), item("Two", { included: false }), item("Three"), item("Four")];
    expect(nextItem(items, new Set())?.says).toBe("Three");
    expect(nextItem(items, new Set([items[2].id]))?.says).toBe("Four");
    expect(nextItem(items, new Set([items[2].id, items[3].id]))).toBeUndefined();
  });

  it("moves a paragraph up, down, or to where it was dropped, and keeps the others in order", () => {
    expect(moveItem(["a", "b", "c", "d"], 0, 2)).toEqual(["b", "c", "a", "d"]);
    expect(moveItem(["a", "b", "c", "d"], 3, 0)).toEqual(["d", "a", "b", "c"]);
    expect(moveItem(["a", "b", "c"], 0, -1)).toEqual(["a", "b", "c"]);
    expect(moveItem(["a", "b", "c"], 2, 3)).toEqual(["a", "b", "c"]);
  });

  it("says how your result compares with each paper, in plain words", () => {
    expect(comparisonLine([
      { paperId: jones.id, relation: "consistent", detail: "" },
      { paperId: lee.id, relation: "differs", detail: "older patients" },
    ], [jones, lee])).toBe("Consistent with Jones 2020; differs from Lee and Park 2019, older patients");
    expect(comparisonLine([{ paperId: park.id, relation: "differs", detail: "" }, { paperId: ulid(), relation: "consistent", detail: "" }], [park]))
      .toBe("Differs from a paper with no authors; consistent with a paper no longer in the project");
    expect(comparisonLine([], [jones])).toBe("");
  });

  it("names the notes and abstracts a paragraph uses", () => {
    const notes = [{ id: ulid(), paperId: jones.id }, { id: ulid(), paperId: jones.id }];
    expect(usesLine([notes[0].id, notes[1].id, "abstract:" + lee.id, "summary:" + jones.id], notes, [jones, lee]))
      .toBe("Uses 2 notes on Jones 2020, the abstract of Lee and Park 2019 and confirmed values of Jones 2020");
    expect(usesLine([notes[0].id], notes, [jones])).toBe("Uses your note on Jones 2020");
    expect(usesLine([ulid()], notes, [jones])).toBe("Uses a note no longer in the project");
  });

  it("sends only the order and the ticks, never the text", () => {
    const items = [item("One", { included: false }), item("Two", { written: true })];
    expect(editsOf(items)).toEqual([
      { id: items[0].id, included: false, written: false },
      { id: items[1].id, included: true, written: true },
    ]);
  });
});
