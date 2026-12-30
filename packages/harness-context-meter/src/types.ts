/** 六类上下文构成（token 数，校准后六类之和 === 真实输入）。 */
export interface ContextBreakdown {
  systemPrompt: number;
  skills: number;
  systemTools: number;
  mcpTools: number;
  messages: number;
  other: number;
}

/** 校准前的五类原始估算（other 尚不存在）。 */
export type RawBreakdown = Omit<ContextBreakdown, "other">;

/** 计量包自有最小消息投影（结构兼容 canonical Message，不依赖任何包）。 */
export interface MessageLike {
  role: "user" | "assistant";
  parts: { type: string; text?: string; toolName?: string; args?: unknown; content?: string }[];
}

/** 单次实际请求的缓存读取证据。协议原始字段不跨出提供方边界。 */
export type CacheReport =
  | { status: "reported"; inputTokens: number; cachedInputTokens: number }
  | { status: "invalid" }
  | { status: "missing" };

/** 只有两种计数都可信的请求才进入分子、分母。无 coverage 的旧记录不可推断。 */
export interface CacheUsage {
  inputTokens: number;
  cachedInputTokens: number;
  coverage?: {
    version: 1;
    reported?: number;
    requests?: number;
    invalid?: number;
    legacy?: true;
  };
}

export interface ContextUsageSnapshot {
  /** 最后一步真实输入 token（服务商 usage）。 */
  inputTokens: number;
  breakdown: ContextBreakdown;
  /** cache 语义分层：loop 事件内 = 步级；宿主转发/持久化内 = 会话级累计。 */
  cache: CacheUsage;
  /** 尚无真实容量，只为重启后接续请求覆盖数而存储。 */
  cacheOnly?: true;
  modelId?: string;
}
