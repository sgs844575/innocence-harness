import { memo } from "react";
import { Streamdown, defaultRehypePlugins } from "streamdown";
import { useMarkdownAppearance } from "./markdownAppearance";
import { markdownMatch, type MarkdownMatch } from "./markdownMatch";

/** 代码外观（外观设置）：浅色/深色高亮主题对 + 行号开关。 */
export interface CodeAppearance {
  light: string;
  dark: string;
  lineNumbers: boolean;
}

/** Markdown 渲染（streamdown）；animated 用于流式尾段。
 *  高亮经 plugins.code 注入（streamdown 无内置高亮器）；主题对变更 →
 *  新插件引用 → streamdown 重算上下文并重新高亮。
 *  Mermaid 插件（plugins.mermaid）按 HTML 根 .dark 类选择主题；类名
 *  变化时刷新插件引用，触发已有的 mermaid 块重新渲染。 */
export const MarkdownView = memo(function MarkdownView({
  source,
  animated,
  code,
  controls,
  search,
}: {
  source: string;
  animated?: boolean;
  code?: CodeAppearance;
  controls?: boolean;
  search?: MarkdownMatch;
}): React.JSX.Element {
  const appearance = useMarkdownAppearance(code);
  return (
    <div className="msg-body">
      <Streamdown
        // 渲染器 memo 未比较 controls；显式切换时重挂一次，保证旧控件立即移除或恢复。
        key={String(controls) + (search?.hit.key ?? "")}
        animated={animated && !search}
        mode={animated && !search ? "streaming" : "static"}
        rehypePlugins={search ? [...Object.values(defaultRehypePlugins), [markdownMatch, search]] : undefined}
        plugins={appearance}
        controls={controls}
        {...(code ? { lineNumbers: code.lineNumbers } : {})}
      >
        {source}
      </Streamdown>
    </div>
  );
});
