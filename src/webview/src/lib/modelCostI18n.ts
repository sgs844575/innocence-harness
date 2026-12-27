/** 会话与单轮费用展示的双语文案；键集由 i18n.test.ts 钉住。 */
export const modelCostZh = {
  "cost.session": "会话估算",
  "cost.turn": "本轮估算",
  "cost.partial": "已计价 {priced}/{total} 轮",
  "cost.ratesNotSet": "未设置单价",
  "cost.usageUnavailable": "用量不可用",
  "cost.modelMissing": "未记录模型",
  "cost.configMissing": "无法匹配本轮模型配置",
  "cost.noNewCalls": "尚无新增调用",
  "cost.forkHint": "分叉保留原对话内容。新请求使用历史作为上下文时，按实际输入计费。",
  "cost.sessionHint": "按每轮总用量、最后记录的模型配置和当前单价估算。缓存读取只计算一次。",
  "cost.manageModels": "管理模型",
  "cost.editRates": "编辑单价",
  "cost.usage": "输入 {input}，其中缓存读取 {cached}，输出 {output}",
} as const;

export const modelCostEn = {
  "cost.session": "Estimated session cost",
  "cost.turn": "Estimated turn cost",
  "cost.partial": "{priced}/{total} turns priced",
  "cost.ratesNotSet": "Rates not set",
  "cost.usageUnavailable": "Usage unavailable",
  "cost.modelMissing": "Model not recorded",
  "cost.configMissing": "Model configuration unavailable",
  "cost.noNewCalls": "No new calls",
  "cost.forkHint": "Forks keep the previous messages. History sent as context counts as input to later requests.",
  "cost.sessionHint": "Estimates use each turn’s total usage, last recorded model configuration and current rates. Cache reads count once.",
  "cost.manageModels": "Manage models",
  "cost.editRates": "Edit rates",
  "cost.usage": "{input} input tokens including {cached} cached, {output} output tokens",
} as const;
