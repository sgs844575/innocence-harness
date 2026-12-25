export const SIDEBAR_WIDTH = 264;
export const DOCK_WIDTH = 340;
export const CHAT_MIN_WIDTH = 480;
export const TITLEBAR_INLINE_TOOLS_MIN = 1100;

/** 264 + 340 + 480 = 1084；视口不超过该值改用右侧抽屉。 */
export function isDockDrawer(viewportWidth: number): boolean {
  return viewportWidth <= SIDEBAR_WIDTH + DOCK_WIDTH + CHAT_MIN_WIDTH;
}
