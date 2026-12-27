import { Component, type ReactNode } from "react";
import { CircleAlert } from "lucide-react";

// 外部组件的渲染异常只替换该插槽，保留宿主导航和退出入口。
export class PluginBoundary extends Component<{ children: ReactNode; fallback: ReactNode }, { failed: boolean }> {
  state = { failed: false };

  static getDerivedStateFromError() {
    return { failed: true };
  }

  render(): ReactNode {
    return this.state.failed ? this.props.fallback : this.props.children;
  }
}

export function PluginContent({ render: View, t }: { render: () => ReactNode; t: (key: string) => string }) {
  return (
    <PluginBoundary fallback={(
      <p role="alert" className="flex items-center gap-1.5 text-(--color-foreground)">
        <CircleAlert size={15} strokeWidth={1.5} className="shrink-0 text-(--color-tool-err)" aria-hidden />
        {t("plugin.view.failed")}
      </p>
    )}>
      <div><View /></div>
    </PluginBoundary>
  );
}
