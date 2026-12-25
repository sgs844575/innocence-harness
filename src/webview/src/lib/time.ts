/** 时间工具：相对时间、思考时长短描述、问候分档。 */

function calendarDay(timestamp: number): number {
  const date = new Date(timestamp);
  return Math.floor(Date.UTC(date.getFullYear(), date.getMonth(), date.getDate()) / 86_400_000);
}

function formatRelativeTime(
  t: (key: string) => string,
  timestamp: number,
  now: number,
): string {
  const minutes = Math.max(0, Math.floor((now - timestamp) / 60_000));
  if (minutes < 1) return t("time.justNow");
  const dayDelta = calendarDay(now) - calendarDay(timestamp);
  if (dayDelta === 1) return t("time.yesterday");
  if (dayDelta > 1) return t("time.days").replace("{n}", String(dayDelta));
  if (minutes < 60) return t("time.minutes").replace("{n}", String(minutes));
  return t("time.hours").replace("{n}", String(Math.floor(minutes / 60)));
}

/** 相对时间：不到一分钟 / 当天 / 昨天 / 更早，文案统一走字典五档。 */
export function relativeTime(t: (key: string) => string, timestamp: number, now: number = Date.now()): string {
  return formatRelativeTime(t, timestamp, now);
}

/** 思考行的「持续了几秒/十几秒」式短描述。 */
export function formatThinkingDuration(durationMs: number): string {
  const seconds = Math.max(0, Math.round(durationMs / 1000));
  if (seconds < 3) return "了几秒";
  if (seconds < 10) return "了几秒";
  if (seconds < 60) return `了 ${seconds} 秒`;
  return `了 ${Math.floor(seconds / 60)} 分 ${String(seconds % 60).padStart(2, "0")} 秒`;
}

/** 落地页问候语按本地小时分档（参考的分档边界 [5,9,12,14,18,23]），返回 i18n 键。 */
export function greetingKeyForHour(hour: number): string {
  if (hour >= 5 && hour < 9) return "chat.greeting.morningEarly";
  if (hour >= 9 && hour < 12) return "chat.greeting.morning";
  if (hour >= 12 && hour < 14) return "chat.greeting.noon";
  if (hour >= 14 && hour < 18) return "chat.greeting.afternoon";
  if (hour >= 18 && hour < 23) return "chat.greeting.evening";
  return "chat.greeting.lateNight";
}
