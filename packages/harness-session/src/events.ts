import type { TurnCompletion } from "@innocenceharness/harness-providers";
import type { CacheUsage, ContextUsageSnapshot } from "@innocenceharness/harness-context-meter";
import type { ContentRef, MessagePart } from "./types";
import type { PermissionResolution } from "@innocenceharness/harness-permissions";
import type { PermissionOrigin, PermissionResource, ToolCallInfo } from "@innocenceharness/harness-permissions";
import type { ToolOutcome } from "@innocenceharness/harness-tools";

export type HarnessEvent =
  | { type: "turnStart"; turn: number }
  | { type: "token"; text: string }
  | { type: "thinking"; text: string }
  | { type: "assistantMessage"; parts: MessagePart[] }
  | {
      type: "toolCall";
      id: string;
      call: ToolCallInfo;
      /** Per-invocation id (ctx.scope.invocationId) for event correlation. */
      invocationId?: string;
    }
  | {
      type: "permission";
      id: string;
      /** 与 toolCall、toolResult 共用的执行作用域标识，旧事件可缺省。 */
      invocationId?: string;
      toolName: string;
      resolution: PermissionResolution;
      /** Actual request initiator; absent on legacy events. */
      origin?: PermissionOrigin;
    }
  | {
      type: "toolResult";
      toolCallId: string;
      content: string;
      previewRef?: ContentRef;
      isError?: boolean;
      durationMs: number;
      /** Per-invocation id; matches the toolCall event of the same invocation. */
      invocationId?: string;
      /** Canonical permission resource this invocation acted on. */
      resource?: PermissionResource;
      /** Standardized terminal outcome of the invocation. */
      outcome?: ToolOutcome;
    }
  | { type: "compaction"; removedMessages: number }
  | { type: "error"; message: string; fatal: boolean }
  | { type: "done"; turns: number; completion?: TurnCompletion }
  /** 有实际派发但没有新的容量数据。只更新会话累计，不替换上次容量。 */
  | { type: "cacheUsage"; cache: CacheUsage }
  /** 每个模型步（含收尾步）之后的上下文容量快照；无 usage 的步不发。 */
  | { type: "contextUsage"; snapshot: ContextUsageSnapshot; providerId?: string; contextWindow?: number };

export type HarnessEventListener = (event: HarnessEvent) => void;
