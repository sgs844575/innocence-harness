import type { ProviderModel } from "@innocenceharness/harness-providers";
import type { LanguageModelV3StreamPart } from "@ai-sdk/provider";
import { wrapLanguageModel, type LanguageModel } from "ai";
import { hasMediaOutput } from "./model-output";

/** 自定义请求的警告可能包含服务端回显。仅屏蔽本次请求的诊断，不动全局设置。 */
export function requestModel(model: ProviderModel, structured: boolean): LanguageModel {
  const value = model.value as LanguageModel;
  const sensitive = model.requestOptions?.customParameters !== undefined;
  if ((!sensitive && !structured) || typeof value === "string" || value?.specificationVersion !== "v3") return value;
  return wrapLanguageModel({
    model: value,
    middleware: {
      specificationVersion: "v3",
      async wrapGenerate({ doGenerate }) {
        const result = await doGenerate();
        // 结构化提取只取文本，必须在提取前识别混合返回中的其他媒体。
        if (structured && (hasMediaOutput(result.response?.body) || result.content.some((part) =>
          part.type === "file" || (part.type === "tool-call" && part.providerExecuted)))) {
          throw new Error("This request cannot return non-text output");
        }
        return sensitive ? { ...result, warnings: [] } : result;
      },
      async wrapStream({ doStream }) {
        const result = await doStream();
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
