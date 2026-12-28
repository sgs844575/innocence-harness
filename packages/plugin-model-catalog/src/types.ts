// 模型清单只声明能力和限制。宿主按已定义字段覆盖预设，
// 清单不能提供价格、凭据或自定义请求参数。
//
// 注意：模型 id 本身是外部服务的标识符（等同依赖声明与 API 字符串），清单
// 数据必须携带真实 id 才能完成名称匹配；条目数值是默认值，用户改过的字段
// 以 dirty 标记保护（见设置 v3 归一化）。

/** 一条清单条目携带的模型属性（全部可选）。 */
export interface CatalogModelMeta {
  name?: string;
  group?: string;
  contextWindow?: number;
  maxInput?: number;
  maxOutput?: number;
  /** 省略表示沿用预设，空数组明确关闭整组。 */
  inputModalities?: ("text" | "image" | "audio" | "video" | "document")[];
  outputModalities?: ("text" | "image" | "audio" | "video" | "vector")[];
  capabilities?: ("tools" | "parallelTools" | "reasoning" | "streaming" | "structuredOutput"
    | "systemMessage" | "embedding" | "rerank" | "computerUse")[];
  nativeCapabilities?: ("webSearch" | "document" | "image" | "audio" | "video" | "tools" | "structuredOutput" | "reasoning")[];
  /** 兼容按单项布尔值声明能力的旧清单。 */
  vision?: boolean;
  audio?: boolean;
  video?: boolean;
  pdf?: boolean;
  /** 工具调用能力。 */
  tools?: boolean;
  parallelTools?: boolean;
  /** 思考能力、允许的档位及默认值。 */
  reasoning?: boolean;
  reasoningEfforts?: string[];
  defaultReasoningEffort?: string;
  reasoningTokenBudget?: number;
  /** 思考档位 → 接口参数值映射（键为档位名，如 {"max": "xhigh"}）。 */
  reasoningParamMap?: Record<string, string>;
  /** 能力开关标记（对接入方未声明支持时留空）。 */
  structuredOutput?: boolean;
  webSearch?: boolean;
  systemMessage?: boolean;
  streaming?: boolean;
}

/**
 * 一条清单条目：规范 id 精确匹配 + 家族 pattern 模糊匹配（归一化形态）。
 * 匹配顺序：精确（原始 → 归一化）→ 去厂商前缀归一化 → pattern（数组
 * 顺序即优先级，特异家族条目须排在宽泛家族条目之前）。
 */
export interface CatalogModelEntry {
  /** 规范模型 id（精确匹配键，可用原始写法如 "gemini-2.5-pro"）。 */
  id: string;
  /** 家族正则源串，匹配 normalizeCatalogModelId 输出（点/下划线已归一连字符）。 */
  pattern?: string;
  meta: CatalogModelMeta;
}
