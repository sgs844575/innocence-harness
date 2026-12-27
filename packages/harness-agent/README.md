# harness-agent

`@innocenceharness/harness-agent` 是子代理脊柱包：提供代理定义、子代理运行登记、派生产物装配与上下文继承。`createSpawnerPlugin` 每会话创建派发服务，并与父会话共享提供方和权限引擎。

## 作用

- 通过 `AgentsPlugin` 注册和查询代理定义。
- 通过 `SpawnerService` 运行、续跑、取消与等待子代理，限制并发与驻留子会话数量。
- 将选中工具、继承处理器/中间件、共享提供方和权限引擎装配为 `SpawnerChildMaterials`。
- 传递父执行作用域，记录真实子代理 id、生命周期、工具活动与结果。
- 在插件卸载时中止活动子代理并释放驻留子会话。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `createSpawnerPlugin` / `SpawnerService` | 子代理派发与运行控制 |
| `SpawnerChildMaterials` | 传给宿主子会话工厂的材料 |
| `SpawnerSessionFactory` / `SpawnerChildSession` | 宿主适配端口 |
| `SpawnerRunInput` / `SpawnerResumeInput` | 派生与续跑输入 |
| `bindSubagentSpawner` | 将调用作用域与历史访问器绑定到派发器 |
| `SubagentLifecycleEvent` / `SubagentRunInfo` | 生命周期与运行登记投影 |
| `AgentsPlugin` / `AgentDef` | 代理定义注册 |

## G-04 子代理身份

`SpawnerChildMaterials` 新增：

```ts
childId: string;
```

该值直接来自派发器已生成的子代理/运行 id，与生命周期事件和运行登记使用同一标识。宿主子会话工厂应将它作为子代理权限来源的 `childId`，不另造 id。该字段不改变父执行作用域、共享权限引擎或现有派生/续跑语义。

子代理的工具调用和结果通过 `SubagentChildEvent.invocationId` 传递同一次工具执行的编号，派发器将其透传到 `SubagentLifecycleEvent.tool.invocationId`。该编号与父任务的 `parentInvocationId` 独立。旧事件可缺省编号，生命周期中不附带预审理由或人工审批附注。

## 使用

```ts
const factory: SpawnerSessionFactory = async (materials) => {
  const childId = materials.childId;
  // 宿主在此构建子会话，并把 childId 交给运行时权限来源。
  return childSession;
};
```

## 测试

```bash
npx vitest run packages/harness-agent
```

`tests/` 覆盖工具选择、继承、并发、取消、驻留与续跑、上下文种子，以及工厂材料中的子代理 id 与生命周期/登记 id 完全一致。
