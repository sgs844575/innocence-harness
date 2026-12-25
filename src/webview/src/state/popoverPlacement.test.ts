import { describe, expect, it } from "vitest";
import { placePopAbove } from "./popoverPlacement";

const trigger = { left: 300, top: 200, width: 40, height: 32 };
const pop = { width: 320, height: 100 };
const viewport = { width: 800, height: 600 };

describe("placePopAbove", () => {
  it("centers horizontally and places the popover four pixels above the trigger", () => {
    expect(placePopAbove(trigger, pop, viewport, 12, 4)).toEqual({ left: 160, top: 96 });
  });

  it("clamps the left and right edges to the viewport margin", () => {
    expect(placePopAbove({ ...trigger, left: 0 }, pop, viewport, 12, 4).left).toBe(12);
    expect(placePopAbove({ ...trigger, left: 760 }, pop, viewport, 12, 4).left).toBe(468);
  });

  it("clamps a popover that would cross the top edge without flipping below", () => {
    expect(placePopAbove({ ...trigger, top: 20 }, pop, viewport, 12, 4)).toEqual({ left: 160, top: 12 });
  });

  it("clamps a popover that would cross the bottom edge", () => {
    expect(placePopAbove({ ...trigger, top: 595 }, pop, viewport, 12, 4).top).toBe(488);
  });

  it("rounds fractional geometry to whole pixels", () => {
    expect(
      placePopAbove(
        { left: 300.4, top: 199.6, width: 40, height: 32 },
        pop,
        viewport,
        12,
        4,
      ),
    ).toEqual({ left: 160, top: 96 });
  });
});
