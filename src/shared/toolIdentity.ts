/** 编号按原值匹配。空串及两端带空白的损坏编号不能降级为无编号的旧调用。 */
export function validToolId(value: unknown): value is string {
  return typeof value === "string" && value.length > 0 && value.trim() === value;
}
