import { useEffect, useRef, useState, type CSSProperties } from "react";

/** 超长单行文本：右缘覆盖层渐隐，不给文字或滚动容器加遮罩。 */
export function OverflowFade({
  text,
  className = "",
  fadeColor = "var(--color-background)",
}: {
  text: string;
  className?: string;
  /** 语义色令牌；侧栏可传 var(--color-sidebar)。 */
  fadeColor?: string;
}): React.JSX.Element {
  const textRef = useRef<HTMLSpanElement>(null);
  const [overflow, setOverflow] = useState(false);

  useEffect(() => {
    const element = textRef.current;
    if (!element) return;
    const measure = (): void => {
      setOverflow(element.scrollWidth > element.clientWidth + 0.5);
    };
    measure();
    window.addEventListener("resize", measure);
    const observer = typeof ResizeObserver === "undefined" ? undefined : new ResizeObserver(measure);
    observer?.observe(element);
    return () => {
      window.removeEventListener("resize", measure);
      observer?.disconnect();
    };
  }, [text]);

  return (
    <span
      title={text}
      className={`relative min-w-0 flex-1 overflow-hidden ${className}`.trim()}
    >
      <span
        ref={textRef}
        data-testid="overflow-fade-text"
        className="block w-full whitespace-nowrap"
      >
        {text}
      </span>
      {overflow && (
        <span
          data-testid="overflow-fade-edge"
          aria-hidden
          className="pointer-events-none absolute inset-y-0 right-0 w-4"
          style={
            {
              "--overflow-fade-color": fadeColor,
              background:
                "linear-gradient(to right, rgb(from var(--overflow-fade-color) r g b / 0), var(--overflow-fade-color))",
            } as CSSProperties
          }
        />
      )}
    </span>
  );
}
