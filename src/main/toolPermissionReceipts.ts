import type { PermissionPrecheck, PermissionSource } from "../shared/ipc";
import { validToolId } from "../shared/toolIdentity";

interface Receipt {
  source?: PermissionSource;
  note?: string;
  precheck?: PermissionPrecheck;
}

interface PendingCall {
  active: number;
  receipt?: Receipt;
  ambiguous?: boolean;
}

/** 实例编号只在本轮和对应的模型调用编号内有效，禁止降级匹配到另一条回执。 */
export function createToolPermissionReceipts() {
  const turns = new Map<string, Map<string, PendingCall>>();
  const turnKey = (session: string, message: string) => JSON.stringify([session, message]);
  function callKey(id: string, invocation?: string) {
    if (!validToolId(id) || (invocation !== undefined && !validToolId(invocation))) return;
    return JSON.stringify([id, invocation]);
  }

  function entry(session: string, message: string, id: string, invocation?: string) {
    const key = callKey(id, invocation);
    if (!key) return;
    const turn = turnKey(session, message);
    const calls = turns.get(turn) ?? new Map<string, PendingCall>();
    const call = calls.get(key) ?? { active: 0 };
    calls.set(key, call);
    turns.set(turn, calls);
    return call;
  }

  return {
    begin(session: string, message: string, id: string, invocation?: string) {
      const pending = entry(session, message, id, invocation);
      if (!pending) return;
      pending.active += 1;
      // 旧事件没有实例编号。重叠调用直至全部完成前都无法判断对应关系。
      if (pending.active > 1) {
        pending.ambiguous = true;
        pending.receipt = undefined;
      }
    },
    record(session: string, message: string, id: string, invocation: string | undefined, receipt: Receipt) {
      const pending = entry(session, message, id, invocation);
      if (pending && !pending.ambiguous) pending.receipt = { ...pending.receipt, ...receipt };
    },
    take(session: string, message: string, id: string, invocation?: string): Receipt | undefined {
      const turn = turnKey(session, message);
      const calls = turns.get(turn);
      const key = callKey(id, invocation);
      if (!key) return;
      const pending = calls?.get(key);
      if (!pending || !calls) return;
      if (pending.active > 1) {
        pending.active -= 1;
        return;
      }
      calls.delete(key);
      if (!calls.size) turns.delete(turn);
      return pending.receipt;
    },
    clear(session: string, message: string) {
      turns.delete(turnKey(session, message));
    },
  };
}
