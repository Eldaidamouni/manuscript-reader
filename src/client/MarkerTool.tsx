import { ChevronDown, Highlighter, Strikethrough, Underline } from "lucide-react";
import { useEffect } from "react";
import { highlightColorSchema, markStyleSchema } from "../shared/library";
import type { LibraryHighlight, MarkStyle } from "../shared/library";
import { useMenu } from "./useMenu";

type Color = LibraryHighlight["color"];
export interface Marker { on: boolean; color: Color; style: MarkStyle }

const markerKey = "reader-marker";
export const swatches: Record<Color, string> = { yellow: "#fac63a", green: "#65c07e", blue: "#5ea8ec", pink: "#f270a1" };
/** Darker shades keep a thin line visible on white. */
export const lineColors: Record<Color, string> = { yellow: "#d18f00", green: "#2c9350", blue: "#2676c9", pink: "#d3376f" };
export const markStyles: { style: MarkStyle; label: string; icon: typeof Highlighter }[] = [
  { style: "highlight", label: "Highlight", icon: Highlighter },
  { style: "underline", label: "Underline", icon: Underline },
  { style: "strikethrough", label: "Strikethrough", icon: Strikethrough },
];

/** The last color and style. The mode itself starts off, so opening a paper never marks it by surprise. */
export function readMarker(): Marker {
  try {
    const saved = JSON.parse(localStorage.getItem(markerKey) ?? "{}") as Partial<Marker>;
    return { on: false, color: highlightColorSchema.catch("yellow").parse(saved.color), style: markStyleSchema.catch("highlight").parse(saved.style) };
  } catch {
    return { on: false, color: "yellow", style: "highlight" };
  }
}

export default function MarkerTool({ marker, change, disabled }: { marker: Marker; change: (marker: Marker) => void; disabled: boolean }) {
  const menu = useMenu();
  useEffect(() => localStorage.setItem(markerKey, JSON.stringify({ color: marker.color, style: marker.style })), [marker.color, marker.style]);
  const Icon = markStyles.find(({ style }) => style === marker.style)?.icon ?? Highlighter;
  return (
    <div className="marker-tool" data-on={marker.on}>
      <button type="button" aria-pressed={marker.on} disabled={disabled} aria-label="Highlighter mode"
        title={marker.on ? "Stop marking each selection" : "Mark every selection right away"} onClick={() => change({ ...marker, on: !marker.on })}>
        <Icon size={17} /><i style={{ background: swatches[marker.color] }} />
      </button>
      {/* Colors matter only while marking, so the choice appears with it. */}
      <details ref={menu} hidden={!marker.on}>
        <summary aria-label="Highlighter color and style" title="Color and style"><ChevronDown size={14} /></summary>
        <div className="marker-options">
          <div role="group" aria-label="Color">
            {highlightColorSchema.options.map((color) => (
              <button key={color} type="button" className="reader-swatch" aria-label={`Use ${color}`} title={color} aria-pressed={marker.color === color}
                style={{ background: swatches[color] }} onClick={() => change({ ...marker, color, on: true })} />
            ))}
          </div>
          <div role="group" aria-label="Style">
            {markStyles.map(({ style, label, icon: StyleIcon }) => (
              <button key={style} type="button" aria-pressed={marker.style === style} onClick={() => change({ ...marker, style, on: true })}>
                <StyleIcon size={16} aria-hidden="true" />{label}
              </button>
            ))}
          </div>
          <p>To highlight a figure, hold ⌥ and drag over it.</p>
        </div>
      </details>
    </div>
  );
}
