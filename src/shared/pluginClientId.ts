/** 客户端入口用目录名作协议地址。扫描、文件监听和加载使用同一组合法字符。 */
export function isPluginClientId(id: unknown): id is string {
  return typeof id === "string" && /^[a-zA-Z0-9_][a-zA-Z0-9._-]*$/.test(id) && !id.endsWith(".");
}
