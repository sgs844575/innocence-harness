# plugin-mcp — 扩展服务客户端

按声明接入 stdio、HTTP、SSE 和 WebSocket 服务。握手完成后校验工具清单，按 `mcp__<server>__<tool>` 注册工具，保留原有审批和资源标识。单个服务失败时，其余服务仍可用。

## 公开 API

| 导出 | 说明 |
|---|---|
| `createMcpPlugin(options)` | 构造内核原生插件（name `mcp`，`apply(ctx)`）；`options.servers 和可选的 options.connectionScope` |
| `StdioJsonRpcClient` | stdio JSON-RPC 客户端：`start / request / notify / dispose / stop`，getter `isExited / pid` |
| `StdioServerOptions` | `{ command, args?, env?, cwd? }`（env 与 process.env 合并） |

## 使用

项目配置（`.innocence/config.json`，由宿主组合根读取后注入）：

```json
{
  "mcpServers": {
    "example": { "command": "npx", "args": ["-y", "some-mcp-server"] }
  }
}
```

正式会话经分发目录动态装配。宿主注入每次装配的连接范围、身份核对、状态通知及交互端口。项目声明覆盖用户同名声明，显式停用也生效。未提供连接范围的独立调用者单独持有并释放连接池。

## 关键行为与约束

- 只有配置来源、权限边界、实际目录、环境、授权和有效配置一致时才共享传输。每个会话各自登记工具和核实调用身份。已登记名称在本次会话内仍归原组，其他组无法借同名工具继承许可。
- 瞬时断线后依次等待 1、2、4、8、16 秒，耗尽后等待手动重试。配置、协议或授权错误不会自动重试。连接恢复或清单变化先撤下旧工具，再按完整分页结果更新。不会重放工具调用。
- 仅支持能确认发起者、可映射到原会话单选题的反向请求。取消后无法核实归属时，本代连接后续反向请求按保守策略拒绝。授权、回答与协议响应只交给有效的原请求。
- 诊断使用受限原因，禁止引入原始错误、地址、凭据和回答。服务返回的工具正文仍需按外部数据对待。
- 最后一位使用者离开后撤销等待、关闭传输，回收本地服务。支持作业对象的平台使用独立作业，无法建立作业时停止启动。其他平台使用独立进程组。标准错误流持续排空。

## 测试

```bash
npx vitest run packages/plugin-mcp
```

`tests/mcp.test.ts` 使用 fixture 服务器（`tests/fixtures/echo-server.mjs`）覆盖握手、工具调用、容错与关停。
