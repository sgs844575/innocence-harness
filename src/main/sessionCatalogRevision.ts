// 会话构建会读取已安装插件和子代理预设。成功提交配置后，下次发送重新解析这两类能力。
let revision = 0;

export function sessionCatalogKey(): string {
  return String(revision);
}

export function refreshSessionCatalog(): void {
  revision += 1;
}
