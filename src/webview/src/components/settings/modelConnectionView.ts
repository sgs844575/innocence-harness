import { useCallback, useEffect, useRef, useState } from "react";

export type ModelConnectionView =
  | { kind: "success"; modelId: string; latencyMs: number }
  | { kind: "failure"; code: string };

export function connectionFailureKey(code: string): { title: string; detail: string } {
  switch (code) {
    case "noUrl": return { title: "settings.models.test.missingUrl.title", detail: "settings.models.test.missingUrl.detail" };
    case "noKey": return { title: "settings.models.test.missingKey.title", detail: "settings.models.test.missingKey.detail" };
    case "noProfile":
    case "noModel": return { title: "settings.models.test.missingModel.title", detail: "settings.models.test.missingModel.detail" };
    case "auth": return { title: "settings.models.test.auth.title", detail: "settings.models.test.auth.detail" };
    case "unreachable": return { title: "settings.models.test.unreachable.title", detail: "settings.models.test.unreachable.detail" };
    case "modelNotFound": return { title: "settings.models.test.model.title", detail: "settings.models.test.model.detail" };
    case "format": return { title: "settings.models.test.format.title", detail: "settings.models.test.format.detail" };
    case "timeout": return { title: "settings.models.test.timeout.title", detail: "settings.models.test.timeout.detail" };
    case "unsupported": return { title: "settings.models.test.unsupported.title", detail: "settings.models.test.unsupported.detail" };
    default: return { title: "settings.models.test.generic.title", detail: "settings.models.test.generic.detail" };
  }
}

export function useModelConnectionRequest() {
  const [pending, setPending] = useState(false);
  const [receipt, setReceipt] = useState<ModelConnectionView | null>(null);
  const sequence = useRef(0);

  useEffect(() => () => { sequence.current += 1; }, []);

  const run = async (request: () => Promise<ModelConnectionView>): Promise<void> => {
    const current = ++sequence.current;
    setPending(true);
    setReceipt(null);
    try {
      const result = await request();
      if (sequence.current !== current) return;
      setReceipt(result);
    } catch {
      if (sequence.current !== current) return;
      setReceipt({ kind: "failure", code: "unknown" });
    } finally {
      if (sequence.current === current) setPending(false);
    }
  };

  const reset = useCallback(() => {
    sequence.current += 1;
    setPending(false);
    setReceipt(null);
  }, []);

  return { pending, receipt, run, reset };
}

export function modelRateSummary(
  t: (key: string) => string,
  model: { priceInput?: number; priceCachedInput?: number; priceOutput?: number },
): { text: string; title: string } {
  const values = [model.priceInput, model.priceCachedInput, model.priceOutput];
  if (values.every((value) => value === undefined)) {
    const text = t("settings.models.rates.summaryUnset");
    return { text, title: text };
  }
  const display = values.map((value) => value === undefined ? "—" : String(value));
  return {
    text: t("settings.models.rates.summarySet")
      .replace("{input}", display[0]!)
      .replace("{cached}", display[1]!)
      .replace("{output}", display[2]!),
    title: t("settings.models.rates.summaryTitle")
      .replace("{input}", display[0]!)
      .replace("{cached}", display[1]!)
      .replace("{output}", display[2]!),
  };
}
