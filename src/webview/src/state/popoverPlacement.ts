/** 胶囊浮层定位：上方 4px、水平居中、四边收进视口，空间不足时不翻转。 */
export function placePopAbove(
  t: { left: number; top: number; width: number; height: number },
  s: { width: number; height: number },
  v: { width: number; height: number },
  edge: number,
  offset: number,
): { left: number; top: number } {
  const maxLeft = Math.max(edge, v.width - edge - s.width);
  const maxTop = Math.max(edge, v.height - edge - s.height);
  const left = Math.max(edge, Math.min(t.left + t.width / 2 - s.width / 2, maxLeft));
  const top = Math.max(edge, Math.min(t.top - offset - s.height, maxTop));
  return { left: Math.round(left), top: Math.round(top) };
}
