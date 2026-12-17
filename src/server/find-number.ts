import { citekey, numeral, sourceNumbers } from "./verify-draft";

/** Join digits grouped with spaces, such as "363 494". A code such as "ICD-9 585" is two numbers. */
const groupedDigits = /(?<![\p{L}\p{N}.,-])\d{1,3}(?:[   ]\d{3})+(?![\p{N}])/gu;
export const ungrouped = (text: string) =>
  text.replace(groupedDigits, (number) => number.replace(/[   ]/gu, ""));

const blank = (found: string) => "_".repeat(found.length);

/** Numbers stated in a text, with their positions. Those that name a group, model, page, or the usual 95% interval are left out. */
export function statedNumbers(text: string) {
  const numbers: { value: string; start: number; end: number }[] = [];
  const add = (found: string, start: number, value = found) => {
    numbers.push({ value: value.replace(/[,   ]/gu, "").toLowerCase(), start, end: start + found.length });
    return blank(found);
  };
  text.replace(/−/gu, "-").replace(citekey, blank).replace(/\]\(https?:\/\/[^)]*\)/giu, blank)
    .replace(/\b\d+(?:st|nd|rd|th)\b/giu, blank).replace(/(?<![\d.])95\s?%/gu, blank)
    .replace(/\bet al\.?,? \(?\d{4}\b/giu, blank)
    .replace(/\b(?:models?|tertiles?|quartiles?|quintiles?|phase|stage|grade|type|tables?|figures?|pages?|pp?\.)\s*\d+\b(?!\.\d)/giu, blank)
    .replace(groupedDigits, (found: string, start: number) => add(found, start))
    .replace(numeral, (found: string, start: number) => add(found, start));
  return numbers.sort((a, b) => a.start - b.start);
}

/**
 * A pattern for a name as the paper may print it: the same letters and digits, in order, as whole words, with a hyphen,
 * space or bracket allowed between letters and digits. "IL-6" matches "IL 6" and "il-6", never "until 6" (M76).
 */
function namePattern(name: string) {
  const parts = name.toLowerCase().replace(/²/gu, "2").match(/\p{L}+|\d+(?:\.\d+)?/gu) ?? [];
  const escaped = parts.map((part) => part.replace(/\./gu, "\\."));
  return new RegExp(`(?<![\\p{L}\\p{N}])${escaped.join("[\\s\\-‐‑–()/]{0,3}")}(?![\\p{L}\\p{N}]|\\.\\d)`, "u");
}
const printedText = (texts: string[]) => texts.join("\n").toLowerCase().replace(/²/gu, "2");

/**
 * Names that carry a number, which is part of the name rather than a figure to quote (M76). Each gives the forms the
 * paper may print it in.
 */
const names: { pattern: RegExp; forms: (match: RegExpExecArray) => string[] }[] = [
  // A word joined to its number: "IL-6", "COVID-19", "m2".
  { pattern: /(?<![\p{L}\p{N}.])\p{L}[\p{L}\p{N}]*[-‐‑]?\d+(?![\p{N}]|[.,]\d)/gu, forms: ([name]) => [name] },
  // An area unit after a slash or "per": "/1.73 m2", "per 1.73 m²".
  { pattern: /(?<=\/\s?|\bper\s)\d+(?:\.\d+)?\s?m[2²](?![\p{L}\p{N}])/giu, forms: ([name]) => [name] },
  // A numbered visit, wave, exam, cycle or round.
  { pattern: /\b(?:visits?|waves?|exams?|examinations?|cycles?|rounds?)\s\d+\b(?!\.\d)/giu, forms: ([name]) => [name] },
  // An acronym with a year, printed either way round: "ABC-DEF 2021", "2021 ABC-DEF".
  {
    pattern: /\b(\p{Lu}[\p{Lu}\p{N}-]*\p{Lu})\s\(?((?:19|20)\d\d)\)?(?![\p{N}])/gu,
    forms: ([, acronym, year]) => [`${acronym} ${year}`, `${year} ${acronym}`],
  },
  {
    pattern: /(?<![\p{N}.])((?:19|20)\d\d)\s(\p{Lu}[\p{Lu}\p{N}-]*\p{Lu})\b/gu,
    forms: ([, year, acronym]) => [`${acronym} ${year}`, `${year} ${acronym}`],
  },
];

/**
 * The numbers a value states only inside names that the source also prints, such as "IL-6" or "visit 3". They are not
 * figures, so they need no quote. A number the value also states anywhere else is not among them, and neither is a
 * number in a name the source does not print.
 */
export function namedNumbers(value: string, texts: string[]) {
  const source = printedText(texts);
  const spans: { start: number; end: number }[] = [];
  for (const { pattern, forms } of names) {
    for (const match of value.matchAll(pattern)) {
      if (forms(match).some((form) => namePattern(form).test(source))) spans.push({ start: match.index, end: match.index + match[0].length });
    }
  }
  const inside = new Map<string, boolean>();
  for (const { value: number, start, end } of statedNumbers(value)) {
    const named = spans.some((span) => start >= span.start && end <= span.end);
    inside.set(number, (inside.get(number) ?? true) && named);
  }
  return new Set([...inside].filter(([, named]) => named).map(([number]) => number));
}

export interface NumberSource { texts: string[]; numbers: Set<number> }
export const numberSource = (texts: string[]): NumberSource => ({
  texts, numbers: new Set(texts.flatMap((text) => [...sourceNumbers(text), ...sourceNumbers(ungrouped(text))]).map(Number)),
});

/** Match the digits with spaces around commas and the decimal point, or also between the digits. */
function digitsPattern(number: string, gaps: boolean) {
  const [whole, decimals] = number.split(".");
  const gap = gaps ? "\\s?" : "";
  const integer = [...whole].map((digit, index) => {
    const left = whole.length - index;
    return (index === 0 ? "" : left % 3 === 0 ? `(?:\\s?,\\s?|${gap})` : gap) + digit;
  }).join("");
  return integer + (decimals ? `\\s?\\.\\s?${[...decimals].join(gap)}` : "");
}

/** A minus sign before a number. PDFs print it apart from its number, or store it as an unreadable character. A hyphen after a number is a range. */
const minusBefore = "(?:[−\\u0000-\\u0008\\u000e-\\u001f]|(?<!\\d\\s?)[-–])\\s{0,2}";
/** The same, where a hyphen after a letter also joins a name such as "IL-6" rather than signing a number. */
const signBefore = "(?:[−\\u0000-\\u0008\\u000e-\\u001f]|(?<!\\d\\s?)(?<!\\p{L})[-–])\\s{0,2}";

const appears = (texts: string[], digits: string, start: string, gaps: boolean) => {
  const pattern = new RegExp(`${start}${digitsPattern(digits, gaps)}(?!\\d|\\.\\d)`, "u");
  return texts.some((text) => pattern.test(text));
};

/**
 * How a number appears in text extracted from a PDF.
 * "spaced" means that a gap splits its digits, as in "2.0 9", so it could also be two numbers.
 * "unsigned" means that a negative number appears only without its minus sign.
 */
export function findNumber({ texts, numbers }: NumberSource, number: string): "found" | "spaced" | "unsigned" | "absent" {
  if (numbers.has(Number(number))) return "found";
  const plain = /^([+-]?)(\d+(?:\.\d+)?)$/.exec(number);
  if (!plain) return "absent";
  const [, sign, digits] = plain;
  const before = sign === "-" ? minusBefore : "(?<![\\d.])";
  if (appears(texts, digits, before, false)) return "found";
  if (digits.length > 2 && appears(texts, digits, before, true)) return "spaced";
  if (sign === "-" && (numbers.has(Number(digits)) || appears(texts, digits, "(?<![\\d.])", false))) return "unsigned";
  return "absent";
}

/**
 * Whether a text written from the source, such as a short form or a comparison, states this number as the source does.
 * "1.5" for a source's "-1.5" turns a negative result into a positive one, so a number without a sign that the source
 * gives with a minus sign must also appear without one in the source's own values. A quote from a PDF can lose a
 * minus sign, so it does not count for that, and this is never used to check a value against the paper itself.
 */
export function statesNumber(source: NumberSource, number: string, values = source.texts) {
  if (findNumber(source, number) !== "found") return false;
  const plain = /^\+?(\d+(?:\.\d+)?)$/.exec(number);
  if (!plain) return true;
  const [, digits] = plain;
  return !appears(source.texts, digits, signBefore, false) ||
    appears(values, digits, `(?<![\\d.])(?<!${signBefore})`, false);
}
