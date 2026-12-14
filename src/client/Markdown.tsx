import { Fragment, type ReactNode } from "react";

type Range = { start: number; end: number };
type Block = { kind: string; first?: number; lines: (Range & { depth?: number; cells?: Range[] })[] };
type RenderText = (start: number, end: number) => ReactNode;

function tableCells(text: string, start: number, end: number): Range[] {
  const cells: Range[] = [];
  let from = start + (/^\s*\|/.exec(text.slice(start, end))?.[0].length ?? 0);
  const last = end - (/\|\s*$/.exec(text.slice(from, end))?.[0].length ?? 0);
  for (let index = from; index <= last; index += 1) {
    if (index < last && (text[index] !== "|" || text[index - 1] === "\\")) continue;
    const value = text.slice(from, index);
    const lead = value.length - value.trimStart().length;
    cells.push({ start: from + lead, end: Math.max(from + lead, from + value.trimEnd().length) });
    from = index + 1;
  }
  return cells;
}

const isTableRule = (line: string | undefined) => !!line && /^\s*\|?\s*:?-+:?\s*(?:\|\s*:?-+:?\s*)*\|?\s*$/.test(line) && line.includes("|");

/** Split Markdown into blocks whose ranges point into the original text. */
export function markdownBlocks(text: string): Block[] {
  const blocks: Block[] = [];
  const lines = text.split("\n");
  let offset = 0;
  let open = null as Block | null;
  let fenced = false;
  let lineNumber = 0;
  const add = (kind: string, line: Block["lines"][number], join: boolean) => {
    if (!join || open?.kind !== kind) {
      open = { kind, lines: [], first: kind === "ol" ? Number(/\d+/.exec(lines[lineNumber])?.[0]) : undefined };
      blocks.push(open);
    }
    open.lines.push(line);
  };

  for (const [index, line] of lines.entries()) {
    lineNumber = index;
    const start = offset;
    const end = start + line.trimEnd().length;
    offset += line.length + 1;
    if (/^\s*```/.test(line)) {
      fenced = !fenced;
      open = null;
      continue;
    }
    if (fenced) {
      add("code", { start, end: start + line.length }, true);
      continue;
    }
    if (!line.trim()) {
      // A blank line ends a paragraph. Items on both sides of one still belong to the same list.
      if (open?.kind !== "ul" && open?.kind !== "ol") open = null;
      continue;
    }
    const heading = /^\s{0,3}(#{1,6})\s+/.exec(line);
    const item = /^(\s*)([-*+•]|\d{1,3}[.)])\s+/.exec(line);
    const quote = /^\s*>\s?/.exec(line);
    if (heading) add(`h${heading[1].length}`, { start: start + heading[0].length, end }, false);
    else if (/^\s*([-*_])(?:\s*\1){2,}\s*$/.test(line)) add("hr", { start, end }, false);
    else if (item) {
      const depth = Math.min(2, Math.floor(item[1].replaceAll("\t", "  ").length / 2));
      const kind = /\d/.test(item[2]) ? "ol" : "ul";
      // A nested item of the other kind stays in its parent's list.
      add(depth && (open?.kind === "ul" || open?.kind === "ol") ? open.kind : kind, { start: start + item[0].length, end, depth }, true);
    } else if (quote) add("quote", { start: start + quote[0].length, end }, true);
    else if (line.includes("|") && (isTableRule(lines[index + 1]) || open?.kind === "table")) {
      if (!isTableRule(line)) add("table", { start, end, cells: tableCells(text, start, end) }, true);
    } else add("p", { start: start + line.length - line.trimStart().length, end }, true);
  }
  return blocks;
}

const inline = /(\*\*|__)(?=\S)((?:(?!\1).)+?\S|\S)\1|(?<![\p{L}\p{N}*])(\*)(?=[^\s*])([^*\n]*[^\s*])\*(?![\p{L}\p{N}*])|`([^`\n]+)`/gu;

function renderInline(text: string, start: number, end: number, renderText: RenderText): ReactNode {
  const parts: ReactNode[] = [];
  let position = start;
  for (const match of text.slice(start, end).matchAll(inline)) {
    const from = start + match.index;
    const to = from + match[0].length;
    if (from > position) parts.push(<Fragment key={position}>{renderText(position, from)}</Fragment>);
    if (match[1]) parts.push(<strong key={from}>{renderInline(text, from + 2, to - 2, renderText)}</strong>);
    else if (match[3]) parts.push(<em key={from}>{renderText(from + 1, to - 1)}</em>);
    else parts.push(<code key={from}>{renderText(from + 1, to - 1)}</code>);
    position = to;
  }
  if (position < end) parts.push(<Fragment key={position}>{renderText(position, end)}</Fragment>);
  return parts;
}

/**
 * Show the Markdown that answers and notes use. It creates only plain elements, never raw HTML or links,
 * and gives each run of text its original position so callers can mark passages.
 */
export default function Markdown({ text, className = "", renderText = (start, end) => text.slice(start, end) }: {
  text: string;
  className?: string;
  renderText?: RenderText;
}) {
  const content = ({ start, end }: Range) => renderInline(text, start, end, renderText);
  return (
    <div className={`markdown ${className}`} dir="auto">
      {markdownBlocks(text).map(({ kind, lines, first }) => {
        const key = lines[0].start;
        const stacked = lines.map((line, index) => <Fragment key={line.start}>{index > 0 && <br />}{content(line)}</Fragment>);
        if (kind === "ul" || kind === "ol") {
          const List = kind;
          return <List key={key} dir="auto" {...(first && first > 1 ? { start: first } : {})}>{lines.map((line) => <li key={line.start} data-depth={line.depth || undefined}>{content(line)}</li>)}</List>;
        }
        if (kind === "table") {
          const [head, ...rows] = lines;
          return (
            <div className="markdown-table" key={key}><table dir="auto">
              <thead><tr>{head.cells?.map((cell) => <th key={cell.start}>{content(cell)}</th>)}</tr></thead>
              <tbody>{rows.map((row) => <tr key={row.start}>{row.cells?.map((cell) => <td key={cell.start}>{content(cell)}</td>)}</tr>)}</tbody>
            </table></div>
          );
        }
        if (kind === "code") return <pre key={key}>{lines.map((line) => text.slice(line.start, line.end)).join("\n")}</pre>;
        if (kind === "quote") return <blockquote key={key}>{stacked}</blockquote>;
        if (kind === "hr") return <hr key={key} />;
        if (kind === "h1" || kind === "h2") return <h4 key={key} dir="auto">{stacked}</h4>;
        if (kind.startsWith("h")) return <h5 key={key} dir="auto">{stacked}</h5>;
        return <p key={key} dir="auto">{stacked}</p>;
      })}
    </div>
  );
}
