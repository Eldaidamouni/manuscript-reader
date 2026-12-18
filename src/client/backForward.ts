/** Where the window is in its history. The browser does not say, so each step Reader adds carries its number. */
export type HistorySpot = { index: number; last: number };

/** A new step: anything ahead of it is gone. */
export const stepped = ({ index }: HistorySpot): HistorySpot => ({ index: index + 1, last: index + 1 });

/** Back or Forward arrived at a step Reader numbered. A step without a number is the window's first. */
export const arrived = ({ last }: HistorySpot, index: unknown): HistorySpot => {
  const at = typeof index === "number" && Number.isInteger(index) && index >= 0 ? index : 0;
  return { index: at, last: Math.max(last, at) };
};

/**
 * The spot when the page loads. A reload, or Back from another page, keeps the step's number.
 * A new page opened in this window comes after the step that was shown before it.
 * `entries` is the window's history length: the app keeps its saved spot between launches, but a new window has one step.
 */
export function loaded(index: unknown, saved: HistorySpot | null, entries: number): HistorySpot {
  const most = Math.max(entries - 1, 0);
  if (typeof index === "number" && Number.isInteger(index) && index >= 0) {
    return { index, last: Math.max(Math.min(saved?.last ?? index, most), index) };
  }
  return saved && most > 0 ? { index: Math.min(saved.index + 1, most), last: Math.min(saved.index + 1, most) } : { index: 0, last: 0 };
}

export const canGoBack = ({ index }: HistorySpot) => index > 0;
export const canGoForward = ({ index, last }: HistorySpot) => index < last;

export type Direction = "back" | "forward";
/** One movement of the wheel or trackpad. `blocked` means something under the pointer can still scroll that way. */
export type WheelStep = { deltaX: number; deltaY: number; time: number; blocked: boolean };

/**
 * Two fingers moved sideways on the trackpad far enough: Back when they move right, Forward when they move left.
 * A gesture ends when the wheel is quiet, and it moves at most one step, so the glide after lifting the fingers adds nothing.
 */
export function swipeTracker({ distance = 120, quiet = 250 } = {}) {
  let lastTime = -Infinity;
  let x = 0;
  let y = 0;
  let done = false;
  return ({ deltaX, deltaY, time, blocked }: WheelStep): Direction | null => {
    if (time - lastTime > quiet) {
      x = 0;
      y = 0;
      done = false;
    }
    lastTime = time;
    if (done) return null;
    // Scrolling something sideways, or up and down, is not a swipe for the rest of the gesture.
    if (blocked) {
      done = true;
      return null;
    }
    x += deltaX;
    y += deltaY;
    if (Math.abs(y) > 30 && Math.abs(y) > Math.abs(x)) {
      done = true;
      return null;
    }
    if (Math.abs(x) < distance || Math.abs(x) < 3 * Math.abs(y)) return null;
    done = true;
    return x < 0 ? "back" : "forward";
  };
}
