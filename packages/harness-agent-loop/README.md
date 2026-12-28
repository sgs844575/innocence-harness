# harness-agent-loop

`@innocenceharness/harness-agent-loop` 是可替换的会话循环脊柱包。`createRunLoop` 将工具、权限、提供方、历史、事件与压缩依赖绑定为 `RunLoopFunction`，`runLoop` 提供同一套直接执行入口。包本身不依赖 Electron、React 或 DOM。

## 作用

- 流式消费模型步，按顺序为每个工具调用执行参数校验、权限判定与工具执行。
- 同轮只读与委派调用可重叠，写类调用独占；结果按调用序写回历史。
- 将完整工具参数保留在历史、事件、权限请求与审计面。
- 处理停止、超时、工具失败、上下文压缩与附件解析。
- 通过 `createAgentLoopPlugin` 在会话内核中发布 `loop` 服务。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `runLoop` / `LoopOptions` | 直接执行入口；选项含 `permissionOrigin?: PermissionOrigin` |
| `createRunLoop` / `RunLoopFunction` | 绑定会话级依赖；每次运行接收 `LoopRunOptions` |
| `LoopRunOptions` | 每次运行的 `signal`、`scope`、`permissionOrigin` 与超时覆盖 |
| `LoopResult` | 轮数、最终正文、中止状态、模型步元数据、用量与完成原因 |
| `createAgentLoopPlugin` / `LoopDeps` | 动态装配入口与会话级依赖 |

## G-04 契约

- 运行时通过 `LoopRunOptions.permissionOrigin` 或直接 `LoopOptions.permissionOrigin` 提供实际发起者；`createRunLoop` 原样转发。
- 每个权限请求携带可选 `origin`，对应 `permission` 事件携带同名可选字段。未提供时不生成该字段，旧宿主与旧事件保持原语义。
- 每次工具调用、权限请求、`permission` 事件和结果共用执行编号 `invocationId`，可区分同一步内重复的模型调用编号。主会话历史保留执行编号用于回放。子代理历史和发给模型的消息不附加此编号。
- 权限事件中的 `resolution` 保留引擎给出的 `source` / `reasonCode`；循环不推断项目或插件来源。
- 循环把每次运行的实际 `signal` 作为第三个参数传给 `PermissionEngine.resolveWithDenialNote`。主会话、子代理与直接 `runLoop` 使用同一路径；中止后不再发出新询问，已中止的答复不授权、不审计、不发权限事件，对应工具结果标记为中止。
- 循环调用 `PermissionEngine.resolveWithDenialNote(request, toolMeta, signal?)`，将非空拒绝附注原样放入本轮对应工具结果的英文说明中。附注不进入权限事件、工具调用事件、子代理结果事件、审计、最近拒绝环或后续调用。
- 拒绝结果使用 `Permission denied: <reasonCode>`；没有阶段码时回落 `via`。工具未执行。
- 计划批准由计划插件监听 `via === "ask"` 的权限事件驱动；循环本身不代替用户批准计划。

## 使用

```ts
import { createRunLoop } from "@innocenceharness/harness-agent-loop";

const run = createRunLoop(deps);
const runController = new AbortController();
await run(input, {
  signal: runController.signal,
  scope: { sessionId: "sess-1", routeId: "route-1" },
  permissionOrigin: { kind: "subagent", childId: "child-1" },
});
```

## 测试

```bash
npx vitest run packages/harness-agent-loop
```

`tests/` 覆盖模型与工具顺序、同轮并发、执行作用域、停止/超时、参数完整性、遥测边界，以及 G-04 的来源透传、拒绝附注隔离和计划 A/B 分别审批。
