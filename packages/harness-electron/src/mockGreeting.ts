import type { UiLocale } from "./settings";

/** 示例模型的问候语（中文终稿，两段之间 \n\n）。 */
export const MOCK_GREETING =
  "当前是本地 Mock 模型（未配置真实 API）。我每次只回复这段提示，不会调用工具。\n\n" +
  "点输入框右侧的模型下拉，选「管理模型」：选择平台、填入 API 密钥并选好模型后，我才能真正干活。";

/** 英文终稿。 */
export const MOCK_GREETING_EN =
  "You are on the local Mock model (no real API configured). I only reply with this notice and never call tools.\n\n" +
  "Open the model dropdown at the right end of the composer and choose \"Manage models\": pick a platform, enter your API key and select a model. Only then can I do real work.";

/** 界面语言优先；空值（跟随系统）用宿主传入的系统语言；宿主未提供则回落中文。 */
export function selectMockGreeting(locale: UiLocale, systemLocale?: string): string {
  if (locale === "zh-CN") return MOCK_GREETING;
  if (locale === "en-US") return MOCK_GREETING_EN;
  if (!systemLocale) return MOCK_GREETING;
  return systemLocale.toLowerCase().startsWith("zh") ? MOCK_GREETING : MOCK_GREETING_EN;
}
