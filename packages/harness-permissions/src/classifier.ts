import type { PermissionRequest, PermissionResource, ToolSideEffect } from "./policy";

/** One recent deny resolution with the complete invocation. */
export interface PermissionDenialNote {
  toolName: string;
  args: Record<string, unknown>;
  resource: PermissionResource;
  via: string;
  reason: string;
}

/**
 * Input handed to a permission classifier at the ask boundary. Everything in
 * here is the complete persisted copy — the same data rules, audit and the
 * human-facing ask already see.
 */
export interface PermissionClassificationInput {
  request: PermissionRequest;
  tool: { readOnly: boolean; sideEffect: ToolSideEffect };
  /** Bounded ring of this session's recent complete deny resolutions (oldest first). */
  recentDenials: readonly PermissionDenialNote[];
}

/** A classifier verdict; `ask` (or no verdict) escalates to the human. */
export interface PermissionClassification {
  decision: "allow" | "deny" | "ask";
  reason: string;
}

/** Detailed precheck metadata; fallback records why the human must decide. */
export type PermissionPrecheck =
  | { decision: "allow" | "deny"; reason: string; cached?: boolean }
  | { decision: "ask"; fallback: "undecided" | "timeout" | "error"; reason?: string };

/**
 * Optional pre-ask evaluation round (S3 权限分类器). Mounted between the
 * static pipeline and the user ask: `classify` runs ONLY at the ask boundary
 * — static rules keep absolute priority — and any failure must surface as
 * `undefined`/`ask` (fail-closed to the human), never as an allow. The
 * engine additionally swallows thrown errors, so implementations may fail
 * freely.
 */
export interface PermissionClassifier {
  classify(input: PermissionClassificationInput): Promise<PermissionClassification | undefined>;
  /** Optional detailed path; the engine prefers it and never falls back after a failure. */
  classifyDetailed?(
    input: PermissionClassificationInput,
    signal?: AbortSignal,
  ): Promise<PermissionPrecheck>;
}

/** 无效或缺乏依据的详细判定一律升级；原始错误与载荷不进入元数据。 */
export function normalizePrecheck(value: unknown): PermissionPrecheck {
  if (!value || typeof value !== "object") return { decision: "ask", fallback: "undecided" };
  const candidate = value as Record<string, unknown>;
  if (candidate.decision === "allow" || candidate.decision === "deny") {
    if (typeof candidate.reason !== "string" || candidate.reason.trim() === "") {
      return { decision: "ask", fallback: "undecided" };
    }
    return {
      decision: candidate.decision,
      reason: candidate.reason,
      ...(typeof candidate.cached === "boolean" ? { cached: candidate.cached } : {}),
    };
  }
  if (candidate.decision === "ask") {
    const validFallback = candidate.fallback === "undecided" ||
      candidate.fallback === "timeout" || candidate.fallback === "error";
    if (!validFallback || (candidate.reason !== undefined && typeof candidate.reason !== "string")) {
      return { decision: "ask", fallback: "undecided" };
    }
    return {
      decision: "ask",
      fallback: candidate.fallback as "undecided" | "timeout" | "error",
      ...(typeof candidate.reason === "string" && candidate.reason.trim() !== ""
        ? { reason: candidate.reason }
        : {}),
    };
  }
  return { decision: "ask", fallback: "undecided" };
}
