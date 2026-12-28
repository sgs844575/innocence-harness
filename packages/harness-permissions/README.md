# harness-permissions

`@innocenceharness/harness-permissions` 是权限脊柱包：`PermissionEngine` 负责资源硬校验、规则、计划门控、会话授权、分类器与人工询问，`createPermissionsService` / `createPermissionsPlugin` 负责发布每会话权限服务。本包不依赖宿主、界面或模型 SDK。

## 作用

- 四档权限管线：`auto` / `ask` / `plan` / `full`，保留拒绝优先级与全模式资源硬校验。
- `kind: "plan"` 是计划提交保留资源：计划档必问、任何档不读写会话授权；批准后写操作仍逐次走常规管线。
- 工具规则按注册顺序求值；会话授权以工具名与规范资源键隔离。
- 可选的询问前分类器只在静态管线需要人工时运行，失败或无意见回落询问。
- 每次判定产生审计记录；最近拒绝环有界，供分类器使用。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `PermissionEngine` | `resolve`、`resolveWithDenialNote`、`addRules`、`grantSession`、`setMode`、`approvePlan` |
| `PermissionOrigin` | `{ kind: "main" \| "subagent" \| "teammate" \| "background"; childId?; routeId?; taskId? }` |
| `PermissionRequest` | 工具名、规范资源、完整参数、可选 `origin`、模型调用编号 `toolCallId`、执行编号 `invocationId` 与瞬态 `precheck` |
| `PermissionPrecheck` | 详细预审结果：允许/拒绝带理由与可选缓存标记，或转人工的 `undecided` / `timeout` / `error` 原因 |
| `PermissionClassifier` | 旧 `classify` 保持必需，可选 `classifyDetailed(input, signal?)`；引擎优先详细路径 |
| `AskResponse` / `AskDecision` | 旧字符串应答与 `{ response, note? }` 对象应答；`note` 仅用于拒绝的本轮工具结果 |
| `PermissionResolution` | `decision`、`via`、`reason`、可选 `reasonCode`、`source`、`origin` |
| `PermissionResolveResult` | `{ resolution, denialNote? }`；拒绝附注只在此私有返回值中 |
| `PolicyRule` | `name`、`match`、可选 `source: "plugin" \| "project"` |
| `PermissionsService` | 持有或包装引擎，注册插件规则并委托计划批准 |
| `loadInnocenceConfig` / `parseRuleSpec` / `rulesFromConfig` | 项目 `.innocence/config.json` 只读解析与规则构造 |

## G-04 契约

- `PermissionDecider.ask(request, signal?)` 返回 `Promise<AskResponse | AskDecision>`。旧字符串调用方无需改动；对象应答只在 `response === "deny"` 且 `note` 非空白时产生私有 `denialNote`。提供 `signal` 时询问随中止立即以 `AbortError` 拒绝，已中止的应答不产生授权或审计；未提供时保持单参数调用。
- 循环使用 `resolveWithDenialNote(request, toolMeta, signal?)` 将原始附注放进本轮对应的英文工具结果。`resolve(request, toolMeta, signal?)` 仍返回不含附注的 `PermissionResolution`。信号只存在生命周期参数中，不进入请求、规则、决议、事件、审计或序列化数据。
- 用户附注不进入 `PermissionResolution`、权限事件、审计、最近拒绝环、日志或后续工具结果。
- `source` 只在可证明时出现：显式项目规则为 `"project"`，显式插件规则为 `"plugin"`，复用的会话授权为 `"session"`。未标记规则不推断来源；项目规则动态包装器替换时，独立插件规则与会话授权保持不变。
- `origin` 由运行时沿循环选项传入请求；引擎只透传，不根据工具名或会话自行推断。旧请求与旧事件没有该字段。
- `reasonCode` 是稳定管线阶段码；人工拒绝为 `"askDenied"`，其他阶段通常与 `via` 相同。模型面拒绝文案使用英文阶段码与英文模板。

## G-09a 详细预审契约

- 分类器提供 `classifyDetailed(input, signal?)` 时，引擎优先调用它；旧 `classify` 插件保持兼容，详细路径失败后不会退回旧路径。
- 分类器输入是去掉 `toolCallId`、`invocationId` 与 `precheck` 的请求副本，不修改原始请求。详细结果允许/拒绝时直接给出对应决议与 `precheck` 元数据。
- 需要人工时，仅复制本次详细结果到新的询问请求与对应 `PermissionResolution.precheck`；原始请求及审计请求保持不变。最终人工决定与预审理由分开，用户拒绝附注仍只存在于私有 `denialNote`。
- 异常只产生 `{ decision: "ask", fallback: "error" }`，不保留原始错误；无效或缺乏理由的自动判定、无意见按 `undecided` 升级。超时由分类器适配器报告为 `timeout`。
- 静态规则、自动模式、会话授权、计划档短路与计划提交路径均不运行预审；取消仍立即以 `AbortError` 结束，不产生迟到的询问、授权或审计。

## 使用

```ts
import { PermissionEngine } from "@innocenceharness/harness-permissions";

const permission = new PermissionEngine({
  mode: "ask",
  decider: {
    ask: async () => ({ response: "deny", note: "Please keep the existing data." }),
  },
});

const runController = new AbortController();
const detailed = await permission.resolveWithDenialNote(
  {
    toolName: "Write",
    resource: { action: "write", kind: "path", scope: "src/a.ts" },
    args: { path: "src/a.ts" },
    origin: { kind: "subagent", childId: "child-1" },
  },
  { readOnly: false, sideEffect: "paths" },
  runController.signal,
);
// detailed.resolution 可审计；detailed.denialNote 只供本轮工具结果。
```

## 测试

```bash
npx vitest run packages/harness-permissions
```

测试覆盖资源与授权隔离、四档管线、计划逐份审批、项目/插件来源、发起者透传、旧字符串应答兼容、附注隐私、动态项目规则替换，以及 G-09a 详细预审、转人工元数据、取消与旁路保护。
