import type { ProviderModel } from "@innocenceharness/harness-providers";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { hasMediaOutput } from "./model-output";
import type { ModelCalls } from "./model-calls";

/** 每次底层尝试都走准入；敏感请求的警告可能包含回显，仅屏蔽本次诊断。 */
export function requestModel(model: ProviderModel, structured: boolean, calls?: ModelCalls): LanguageModel {
  const value = model.value as LanguageModel;
  const sensitive = model.requestOptions?.customParameters !== undefined;
  const controlled = !!calls || model.callGate !== undefined;
  if (!controlled && !sensitive && !structured) return value;
  if (typeof value === "string" || value?.specificationVersion !== "v3") {
    if (controlled) throw new Error("Model request unavailable");
    return value;
  }
  if (controlled) {
    const method = structured || model.capabilities?.streaming === false ? "doGenerate" : "doStream";
    if (!calls || typeof value[method] !== "function") throw new Error("Model request unavailable");
  }
  return wrapLanguageModel({
    model: value,
    middleware: {
      specificationVersion: "v3",
      async wrapGenerate({ doGenerate, params }) {
        const result = await (calls ? calls.generate(doGenerate, params.abortSignal) : doGenerate());
        // 结构化提取只取文本，必须在提取前识别混合返回中的其他媒体。
        if (structured && (hasMediaOutput(result.response?.body) || result.content.some((part) =>
          part.type === "file" || (part.type === "tool-call" && part.providerExecuted)))) {
          throw new Error("This request cannot return non-text output");
        }
        return sensitive ? { ...result, warnings: [] } : result;
      },
      async wrapStream({ doStream, params }) {
        const result = await (calls ? calls.stream(doStream, params.abortSignal) : doStream());
        if (!sensitive) return result;
        const stream = result.stream.pipeThrough(new TransformStream<LanguageModelV3StreamPart, LanguageModelV3StreamPart>({
          transform(part, controller) {
            controller.enqueue(part.type === "stream-start" ? { ...part, warnings: [] } : part);
          },
        }));
        return { ...result, stream };
      },
    },
  });
}
