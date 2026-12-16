import type { Page } from "@playwright/test";

/**
 * Each row of the Checks list as its quoted sentence followed by its warnings, without the buttons beside them
 * ("I checked this", "About my study"; M56).
 */
export const checkRows = (page: Page) => page.getByRole("list", { name: "Manuscript checks" }).getByRole("listitem").evaluateAll((items) =>
  items.map((item) => [item.querySelector(".issue-sentence"), ...item.querySelectorAll(".issue-message")].map((part) => part?.textContent ?? "").join(" ")));
