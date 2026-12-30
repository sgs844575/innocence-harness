import { AsyncLocalStorage } from "node:async_hooks";
import type { PermissionOrigin } from "@innocenceharness/harness-permissions";
import type { AgentSession } from "./session";

type Source = { messageId: string; origin: PermissionOrigin };
type Owner = { last: Source };

/** 同一路由可先后挂载不同工作区。退出审批归属旧实例，异步回调归属创建它的轮次。 */
export class PermissionAttribution {
  private readonly instances = new WeakMap<AgentSession, Owner>();
  private readonly calls = new AsyncLocalStorage<{ owner: Owner; source: Source }>();

  bind(session: AgentSession, owner: Owner): void {
    this.instances.set(session, owner);
  }

  current(owner: Owner): Source {
    const call = this.calls.getStore();
    return call?.owner === owner ? call.source : owner.last;
  }

  /** 执行记录只接受当前实例的调用，不能借用退出审批的最近一次归属。 */
  currentMessageId(owner: Owner): string | undefined {
    const call = this.calls.getStore();
    return call?.owner === owner ? call.source.messageId : undefined;
  }

  run<T>(session: AgentSession, messageId: string, origin: PermissionOrigin, execute: () => T): T {
    const owner = this.instances.get(session);
    if (!owner) throw new Error("Session unavailable");
    const source = { messageId, origin: { ...origin } };
    owner.last = source;
    return this.calls.run({ owner, source }, execute);
  }

  dispose(): void {
    this.calls.disable();
  }
}
