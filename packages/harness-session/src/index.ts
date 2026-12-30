export type {
  AttachmentPart,
  AttachmentRepresentation,
  ContentRef,
  JsonSchema,
  Message,
  MessagePart,
  MessageRole,
  TextPart,
  ThinkingPart,
  ToolCallPart,
  ToolResultImage,
  ToolResultPart,
} from "./types";
export { DOCUMENT_PREVIEW_TYPE, textMessage, isContentRef, isPlainText, messageText, toTranscript, validToolOutcome } from "./types";
export type { ChatRequest, Delta, Provider, ToolSpec } from "@innocenceharness/harness-providers";
export {
  processMessage,
  type MessageProcessor,
  type MessageProcessorContext,
} from "./processor";
export type { HarnessEvent, HarnessEventListener } from "./events";
export { estimateInputTokens, inputLimit, positiveLimit, requestOverhead, type RequestLimits } from "./request-budget";
export {
  ContextManager,
  COMPACTION_DISCLOSURE,
  DEFAULT_COMPACTION,
  SUMMARIZE_SYSTEM_PROMPT,
  estimateTokens,
  findSplitIndex,
  type CompactionOptions,
} from "./context-manager";
export {
  createSessionPlugin,
  type SessionPlugin,
  type SessionPluginOptions,
  type SessionService,
} from "./service";
