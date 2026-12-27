# 自动化服务

`createAutomationService` 通过注入的候选生成、存储和执行接口管理自动化任务。
`confirmCandidate` 和 `updateDefinition` 校验完整定义。定时和空闲任务需要有效的时间间隔与目标会话。

## 启停和历史兼容

- 只切换开关时调用 `setEnabled(id, enabled)`。服务以当前存储的定义为准，保留名称、动作、目标和循环参数。宿主在保存成功后用最新列表同步调度器。
- `parseStoredCandidate` 兼容仅有表达式、没有间隔字段的旧定时和空闲任务。启用后可手动触发，调度器不会猜测间隔。要恢复自动运行，需按现行格式提供完整定义。
- 空动作列表、无效间隔和触发类型不匹配的间隔字段均视为无效数据。读取失败时应保留原文件供修复。

## 调度器

`createAutomationDispatcher` 返回由宿主管理的调度器。调用 `start()` 注册已有任务，
定义变化后调用 `sync(definitions)`，删除时调用 `remove(id)`。退出时须等待 `dispose()` 完成计时器、监听和在途调用的清理。

在仓库根目录运行 `npx vitest run packages/harness-automation` 验证服务和调度行为。
