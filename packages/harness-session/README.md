# harness-session

`@innocenceharness/harness-session` 是会话脊柱包：提供规范消息账本、消息处理器管线、内核事件广播与上下文压缩。服务由 `createSessionPlugin` 按会话创建并发布在 `ctx.session`，不依赖宿主或界面框架。

## 作用

- 维护调用方拥有的规范 `Message[]` 历史。
- 按注册顺序运行用户消息处理器；循环写入的工具结果轮不经过处理器。
- 通过 `harness/event` 广播 `HarnessEvent`，并将发出会话 id 作为第二个总线参数。
- 持有并释放会话级 `ContextManager`。
- 定义提供方、工具、权限与界面之间的中立事件和消息类型。

## 公开 API（节选）

| 导出 | 说明 |
|---|---|
| `createSessionPlugin` / `SessionPluginOptions` | 创建并发布会话服务 |
| `SessionService` | `history`、`registerProcessor`、`processors`、`processUserInput`、`emit`、`compactor` |
| `HarnessEvent` / `HarnessEventListener` | 规范事件联合类型与监听器 |
| `Message` / `MessagePart` | 文本、思考、工具调用、工具结果与附件消息 |
| `toTranscript` / `messageText` | 可读转录与文本提取 |
| `ContextManager` | 会话上下文压缩管理器 |

## G-04 事件契约

`permission` 事件在保留 `id`、`toolName`、`resolution` 的基础上新增可选同级字段：

```ts
{
  type: "permission";
  id: string;
  invocationId?: string;
  toolName: string;
  resolution: PermissionResolution;
  origin?: PermissionOrigin;
}
```

`origin` 由循环从运行时实际发起者填入；会话服务只透传广播，不根据会话 id 推断来源。旧事件没有 `origin`，回放与消费者按未知来源处理。`resolution.source` 与 `resolution.reasonCode` 同样保持可选，避免把缺失信息误报为项目规则或会话授权。

子代理的 `permission` 事件使用与 `toolCall`、`toolResult` 一致的 `invocationId` 关联调用。权限事件和子代理工具结果事件均不携带用户拒绝附注。

## 使用

```ts
const fiber = await ctx.plugin(
  createSessionPlugin({
    provider,
    sessionId: "sess-1",
  }),
);

ctx.on("harness/event", (event, sessionId) => {
  // event.origin 仅在新运行时显式提供时出现。
});
```

## 测试

```bash
npx vitest run packages/harness-session
```

`tests/` 覆盖处理器注册与执行、历史访问隔离、事件广播/会话归属、压缩、转录，以及 G-04 权限事件来源字段和旧事件兼容性。
