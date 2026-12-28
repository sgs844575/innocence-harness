# harness-electron — Electron 宿主的 Agent 运行时适配层

`@innocenceharness/harness-electron` 是 AgentSession 会话（本包自带，见 session.ts）与 Electron 宿主之间的运行时胶水：
按聊天路由（`routeCacheKey(sessionId, routeId)`）持有/重建 `AgentSession`，把 harness 事件翻译为宿主流式 UI 钩子，
并负责设置持久化、Provider 构建、会话转录（JSONL）与 agent 模式回退提示词。
包本身不 import 任何 Electron API——UI 桥全部经注入的 `RuntimeHooks` 端口，因此可在 Node 测试中直接运行。

## 作用

- **HarnessRuntime**：`send(request)` 跑一轮对话（事件转发 + 结束后 `persistTurn` 落盘）；`stop` 中止；
  `dispose/disposeAll` 释放（中止运行 + 释放插件，永不 reject）；`forkRoute` 委托宿主端口实现路由分叉。
- **路由会话缓存**：`RouteSessionCache` 处理构建去重与 dispose/build 竞态（墓碑状态机，dispose 期间落地的新会话就地释放）。
- **设置**：`HarnessSettings`（v3 多平台 profile）、防御性归一化 `mergeSettings`（v1/v2 旧格式自动迁移）、
  内置 12 个平台预设、`resolveActive` 解析当前 Provider+模型（回落 mock）、`listModels` 拉取模型列表。
- **Provider 构建**：已迁宿主组合层（`src/main/harnessGlue.ts`）——本包不再实例化 Provider，会话 provider 一律经 providers 注册表解析。
- **Agent 模式基础提示词**：模式维度由插件注册（AgentsService + PromptFragment），本包仅保留宿主侧基础系统
  提示词 `BUILTIN_FALLBACK_PROMPT`——经 `systemPrompt.setBase` 恒为组装前缀，模式/条件片段叠加其上（英文
  最小身份基线）；设置面 `activeAgentMode`（开放集合，非法/缺失回落 `"default"`）
  与 shared/ipc 镜像测试防漂移。
- **转录**：`encodeTurnV2/V3` + `decodeTranscript`（v2 行与 legacy 快照归入 main 路由；v3 行按 routeId 建路由图）、
  `canonicalizeHistory`（UI 形态 → 规范 harness 形态，未知合法 part 原样保留）。
  `decodeTranscript` 返回的 `mainTurnStarts` 标记折叠后非空主路由轮次在 `history` 中的起点，旧快照只计入偏移。分叉回放可据此区分没有完成记录的连续回复。
  回放时可传 `{ includeUsageOnlyReplies: true }`，在 `history` 中保留只有用量、没有内容的助手轮。默认解码和路由历史不补空消息。
- **模型预设**：本地打包的模型目录数据 + 厂家无关五级回退解析（`resolvePresetMeta` / `modelFromPreset`）。
- **费用估算**：`estimateSessionCost(messages, profiles)` 纯函数，按已结束助手轮记录的 `providerId` + `modelId` 查当前配置单价；不猜测缺失、歧义或已移除的身份，不回落到当前会话模型。单价单位为每百万 token，显式 0 合法，缺价轮次不进入合计；`inputTokens` 已含缓存读。完成记录的 `usageIncomplete` 为 `true` 或标记损坏时，保留各步已知计数并将整轮标为 `unavailable`，无此字段的旧记录沿用原有计价规则。分叉复制或进行中的无完成记录消息不重复计价。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `HarnessRuntime` | 路由会话运行时（`send / stop / dispose / disposeAll / forkRoute`） |
| `RuntimeOptions` / `RuntimeHooks` | 宿主注入面（settings / pluginsForSession / workspaceRootFor / permissionOriginFor / persistDir）与 UI 钩子（onDelta / onTool / onThinking / onCompleted / onError / askPermission / onPermission / log） |
| `PermissionAsk` / `RuntimePermissionEvent` | 审批询问（requestId / call / 可选 workspaceRoot、origin、signal）与按调用编号及执行编号关联的决议回执（via / decision / 可选 source、origin、precheck）。回执不含拒绝附注或 signal。 |
| `AskResponse` / `AskDecision` | 旧字符串应答与 `{ response, note? }` 结构化应答；note 只进入对应拒绝工具结果 |
| `DEFAULT_ROUTE_ID` | 缺省路由 id `"main"` |
| `DEFAULT_SETTINGS` / `mergeSettings` / `resolveActive` / `listModels` / `PROVIDER_PRESETS` | 设置体系 |
| `MOCK_GREETING` / `MOCK_GREETING_EN` / `selectMockGreeting` | 示例模型问候语常量与界面/系统语言选择函数 |
| `BUILTIN_FALLBACK_PROMPT` | 宿主侧基础系统提示词（组装前缀，模式片段叠加其上） |
| `encodeTurnV2` / `encodeTurnV3` / `decodeTranscript` / `canonicalizeHistory` | 转录编解码 |
| `estimateSessionCost` / `SessionCostEstimate` / `TurnCostEstimate` / `ModelPrices` | 按轮完成记录与当前配置估算费用；`priced` / `unpriced` / `unavailable`，合计仅含已计价轮次 |
| `routeCacheKey` | 用冒号分隔会话编号和路由编号。会话编号中的 `%` 和 `:` 分别转义为 `%25` 和 `%3A`，路由编号保留原值 |

## 使用

```ts
import { HarnessRuntime, mergeSettings } from "@innocenceharness/harness-electron";

const runtime = new HarnessRuntime({
  settings: () => currentSettings,          // 执行设置变化在下一轮生效
  persistDir: path.join(userData, "transcripts"),
  workspaceRootFor: (ctx) => resolveRouteRoot(ctx), // 任务路由的 worktree 优先
  pluginsForSession: (ctx) => composePlugins(ctx),  // 宿主组合根决定插件集
  hooks: {
    onDelta: (id, routeId, text) => win.webContents.send("chat:delta", { id, routeId, text }),
    askPermission: async (_sessionId, _messageId, ask) => showPermissionCard(ask), // 审批桥
    onPermission: (_sessionId, _messageId, event) => showPermissionReceipt(event),
    // onTool / onThinking / onCompleted / onError / log …
  },
});

const result = await runtime.send({ sessionId, taskId: "", routeId: "main", text: "帮我看看构建为什么挂了", messageId });
```

实际接线在 `src/main/harnessGlue.ts`（组合根）与 `src/main/ipc.ts`（IPC 通道注册）。

## 关键行为与约束

- `RuntimeSendRequest.signal` 仅取消本次发送。启动前或排队中取消会静默结清，不写转录、不发完成事件。进入运行后只中止本回合，已记录的执行历史保留。当前回合或新请求带有取消信号时，引导请求也按顺序排队，避免与另一回合共享取消范围。常规引导仍可并入当前回合，`stop` 仍只影响正在运行的回合。
- 每次独立发送开始时，都要重新解析路由工作区和工作树隔离状态。执行设置、`configurationKey`、任务编号、实际工作区或隔离状态变化时，运行时先复制历史再释放旧会话。新会话重新判定权限。取消请求后仍在构建的会话由缓存管理，后继请求等构建落定后按自己的上下文重新判断能否复用。
- 仅调整以下顶层显示偏好时，同一路由继续使用已有会话及其授权。主题与字号包括 `themeMode`、`uiFontSize`、`codeFontSize` 和 `terminalFontFamily`。代码显示包括 `codeThemeLight`、`codeThemeDark`、`codeLineNumbers` 和 `codeWordWrap`。消息显示包括 `showThinking`、`showTodos`、`groupExploreTools`、`groupTerminalCommands`、`groupFileChanges` 和 `aggregateResponse`。新增设置、嵌套同名键和语言等其他设置默认参与比较。
- `persistTurn` 跳过任务轮次（taskId 非空，任务侧自行提交 turn-v3 行）；持久化 best-effort，失败仅告警。
- 权限来源：`RuntimeSendRequest.origin` 由宿主显式赋值；缺省为 `main` 并带实际 route/task，绝不按路由名推断。宿主可用 `permissionOriginFor` 补齐后台或具名队友事实。子代理共享父引擎时由实际 `childId` 覆盖来源，询问绑定当前 messageId 与有效 workspaceRoot。
- 工具调用、询问、`RuntimePermissionEvent` 与结果共用可选的 `invocationId`。主会话在本轮内按调用编号和执行编号关联回执。子代理另按所属会话和子代理隔离。预审依据仅经权限通道传递，生命周期工具事件不复制理由和拒绝附注。
- 项目规则：直接注入的 `projectConfig` 规则标记 `source: "project"`；生产组合层以持有实时项目规则集合的单一 project policy wrapper 注册，刷新时替换 wrapper 内部集合，不重建会话、不清空插件规则、会话授权或计划批准态。
- 权限审计：每次判定经 `hooks.log` 输出，raw 参数与用户拒绝附注不达宿主审计面；`onPermission` 只接收决议元数据。可选的 `resolution.precheck` 仅携带分类器决定、来源理由或 `undecided` / `timeout` / `error` 回落原因；只有允许/拒绝会缓存，并保留缓存命中的原理由。缓存键与实际模型主题同源（工具、资源、完整参数、只读性、副作用及拒绝摘要），键序稳定，不含拒绝附注或原始拒绝参数；新增拒绝会触发重新判定。分类器异常与原始错误载荷不进入预审结果或日志。
- 默认使用 `activeProfileId = "__mock__"`、`permissionMode = "ask"`、`activeAgentMode = "default"` 和 `permissionClassifier = false`。预审开关只认字面量 `true`，缺失、旧设置与非法值均关闭。更改开关会在下一轮重建会话，保留持久转录。

## 测试

```bash
npx vitest run packages/harness-electron
```

`tests/`：运行时、设置、转录、agent 模式回退（`agents.test.ts`）、模型预设、IPC 镜像防漂移，以及自举验收替身 `bootstrap.test.ts`
（完整运行时 + 真实文件工具 + shell + 审批门控跑通"读 → 改 → 写 → 验证"）。预审回归使用假判定服务与假提供方，覆盖详细结果、缓存、超时/中止、回落询问、事件投影及同会话开关下一轮生效，不访问外部服务。
