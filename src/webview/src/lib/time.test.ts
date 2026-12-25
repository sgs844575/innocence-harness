import { describe, expect, it } from "vitest";
import { formatThinkingDuration, greetingKeyForHour, relativeTime } from "./time";
import { createT, enUS, zhCN } from "./i18n";

describe("relativeTime", () => {
  const now = new Date(2026, 11, 25, 12, 0, 0).getTime();
  const zh = createT("zh-CN");
  const en = createT("en-US");

  it.each([
    ["不到一分钟", now - 30_000, now, "刚刚", "just now"],
    ["正好一分钟", now - 60_000, now, "1 分钟", "1 min"],
    ["当天分钟", now - 5 * 60_000, now, "5 分钟", "5 min"],
    ["当天小时", now - 3 * 3_600_000, now, "3 小时", "3 h"],
    ["跨自然日但不足一小时", new Date(2026, 11, 24, 23, 15).getTime(), new Date(2026, 11, 25, 0, 10).getTime(), "昨天", "Yesterday"],
    ["前一个自然日", new Date(2026, 11, 24, 0, 0).getTime(), now, "昨天", "Yesterday"],
    ["更早的自然日", new Date(2026, 11, 23, 12, 0).getTime(), now, "2 天", "2 d"],
    ["未来时间按刚刚处理", now + 30_000, now, "刚刚", "just now"],
  ])("%s", (_name, timestamp, at, expectedZh, expectedEn) => {
    expect(relativeTime(zh, timestamp, at)).toBe(expectedZh);
    expect(relativeTime(en, timestamp, at)).toBe(expectedEn);
  });
});

describe("formatThinkingDuration", () => {
  it("短秒数与长时长", () => {
    expect(formatThinkingDuration(1_500)).toBe("了几秒");
    expect(formatThinkingDuration(30_000)).toBe("了 30 秒");
    expect(formatThinkingDuration(95_000)).toBe("了 1 分 35 秒");
  });
});

describe("greetingKeyForHour", () => {
  it("按小时分档（[5,9,12,14,18,23] 边界）且各档文案在两套字典均非空", () => {
    const cases: [number, string][] = [
      [0, "chat.greeting.lateNight"],
      [4, "chat.greeting.lateNight"],
      [5, "chat.greeting.morningEarly"],
      [8, "chat.greeting.morningEarly"],
      [9, "chat.greeting.morning"],
      [11, "chat.greeting.morning"],
      [12, "chat.greeting.noon"],
      [13, "chat.greeting.noon"],
      [14, "chat.greeting.afternoon"],
      [17, "chat.greeting.afternoon"],
      [18, "chat.greeting.evening"],
      [22, "chat.greeting.evening"],
      [23, "chat.greeting.lateNight"],
    ];
    for (const [hour, key] of cases) {
      expect(greetingKeyForHour(hour)).toBe(key);
      expect(zhCN[key]?.length).toBeGreaterThan(0);
      expect(enUS[key]?.length).toBeGreaterThan(0);
    }
  });
});
