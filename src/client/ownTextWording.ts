/**
 * The one wording of the permission for the owner's own Methods and Results, wherever Reader asks for it: after Add
 * from Word (M58), in Claude's block on the page (M57), in Plan a section (M59) and in Edit project.
 */

/** Who the text goes to: Anthropic by name, any other provider as "your AI provider". */
export const providerLabel = (provider: string | null | undefined) => provider === "anthropic" ? "Anthropic" : "your AI provider";

/** The question, word for word. */
export const consentQuestion = (provider: string | null | undefined) =>
  `Claude may read your Methods and Results to help write. They are sent to ${providerLabel(provider)}.`;
