import { isVerifiedCache } from "@innocenceharness/harness-context-meter";

interface CacheReadout {
  ratio: string;
  input?: string;
  read?: string;
  coverage?: string;
  notes: string[];
}

const count = new Intl.NumberFormat("en-US");
const percentage = new Intl.NumberFormat("en-US", {
  style: "percent", minimumFractionDigits: 1, maximumFractionDigits: 1,
});

function share(read: number, input: number) {
  if (input === 0) return "—";
  const text = percentage.format((read || 0) / input);
  // 不把舍入后的端点说成没有读取或全部读取。
  if (read > 0 && text === "0.0%") return "<0.1%";
  if (read < input && text === "100.0%") return ">99.9%";
  return text;
}

/** 只格式化同批已核实请求的累计值。当前窗口的容量不参与计算。 */
export function cacheReadout(cache: unknown, t: (key: string) => string): CacheReadout {
  const label = (key: string) => t("chat.contextMeter." + key);
  if (!isVerifiedCache(cache)) {
    const old = cache && typeof cache === "object" && "inputTokens" in cache && "cachedInputTokens" in cache &&
      (!("coverage" in cache) || cache.coverage === undefined);
    return { ratio: "—", notes: [label(old ? "oldHint" : "unverified")] };
  }

  const { inputTokens: input, cachedInputTokens: read, coverage } = cache;
  const { requests, reported, invalid = 0 } = coverage;
  const notes: string[] = [];
  const result: CacheReadout = { ratio: share(read, input), notes };
  if (input > 0 || reported) {
    result.input = count.format(input || 0);
    result.read = count.format(read || 0);
  }

  if (requests !== undefined && reported !== undefined) {
    if (requests > 0) {
      result.coverage = label(requests === 1 ? "coverageOne" : "coverage")
        .replace("{known}", count.format(reported || 0)).replace("{total}", count.format(requests));
    }
    if (requests === 0) notes.push(label("noRequests"));
    else if (reported === 0 && !invalid) notes.push(label("nothing"));
    else if (reported > 0 && reported < requests - invalid) notes.push(label("partialHint"));
  } else if (reported) {
    notes.push(label(reported === 1 ? "oneKnown" : "someOld").replace("{known}", count.format(reported)));
  } else if (coverage.legacy && !input) {
    notes.push(label("oldHint"));
  } else {
    notes.push(label("unknownHint"));
  }

  if (reported && input === 0) notes.push(label("noInputHint"));
  if (invalid) notes.push(label(invalid === 1 ? "invalidHint" : "invalidMany").replace("{n}", count.format(invalid)));
  return result;
}
