/** Text without Markdown marks, for a short preview. */
export const plainText = (text: string) => text.replace(/^\s*(?:#{1,6}|>|[-*+]|\d+\.)\s+/gm, "").replace(/[*_`]+/g, "").replace(/\s+/g, " ").trim().slice(0, 300);
