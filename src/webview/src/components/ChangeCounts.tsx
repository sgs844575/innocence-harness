/** 跨面共用的 +A −B；可访问描述统一走 changes.lines。 */
export function ChangeCounts({
  t,
  additions,
  deletions,
  className = "",
  showZero = true,
}: {
  t: (key: string) => string;
  additions: number;
  deletions: number;
  className?: string;
  showZero?: boolean;
}): React.JSX.Element {
  const label = t("changes.lines")
    .replace("{a}", String(additions))
    .replace("{d}", String(deletions));
  return (
    <span
      role="img"
      aria-label={label}
      className={`inline-flex shrink-0 items-center gap-1 font-mono text-(length:--font-size-meta) leading-none whitespace-nowrap tabular-nums ${className}`.trim()}
    >
      {(showZero || additions !== 0) && (
        <span className="text-(--color-diff-add)" aria-hidden>
          +{additions}
        </span>
      )}
      {(showZero || deletions !== 0) && (
        <span className="text-(--color-diff-del)" aria-hidden>
          −{deletions}
        </span>
      )}
    </span>
  );
}
