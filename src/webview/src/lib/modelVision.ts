// 活跃模型视觉能力（设置快照现读）：true=显式支持；false/undefined=否/未知。
// 与主进程发送门控同一口径（harnessGlue.activeModelVision 的渲染层镜像）。
import type { HarnessSettings } from "../../../shared/ipc";

export function activeInputModel(settings: HarnessSettings | null | undefined) {
  if (!settings) return undefined;
  const profiles = settings.profiles?.filter(profile => profile.id === settings.activeProfileId);
  if (profiles?.length !== 1 || !profiles[0]?.enabled) return;
  const models = profiles[0].models?.filter(model => model.id === settings.activeModel);
  const model = models?.length === 1 ? models[0] : undefined;
  if (!model?.inputModalities) return model;
  // 和宿主一致，输入类型列表优先于旧版的独立开关。
  const vision = model.inputModalities.includes("image");
  const pdf = model.inputModalities.includes("document");
  return model.vision === vision && model.pdf === pdf ? model : { ...model, vision, pdf };
}

export function activeModelVision(settings: HarnessSettings | null | undefined): boolean | undefined {
  return activeInputModel(settings)?.vision;
}
