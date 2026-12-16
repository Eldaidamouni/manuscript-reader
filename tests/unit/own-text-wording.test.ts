import { describe, expect, it } from "vitest";
import { consentQuestion, providerLabel } from "../../src/client/ownTextWording";

describe("one wording for the permission (M57, M58)", () => {
  it("names Anthropic, and any other provider as your AI provider", () => {
    expect(consentQuestion("anthropic")).toBe("Claude may read your Methods and Results to help write. They are sent to Anthropic.");
    expect(consentQuestion("openai_compatible")).toBe("Claude may read your Methods and Results to help write. They are sent to your AI provider.");
    expect(providerLabel(null)).toBe("your AI provider");
  });
});
