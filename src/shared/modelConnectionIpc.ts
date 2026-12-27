export const modelConnectionChannels = {
  settingsTestConnection: "settings:test-connection",
  sessionCost: "session:cost",
} as const;

export type ModelConnectionFailureCode =
  | "noProfile" | "noKey" | "noUrl" | "noModel" | "auth" | "unreachable"
  | "modelNotFound" | "format" | "timeout" | "unsupported" | "unknown";

export type ModelConnectionResult =
  | { ok: true; modelId: string; latencyMs: number }
  | { ok: false; code: ModelConnectionFailureCode };

/** 每百万 token 的单价。留空表示未配置，0 是有效单价。 */
export interface ModelPrices {
  priceInput?: number;
  priceCachedInput?: number;
  priceOutput?: number;
}

export interface TurnCostEstimate {
  messageId: string;
  providerId?: string;
  modelId?: string;
  inputTokens?: number;
  cachedInputTokens?: number;
  outputTokens?: number;
  status: "priced" | "unpriced" | "unavailable";
  amount?: number;
  editable?: boolean;
}

export interface SessionCostEstimate {
  turns: TurnCostEstimate[];
  pricedTurns: number;
  totalTurns: number;
  amount?: number;
}

export interface ModelConnectionApi {
  testProviderConnection(profileId: string, modelId: string): Promise<ModelConnectionResult>;
  getSessionCost(sessionId: string): Promise<SessionCostEstimate>;
}
