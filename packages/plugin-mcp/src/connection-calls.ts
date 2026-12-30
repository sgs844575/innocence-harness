import type { ToolContext, ToolResult } from "@innocenceharness/harness-tools";
import type {
  ConnectionBinding, ConnectionFailureKind, ConnectionForm, ConnectionReply, ExtensionClient, RejectedInput,
} from "./connections";
import { cancelled } from "./connectionFailure";
import { failureKind } from "./transport";
import { active } from "./connection-protocol";
import { mapMcpResult, type McpCallResult } from "./result";

export interface CallOwner {
  readonly signal: AbortSignal;
  current(): Promise<boolean>;
  allows(ctx: ToolContext, expected: string, method: string): boolean;
  readonly binding?: ConnectionBinding;
  rejected(reason: RejectedInput): void;
}

interface Call {
  owner: CallOwner;
  ctx: ToolContext;
  expected: string;
  name: string;
  signal: AbortSignal;
  input: AbortController;
}

export const unavailable = (): ToolResult => ({ content: "The extension tool is unavailable.", isError: true });
const failed = (): ToolResult => ({ content: "The extension tool call failed.", isError: true });

/** 每次物理连接独立记账，服务端编号无法证明某个反向请求属于哪个工具。 */
export class ConnectionCalls {
  private readonly pending = new Set<Call>();
  private uncertain = false;

  rejected(reason: RejectedInput): void {
    const owners = new Set([...this.pending].map((call) => call.owner));
    for (const owner of owners) owner.rejected(reason);
  }

  async elicit(form: ConnectionForm, signal: AbortSignal): Promise<ConnectionReply> {
    const [call] = this.pending;
    if (!call || this.pending.size !== 1 || this.uncertain || call.input.signal.aborted ||
        !call.ctx.scope?.invocationId || call.ctx.scope.toolName !== call.expected) {
      this.rejected("ambiguous");
      return { action: "decline" };
    }
    const { owner, ctx } = call;
    const binding = owner.binding;
    if (!binding?.elicit) return { action: "decline" };
    const combined = AbortSignal.any([signal, call.signal, call.input.signal]);
    try {
      if (!await active(combined, () => owner.current()) || !owner.allows(ctx, call.expected, call.name)) {
        return { action: "cancel" };
      }
      const answer = await active(combined, () => binding.elicit!(form, ctx.scope, combined));
      if (await active(combined, () => owner.current()) && !combined.aborted &&
          owner.allows(ctx, call.expected, call.name)) return answer;
    } catch { /* 调用已结束或卡片失效，禁止将回复发给后来的调用。 */ }
    return { action: "cancel" };
  }

  async execute(
    client: ExtensionClient, generation: AbortSignal, owner: CallOwner,
    expected: string, name: string, args: Record<string, unknown>, ctx: ToolContext,
    failedConnection: (reason: ConnectionFailureKind) => void,
  ): Promise<ToolResult> {
    const signal = AbortSignal.any([generation, owner.signal, ctx.signal]);
    const call = { owner, ctx, expected, name, signal, input: new AbortController() };
    if (this.pending.size) {
      // 重叠后即使只剩一个调用，也不能将另一个调用的迟到输入交给它。
      for (const previous of this.pending) previous.input.abort();
      call.input.abort();
    }
    this.pending.add(call);
    try {
      const result = await active(signal, () => client.request<McpCallResult>(
        "tools/call", { name, arguments: args }, { signal },
      ));
      this.pending.delete(call);
      call.input.abort();
      if (!await active(signal, () => owner.current()) || signal.aborted || !owner.allows(ctx, expected, name)) {
        return unavailable();
      }
      return result?.isError === true ? failed() : mapMcpResult(result);
    } catch (error) {
      // 未能证明服务端结束了上一个请求时，旧连接上的新输入无法安全归属。
      const reason = failureKind(error);
      if (signal.aborted || reason === "timeout") this.uncertain = true;
      if (!signal.aborted && (reason === "unauthorized" || reason === "disconnected" || client.isExited)) {
        failedConnection(reason === "unauthorized" ? reason : "disconnected");
      }
      if (ctx.signal.aborted) throw cancelled();
      return signal.aborted ? unavailable() : failed();
    } finally {
      this.pending.delete(call);
      call.input.abort();
    }
  }
}
