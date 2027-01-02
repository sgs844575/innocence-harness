/** 原文坐标使用还原后的消息、片段次序。身份由宿主重新读取原文后核实。 */
export type SearchSource = "title" | "message" | "tool" | "attachment";
export type SearchFilter = "all" | SearchSource;
export interface SearchHit {
  key: string;
  sessionId: string;
  title: string;
  project?: string;
  source: SearchSource;
  /** 工具名或附件名，只有可核实时才提供页码。 */
  label?: string;
  page?: number;
  run?: number;
  attachmentNo?: number;
  matchNo?: number;
  role?: "user" | "assistant";
  representationIndex?: number;
  messageIndex?: number;
  /** 正文为可见段首个文本片段，offset 从该段起算。 */
  partIndex?: number;
  offset: number;
  before: string;
  match: string;
  after: string;
}
export interface SearchRequest {
  query: string;
  filter: SearchFilter;
  cursor?: string;
}
export interface SearchPage {
  hits: SearchHit[];
  cursor?: string;
  partial: boolean;
  stale?: boolean;
  failed?: boolean;
}
export interface SessionSearchApi {
  searchSessions(request: SearchRequest): Promise<SearchPage>;
  verifySearchHit(query: string, hit: SearchHit): Promise<SearchHit | null>;
  cancelSessionSearch(): Promise<void>;
}
export const SessionSearchChannels = {
  searchSessions: "session-search:find",
  verifySearchHit: "session-search:verify",
  cancelSessionSearch: "session-search:cancel",
} as const;
