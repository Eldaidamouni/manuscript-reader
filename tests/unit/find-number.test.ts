import { expect, it } from "vitest";
import { findNumber, numberSource, ungrouped } from "../../src/server/find-number";
import { numberProblems, suggestionLabel } from "../../src/shared/projects";

it.each([
  // How PDFs of the owner's project print these numbers.
  ["-83", "range, % − 83 to − 28 − 27 to − 10", "found"],
  ["-28", "range, % − 83 to − 28 − 27 to − 10", "found"],
  ["-0.84", "LVEF change \u0002 0.46 (\u0002 0.84 to \u0002 0.08)", "found"],
  ["-30", "knots at - 30%, - 15%, 0%", "found"],
  ["9372", "VA IP 9 , 372 58 (32)", "found"],
  ["35133", "35 , 133 ; 34,017", "found"],
  ["107584", "10 7 ,5 84 and 25,465", "spaced"],
  ["2.09", "current smoking (OR=2.0 9 [1.5 9 , 2.7 4])", "spaced"],
  // Numbers that are really missing, or that mean something else.
  ["2.19", "current smoking (OR=2.0 9 [1.5 9 , 2.7 4])", "absent"],
  ["-0.42", "decrease by 0.42 a year", "unsigned"],
  ["-30", "aged 20 - 30 years", "unsigned"],
  ["45", "P = 0.45 and 145 people and 45.2%", "absent"],
  ["584", "107584 people", "absent"],
  ["12", "in 1 2 groups", "absent"],
])("finds %s in %j: %s", (number, text, expected) => {
  expect(findNumber(numberSource([text]), number)).toBe(expected);
});

it("joins digits grouped with spaces, but not a code and the number after it", () => {
  expect(ungrouped("373 to 363 494 people; ICD-9 585–586; Q1 378")).toBe("373 to 363494 people; ICD-9 585–586; Q1 378");
});

it("names the most serious problem in the table", () => {
  expect(suggestionLabel(undefined)).toBe("Not confirmed");
  expect(suggestionLabel(`${numberProblems.absent}: 4. ${numberProblems.unquoted}: 5.`)).toBe("Number not found");
  expect(suggestionLabel(`${numberProblems.unquoted}: 5.`)).toBe("Not confirmed, quotes incomplete");
  // The page pointer, and the older wording a removed value may still carry.
  expect(suggestionLabel("5 is on p.2, not in these quotes. Check before confirming.")).toBe("Not confirmed, quotes incomplete");
  expect(suggestionLabel("In the paper, but not in the quotes below: 5. Check before confirming.")).toBe("Not confirmed, quotes incomplete");
  expect(suggestionLabel("Claude found no mention of this.")).toBe("Check the paper");
});
