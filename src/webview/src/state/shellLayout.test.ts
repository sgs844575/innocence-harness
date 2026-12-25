import { describe, expect, it } from "vitest";
import {
  CHAT_MIN_WIDTH,
  DOCK_WIDTH,
  isDockDrawer,
  SIDEBAR_WIDTH,
  TITLEBAR_INLINE_TOOLS_MIN,
} from "./shellLayout";

describe("shellLayout", () => {
  it("keeps the signed-off shell dimensions in one place", () => {
    expect(SIDEBAR_WIDTH).toBe(264);
    expect(DOCK_WIDTH).toBe(340);
    expect(CHAT_MIN_WIDTH).toBe(480);
    expect(TITLEBAR_INLINE_TOOLS_MIN).toBe(1100);
    expect(SIDEBAR_WIDTH + DOCK_WIDTH + CHAT_MIN_WIDTH).toBe(1084);
  });

  it.each([
    [800, true],
    [1083, true],
    [1084, true],
    [1085, false],
    [1280, false],
  ])("uses the drawer for viewport width %i", (width, expected) => {
    expect(isDockDrawer(width)).toBe(expected);
  });
});
