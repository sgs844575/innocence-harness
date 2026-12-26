# plugin-planflow

`@innocenceharness/plugin-planflow` 注册 `plan_submit` 工具，监听计划提交的人工决议，并向后续用户消息追加英文批准/拒绝提醒。插件按会话挂载，状态由权限脊柱与计划提交事件驱动。

## 作用

- 声明只读、无外部副作用的 `plan_submit` 工具，完整计划与可选摘要只进入会话记录。
- 在计划档将每次呈报送到人工询问；旧字符串应答与 `{ response, note? }` 对象应答都按同一语义处理。
- 仅把 `plan_submit` 且 `via === "ask"` 的决议视为用户批准/拒绝；规则、自动模式与计划短路不冒充用户决定。
- 批准时调用权限服务的 `approvePlan`，随后写操作仍逐项走常规授权；拒绝后允许修订重交。
- 批准提醒与拒绝提醒各消费一次；子会话不消费父会话的提醒机会。
- 通过插件生命周期释放事件订阅。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `PlanflowPlugin`（默认导出） | 静态内核插件 |
| `planSubmitTool` / `PLAN_SUBMIT_TOOL_NAME` | 计划提交工具与固定工具名 |
| `SUBMIT_CONFIRMATION` | 英文成功回执 |
| `approvedReminderEnvelopes` | 按当前权限档生成批准/计划记录提醒 |
| `DENIED_REMINDER` | 英文修订并重交提醒 |
| `PLANFLOW_PROCESSOR_ORDER` | 处理器顺序 `910` |

## G-04 计划语义

- 每份计划独立询问：A 获准不会让 B 跳过询问，拒绝 B 不撤销 A 的批准。
- `allowSession` 对计划资源只批准当前呈报，不写会话授权；下一份计划仍询问。
- 项目允许规则不能绕过计划档的计划呈报；批准后的写操作按项目规则或常规管线逐项判定。
- 权限事件的 `origin` 仅用于标识实际发起者，不改变计划决议语义；`source` 为项目/插件规则来源，也不改变 `via === "ask"` 的判定。
- 拒绝附注由循环仅放入本轮工具结果，插件不读取、不存储、不写入提醒。

## 使用

```ts
await ctx.plugin(PlanflowPlugin);
```

插件要求会话内核提供 `tools`、`session` 与 `permissions` 服务；没有权限脊柱时丢弃计划决议，避免错误解锁。

## 测试

```bash
npx vitest run packages/plugin-planflow
```

`tests/` 覆盖工具契约、英文提示、事件监听、提醒消费、旧应答兼容、对象应答兼容，以及计划 A 批准后 B 仍独立审批且拒绝 B 保留 A 的批准。
