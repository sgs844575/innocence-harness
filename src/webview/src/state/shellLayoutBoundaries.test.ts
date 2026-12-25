// QA 守卫（AC-21 边界）：抽屉断点 1084/1085 两侧逐宽度判定 + 签收尺寸常量。
import { describe, expect, it } from "vitest";
import { CHAT_MIN_WIDTH, DOCK_WIDTH, SIDEBAR_WIDTH, TITLEBAR_INLINE_TOOLS_MIN, isDockDrawer } from "./shellLayout";

describe("dock drawer breakpoint boundaries", () => {
  it.each([
    [800, true],
    [1024, true],
    [1083, true],
    [1084, true],
    [1085, false],
    [1086, false],
    [1280, false],
    [1440, false],
  ] as const)("treats viewport %i as drawer=%s", (width, expected) => {
    expect(isDockDrawer(width)).toBe(expected);
  });

  it("pins the signed-off shell constants", () => {
    expect(SIDEBAR_WIDTH).toBe(264);
    expect(DOCK_WIDTH).toBe(340);
    expect(CHAT_MIN_WIDTH).toBe(480);
    expect(TITLEBAR_INLINE_TOOLS_MIN).toBe(1100);
    expect(SIDEBAR_WIDTH + DOCK_WIDTH + CHAT_MIN_WIDTH).toBe(1084);
  });
});