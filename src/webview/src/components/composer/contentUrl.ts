/** 内容协议直显 URL（键形态已在主进程校验）。 */
export function contentUrl(key: string): string {
  return `innocenceharness-content://obj/${key}`;
}
