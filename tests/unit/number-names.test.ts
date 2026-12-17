import { expect, it } from "vitest";
import { quotesChecked } from "../../src/shared/projects";
import { verifySummarySuggestions } from "../../src/server/summary-api";

// M76: a number inside a name that the paper prints is not a figure to quote. Other numbers are checked as before.
const paperPages = [
  { pageNumber: 1, text: "Plasma IL-6 and MMP-2 were measured at visit 3. Rates were indexed per 1.73 m2 using the ABC-DEF 2021 equation." },
  { pageNumber: 2, text: "Of the 5381 participants, 63% had a missing blood sample. Hazard ratio 1.42 (1.10 to 1.83)." },
];
const quote = "Hazard ratio 1.42 (1.10 to 1.83).";
const warningFor = (value: string) => verifySummarySuggestions(
  JSON.stringify({ fields: { exposure: { value, evidence: [{ quote, pageNumber: 2 }] } } }), ["exposure"], paperPages,
).exposure?.warning;

it("does not flag a number that is part of a name the paper prints", () => {
  expect(warningFor("IL-6 and MMP-2 at visit 3, HR 1.42 (1.10 to 1.83)")).toBeUndefined();
  expect(warningFor("Rate in mL/min/1.73 m2 by the ABC-DEF 2021 equation; HR 1.42 (1.10 to 1.83)")).toBeUndefined();
  expect(warningFor("Rate per 1.73 m² by the 2021 ABC-DEF equation; HR 1.42 (1.10 to 1.83)")).toBeUndefined();
});

it("still flags real figures, and names that the paper does not print", () => {
  expect(warningFor("HR 1.42 (1.10 to 1.83); 63% missing")).toBe("63 is on p.2, not in these quotes. Check before confirming.");
  // "IL-9" is not in the paper, so its 9 is checked, and is not printed anywhere.
  expect(warningFor("IL-9, HR 1.42 (1.10 to 1.83)")).toBe("Not found anywhere in the paper: 9. Check before confirming.");
  // The same number stated as a figure elsewhere in the value is still checked.
  expect(warningFor("IL-6 rose 7 fold; HR 1.42 (1.10 to 1.83)")).toBe("Not found anywhere in the paper: 7. Check before confirming.");
  expect(warningFor("IL-6 at 6 months; HR 1.42 (1.10 to 1.83)")).toBe("6 is on p.1, not in these quotes. Check before confirming.");
  // A name counts as printed only as a whole word: "until 9 months" does not print "IL-9".
  const loose = [{ pageNumber: 1, text: "Treated until 9 months, then measured from 2 sites." }, paperPages[1]];
  const looseWarning = (value: string) => verifySummarySuggestions(
    JSON.stringify({ fields: { exposure: { value, evidence: [{ quote, pageNumber: 2 }] } } }), ["exposure"], loose,
  ).exposure?.warning;
  expect(looseWarning("IL-9 levels, HR 1.42 (1.10 to 1.83)")).toBe("9 is on p.1, not in these quotes. Check before confirming.");
  // A year on its own is a figure, not a name.
  expect(warningFor("HR 1.42 (1.10 to 1.83), recruited in 2021")).toBe("2021 is on p.1, not in these quotes. Check before confirming.");
});

it("counts as quotes checked only Claude's value from the PDF with quotes and no warning", () => {
  const field = { text: "HR 1.42", status: "ai_suggested" as const, pageNumber: 2, evidence: [{ quote, pageNumber: 2 }] };
  expect(quotesChecked(field)).toBe(true);
  expect(quotesChecked({ ...field, warning: "63 is on p.2, not in these quotes. Check before confirming." })).toBe(false);
  expect(quotesChecked({ ...field, source: "abstract" })).toBe(false);
  expect(quotesChecked({ ...field, evidence: [] })).toBe(false);
  expect(quotesChecked({ ...field, evidence: undefined })).toBe(false);
  expect(quotesChecked({ ...field, status: "confirmed" })).toBe(false);
});
