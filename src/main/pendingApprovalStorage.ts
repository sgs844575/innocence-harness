import path from "node:path";
import type { ApprovalRecord } from "./pendingApprovalFormat";

const instances = new Set<WeakRef<LiveApprovals>>();

/** 无文件证据的请求只可由创建它的实时审批结算。弱引用让同根其他实例能在
 * 完成移除或迁出后立即撤销资格，并且不延长任何存储实例的生命周期。 */
export class LiveApprovals {
  private readonly waiting = new Map<string, Map<string, string>>();

  constructor(private readonly root: string) {}

  remember(item: ApprovalRecord) {
    if (!this.waiting.size) {
      for (const ref of instances) if (!ref.deref()) instances.delete(ref);
      instances.add(new WeakRef(this));
    }
    const versions = this.waiting.get(item.sessionId) ?? new Map<string, string>();
    versions.set(item.id, item.version);
    this.waiting.set(item.sessionId, versions);
  }

  owns(item: ApprovalRecord): boolean {
    return this.waiting.get(item.sessionId)?.get(item.id) === item.version;
  }

  static revoke(root: string, sessionId?: string, id?: string) {
    for (const ref of instances) {
      const owner = ref.deref();
      if (owner && !path.relative(root, owner.root)) {
        if (sessionId === undefined) owner.waiting.clear();
        else {
          const versions = owner.waiting.get(sessionId);
          if (id) versions?.delete(id);
          if (!id || !versions?.size) owner.waiting.delete(sessionId);
        }
      }
      if (!owner?.waiting.size) instances.delete(ref);
    }
  }
}
