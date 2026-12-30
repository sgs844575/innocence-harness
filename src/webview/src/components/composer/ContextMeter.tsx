// 上下文容量指示器：18px 常显环（阈值三档色）+ 点击弹出容量明细清单弹层。
// 颜色全部取语义 token（accent/tool-warn/tool-err/border），弹层复用 Popover。
import { useEffect, useId, useRef, useState } from "react";
import { Popover } from "../ui/Popover";
import type { ChatContextUsageSnapshot } from "../../../../shared/ipc";
import { cacheReadout } from "./cacheReadout";
import "./contextMeter.css";

interface Props {
  t: (key: string) => string;
  snapshot: ChatContextUsageSnapshot | null;
  /** 测试与故事板用受控展开：false = 不渲染；true = 跳过 Radix 直接渲染弹层面板；
   *  undefined = 生产形态，由 Popover 自管开合。 */
  open?: boolean;
}

const RING_RADIUS = 7;
const RING_CIRCUMFERENCE = 2 * Math.PI * RING_RADIUS;

// 阈值分档（单一来源）：<60% 蓝 / 60–85% 警示橙 / ≥85% 危险红。
export type ContextAccentTier = "accent" | "warn" | "err";

/** 测试锚点：占用比例 → 分档名，渲染用色由它派生。 */
export function contextAccentClass(pct: number): ContextAccentTier {
  if (pct >= 0.85) return "err";
  if (pct >= 0.6) return "warn";
  return "accent";
}

/** 档位 → 弧色 token 映射。 */
const TIER_VAR: Record<ContextAccentTier, string> = {
  accent: "var(--color-accent)",
  warn: "var(--color-tool-warn)",
  err: "var(--color-tool-err)",
};

/** 占用比例 → 弧色 token（contextAccentClass 分档派生，无平行阈值链）。 */
export function contextAccentVar(pct: number): string {
  return TIER_VAR[contextAccentClass(pct)];
}

/** 容量一行使用紧凑格式，缓存分子与分母保留完整数字。 */
export function formatTokenCount(value: number, locale = "zh-CN"): string {
  if (value >= 100_000_000) return (value / 100_000_000).toFixed(1).replace(/\.0$/, "") + (locale === "en-US" ? " × 100M" : "亿");
  if (locale !== "en-US" && value >= 10_000) return `${(value / 10_000).toFixed(1).replace(/\.0$/, "")}万`;
  if (value >= 1_000) return `${(value / 1_000).toFixed(1).replace(/\.0$/, "")}k`;
  return String(value);
}

function visible(snapshot: Props["snapshot"]) {
  if (!snapshot || typeof snapshot !== "object" || snapshot.cacheOnly ||
    !Number.isSafeInteger(snapshot.inputTokens) || snapshot.inputTokens < 0) return null;
  return snapshot;
}

function windowSize(snapshot: Props["snapshot"]) {
  const value = snapshot?.contextWindow;
  return value && Number.isSafeInteger(value) && value > 0 ? value : undefined;
}

function fraction(snapshot: Props["snapshot"]) {
  const limit = windowSize(snapshot);
  return snapshot && limit ? snapshot.inputTokens / limit : 0;
}

export function contextPercent(snapshot?: Props["snapshot"]): number {
  return Math.min(100, Math.round(fraction(visible(snapshot ?? null)) * 100));
}

function Ring({ pct }: { pct: number }): React.JSX.Element {
  const color = contextAccentVar(pct);
  const dash = Math.max(0, Math.min(1, pct)) * RING_CIRCUMFERENCE;
  return (
    <svg width={18} height={18} viewBox="0 0 18 18" style={{ transform: "rotate(-90deg)" }} aria-hidden>
      <circle cx={9} cy={9} r={RING_RADIUS} fill="none" strokeWidth={2.5} style={{ stroke: "var(--color-border)" }} />
      {/* dash 为 0 时不渲染弧：round 线帽 + 零长虚线会在 Chromium 画出一粒圆点。 */}
      {dash > 0 && (
        <circle
          cx={9}
          cy={9}
          r={RING_RADIUS}
          fill="none"
          strokeWidth={2.5}
          strokeLinecap="round"
          style={{ stroke: color, strokeDasharray: `${dash} ${RING_CIRCUMFERENCE}` }}
        />
      )}
    </svg>
  );
}

// 分类行键：渲染前过滤零值并按 token 占比降序。
const CATEGORY_KEYS = [
  ["mcpTools", "chat.contextMeter.mcpTools"],
  ["systemTools", "chat.contextMeter.systemTools"],
  ["messages", "chat.contextMeter.messages"],
  ["other", "chat.contextMeter.other"],
  ["skills", "chat.contextMeter.skills"],
  ["systemPrompt", "chat.contextMeter.systemPrompt"],
] as const;

function CachePanel({ t, cache }: { t: Props["t"]; cache: ChatContextUsageSnapshot["cache"] }) {
  const { ratio, input, read, coverage, notes } = cacheReadout(cache, t);
  return <div className="context-meter-cache" data-testid="context-cache">
    <div className="context-meter-title">
      <strong>{t("chat.contextMeter.readRatio")}</strong>
      <span className="context-meter-digit context-meter-share" data-testid="context-cache-ratio">{ratio}</span>
    </div>
    {input !== undefined && read !== undefined && <>
      <div className="context-meter-metric">
        <span>{t("chat.contextMeter.denom")}</span>
        <span className="context-meter-digit" data-testid="context-cache-input">{input}</span>
      </div>
      <div className="context-meter-metric">
        <span>{t("chat.contextMeter.numer")}</span>
        <span className="context-meter-digit" data-testid="context-cache-read">{read}</span>
      </div>
    </>}
    <div className="context-meter-hint">
      {coverage && <span data-testid="context-cache-coverage">{coverage}</span>}
      {notes.length > 0 && <span data-testid="context-cache-note">
        {notes.map(note => <span key={note}>{note}</span>)}
      </span>}
    </div>
  </div>;
}

function MeterPanel({ t, snapshot, titleId }: Props & { titleId: string }) {
  const title = <strong id={titleId}>{t("chat.contextMeter.title")}</strong>;
  if (!snapshot) return <>{title}<p className="context-meter-hint">{t("chat.contextMeter.unavailable")}</p></>;
  const limit = windowSize(snapshot);
  const pct = fraction(snapshot);
  const locale = t("chat.contextMeter.locale");
  const categories = CATEGORY_KEYS
    .map(([field, key]) => ({ field, key, value: snapshot.breakdown?.[field] }))
    .filter(c => Number.isSafeInteger(c.value) && c.value > 0 && c.value <= snapshot.inputTokens)
    .sort((a, b) => b.value - a.value);
  return <>
    <div className="context-meter-title">
      {title}
      <span className="context-meter-digit">
        {formatTokenCount(snapshot.inputTokens, locale)} / {limit ? formatTokenCount(limit, locale) : "—"}
        {limit && ` (${(pct * 100).toFixed(1)}%)`}
      </span>
    </div>
    <div className="context-meter-track" aria-hidden>
      <i style={{ width: Math.min(100, pct * 100) + "%", background: contextAccentVar(pct) }} />
    </div>
    {categories.map(c =>
      <div key={c.field} data-testid="context-category-row" className="context-meter-row">
        <i aria-hidden />
        <span>{t(c.key)}</span>
        <span className="context-meter-digit">{((c.value / snapshot.inputTokens) * 100).toFixed(1)}%</span>
      </div>)}
    <CachePanel t={t} cache={snapshot.cache} />
  </>;
}

// 触发钮组件：透传额外 props/ref（Radix asChild 经 Slot 合并 aria/事件到钮上）。
function MeterTrigger({
  t,
  pct,
  ...rest
}: { t: (key: string) => string; pct: number } & React.ComponentPropsWithRef<"button">): React.JSX.Element {
  return (
    <button
      type="button"
      data-testid="chat-context-meter"
      aria-label={t("chat.contextMeter.trigger")}
      title={t("chat.contextMeter.trigger")}
      className="context-meter-trigger"
      {...rest}
    >
      <Ring pct={pct} />
    </button>
  );
}

export function ContextMeter({ t, snapshot, open }: Props): React.JSX.Element | null {
  const titleId = useId();
  const trigger = useRef<HTMLButtonElement>(null);
  const [expanded, setExpanded] = useState(false);
  const [edge, setEdge] = useState(16);
  useEffect(() => {
    if (!expanded) return;
    const resize = () => setEdge(window.innerWidth < 760 ? 16 : 24);
    resize();
    window.addEventListener("resize", resize);
    return () => window.removeEventListener("resize", resize);
  }, [expanded]);
  function close() {
    setExpanded(false);
    trigger.current?.focus({ preventScroll: true });
  }
  if (open === false) return null;
  const usage = visible(snapshot);
  const panel = <MeterPanel t={t} snapshot={usage} titleId={titleId} />;
  const attrs = { "data-testid": "context-meter-panel", "aria-labelledby": titleId };
  const classes = "context-meter-panel scrollbar-thin app-no-drag";
  if (open === true) return <div role="dialog" className={classes} {...attrs}>{panel}</div>;
  return (
    <Popover
      open={expanded} onOpenChange={setExpanded}
      contentClassName={classes}
      contentProps={{
        ...attrs,
        collisionPadding: edge,
        onCloseAutoFocus: event => event.preventDefault(),
        onEscapeKeyDown: event => {
          event.preventDefault();
          if (!event.isComposing && !event.repeat && event.keyCode !== 229) close();
        },
        onKeyDown: event => {
          if (event.key !== "Tab" || event.altKey || event.ctrlKey || event.metaKey) return;
          event.preventDefault();
          close();
        },
      }}
      trigger={<MeterTrigger ref={trigger} t={t} pct={fraction(usage)}
        onKeyDown={event => {
          if ((event.key === " " || event.key === "Enter") &&
              (event.repeat || event.nativeEvent.isComposing || event.keyCode === 229)) event.preventDefault();
        }} />}
    >
      {panel}
    </Popover>
  );
}
