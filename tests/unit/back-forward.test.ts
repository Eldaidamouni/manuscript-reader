import { describe, expect, it } from "vitest";
import { arrived, canGoBack, canGoForward, loaded, stepped, swipeTracker } from "../../src/client/backForward";

describe("where the window is in its history", () => {
  it("starts with nowhere to go, and a new step drops the steps ahead", () => {
    const start = loaded(undefined, null, 1);
    expect(start).toEqual({ index: 0, last: 0 });
    expect(canGoBack(start) || canGoForward(start)).toBe(false);
    const third = stepped(stepped(start));
    expect(third).toEqual({ index: 2, last: 2 });
    const back = arrived(third, 1);
    expect([canGoBack(back), canGoForward(back)]).toEqual([true, true]);
    expect(stepped(back)).toEqual({ index: 2, last: 2 });
  });

  it("keeps a step's number through a reload, and counts a new page after the one shown", () => {
    expect(loaded(1, { index: 1, last: 3 }, 4)).toEqual({ index: 1, last: 3 });
    expect(loaded(4, null, 5)).toEqual({ index: 4, last: 4 });
    expect(loaded(null, { index: 1, last: 3 }, 5)).toEqual({ index: 2, last: 2 });
  });

  it("starts again in a new window, though the app kept the last window's spot", () => {
    expect(loaded(null, { index: 3, last: 5 }, 1)).toEqual({ index: 0, last: 0 });
    expect(loaded(2, { index: 3, last: 5 }, 3)).toEqual({ index: 2, last: 2 });
    // A step Reader did not number is the window's first.
    expect(arrived({ index: 2, last: 2 }, "two")).toEqual({ index: 0, last: 2 });
  });
});

describe("a sideways swipe", () => {
  const steps = (track: ReturnType<typeof swipeTracker>, deltas: [number, number][], start = 0, blocked = false) =>
    deltas.map(([deltaX, deltaY], index) => track({ deltaX, deltaY, time: start + index * 16, blocked })).filter(Boolean);

  it("goes back when the fingers move right and forward when they move left, once per gesture", () => {
    const track = swipeTracker();
    expect(steps(track, Array.from({ length: 20 }, () => [-30, 0]))).toEqual(["back"]);
    // The glide after the fingers lift belongs to the same gesture.
    expect(steps(track, Array.from({ length: 10 }, () => [-10, 0]), 330)).toEqual([]);
    expect(steps(track, Array.from({ length: 20 }, () => [30, 1]), 2000)).toEqual(["forward"]);
  });

  it("ignores scrolling up and down, short movements, and what scrolls sideways", () => {
    expect(steps(swipeTracker(), Array.from({ length: 30 }, () => [-8, 40]))).toEqual([]);
    expect(steps(swipeTracker(), [[-30, 0], [-30, 0], [-30, 0]])).toEqual([]);
    expect(steps(swipeTracker(), Array.from({ length: 20 }, () => [-30, 0]), 0, true)).toEqual([]);
  });
});
