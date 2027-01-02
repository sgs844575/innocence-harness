// 窗口顶栏（48px，无边框拖拽区）：左段 logo（折叠侧栏）；
// 会话态显示 标题 → 项目胶囊 → 分支胶囊 → … 菜单；右端提交按钮 + 编辑器芯片 +
// dock 开关 + 应用菜单（⌄）+ 窗口控制。落地态中段留空。纯 props-in/events-out。
import { useShortcuts } from "../state/shortcuts";
import { useEffect, useRef, useState, type ReactNode } from "react";
import { ChevronDown, Code, FolderGit2, GitBranch, MoreHorizontal, PanelRightClose, PanelRightOpen, SquareTerminal } from "lucide-react";
import logoUrl from "../../../../logo.svg";
import { TITLEBAR_INLINE_TOOLS_MIN } from "../state/shellLayout";
import { WindowControls } from "./WindowControls";
import type { SearchHit } from "../../../shared/sessionSearchIpc";
import { SearchTitle } from "./chat/SearchExcerpt";

export interface TitleBarMenuItem {
  id: string;
  label: string;
  onSelect?: () => void;
  disabled?: boolean;
  /** 辅助说明（aria-description），如暂不可用的原因。 */
  description?: string;
  /** 项前渲染分隔线。 */
  separatorBefore?: boolean;
}

interface Props {
  t: (key: string) => string;
  platform?: string;
  sidebarOpen: boolean;
  onToggleSidebar: () => void;
  landing: boolean;
  title?: string;
  searchHit?: SearchHit;
  project?: string;
  branch?: string | null;
  /** 分支胶囊位（分支面板等交互内容）；缺省渲染静态分支胶囊。 */
  branchSlot?: ReactNode;
  /** 会话态提交按钮（App 注入 Git 语义与回调）；落地/设置等页面不渲染。 */
  commitSlot?: ReactNode;
  /** 「…」菜单项（缺省 = 按钮不渲染）。 */
  menuItems?: TitleBarMenuItem[];
  onOpenExternalEditor?: () => void;
  externalEditor?: ReactNode;
  /** 右侧 dock（子代理面板）开关；缺省不渲染该按钮。 */
  dockOpen?: boolean;
  onToggleDock?: () => void;
  /** 顶栏终端钮：开关 dock 并直达终端标签；缺省不渲染。 */
  terminalActive?: boolean;
  onToggleTerminal?: () => void;
  /** 应用菜单（⌄）位（AppMenu 交互内容）；渲染在窗口控制左侧，缺省不渲染。 */
  appMenu?: ReactNode;
  pendingEntry?: ReactNode;
}

const pill =
  "app-no-drag ml-3 flex h-7 items-center gap-2 rounded-full bg-(--color-raised) px-3 whitespace-nowrap text-(--color-foreground)";

function toolLayout() {
  return window.innerWidth >= TITLEBAR_INLINE_TOOLS_MIN ? "inline" : window.innerWidth <= 430 ? "compact" : "normal";
}

export function TitleBar({
  t,
  platform,
  sidebarOpen,
  onToggleSidebar,
  landing,
  title,
  searchHit,
  project,
  branch,
  branchSlot,
  commitSlot,
  menuItems,
  onOpenExternalEditor,
  externalEditor,
  dockOpen,
  onToggleDock,
  terminalActive,
  onToggleTerminal,
  appMenu,
  pendingEntry,
}: Props): React.JSX.Element {
  const menuRef = useRef<HTMLDetailsElement>(null);
  const [tools, setTools] = useState(toolLayout);
  const shortcut = useShortcuts().label("terminal");
  const inlineTools = tools === "inline";
  const editorInMenu = !!pendingEntry && tools === "compact" && !landing && !!menuItems?.length;
  useEffect(() => {
    const onResize = (): void => setTools(toolLayout());
    window.addEventListener("resize", onResize);
    return () => window.removeEventListener("resize", onResize);
  }, []);
  const editor = externalEditor ?? <button
    type="button"
    aria-label={t("titlebar.externalEditor")}
    title={t("titlebar.externalEditor")}
    disabled={onOpenExternalEditor === undefined}
    onClick={onOpenExternalEditor}
    className="app-no-drag mr-2 flex h-8 shrink-0 items-center gap-1 rounded-lg bg-(--color-raised) px-2.5 text-(--color-foreground) hover:bg-(--color-hover) disabled:opacity-40"
  >
    <Code size={15} strokeWidth={1.5} />
    <ChevronDown size={12} className="text-(--color-muted)" />
  </button>;
  return (
    <header className={"app-drag relative z-30 flex h-12 min-w-0 shrink-0 items-stretch" + (pendingEntry ? " titlebar-pending" : "")}>
      {/* 左段：侧栏展开时透明落于灰色页面（直通窗顶）；收缩时并入主区。
          折叠宽与全高 46px 开关一致，不再为已删除的前进/后退留空。 */}
      <div
        className={`app-no-drag flex h-full shrink-0 items-center transition-[width,background-color] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
          sidebarOpen
            ? "w-(--layout-sidebar-width) [@media(max-width:760px)]:w-(--layout-titlebar-hit) [@media(max-width:760px)]:bg-(--color-background)"
            : "w-(--layout-titlebar-hit) bg-(--color-background)"
        }`}
      >
        {/* 侧栏开关：与窗口控制同规格的全高 46px 命中区，贴左缘。 */}
        <button
          type="button"
          onClick={onToggleSidebar}
          aria-label={sidebarOpen ? t("sidebar.close") : t("sidebar.open")}
          aria-pressed={sidebarOpen}
          title={sidebarOpen ? t("sidebar.close") : t("sidebar.open")}
          className="grid w-(--layout-titlebar-hit) shrink-0 self-stretch place-items-center hover:bg-(--color-hover)"
        >
          <img src={logoUrl} alt="" className="size-[15px] rounded-[3px]" />
        </button>
      </div>

      {/* 右段：与 main 同色同描边，侧栏展开时左上 6px 圆角。 */}
      <div
        className={`flex min-w-0 flex-1 items-center bg-(--color-background) transition-[border-radius] duration-(--duration-fast) ease-(--ease-smooth-out) motion-reduce:transition-none ${
          sidebarOpen
            ? "rounded-tl-(--radius-shell) border-l-[length:var(--layout-frame-border-width)] border-t-[length:var(--layout-frame-border-width)] border-r-[length:var(--layout-frame-border-width)] border-(--color-border) shadow-(--shadow-frame) [@media(max-width:760px)]:rounded-none [@media(max-width:760px)]:border-0 [@media(max-width:760px)]:shadow-none"
            : "rounded-none border-0 shadow-none"
        }`}
      >
      {!landing && (
        <div className="app-no-drag titlebar-current flex min-w-0 flex-1 items-center gap-2 pl-4">
          {title && (searchHit?.source === "title" ? <SearchTitle title={title} hit={searchHit} /> :
            <span className="min-w-0 truncate font-(--font-weight-emphasis) whitespace-nowrap text-(--color-foreground-strong)" title={title}>
              {title}
            </span>
          )}
          {project && (
            /* 项目胶囊：静态展示（无下拉箭头），文字在胶囊内上下左右居中。 */
            <span className={`${pill} titlebar-project min-w-0 justify-center`} title={`${t("titlebar.project")} ${project}`}>
              <FolderGit2 size={14} strokeWidth={1.3} className="shrink-0 text-(--color-muted)" />
              <span className="min-w-0 max-w-[180px] truncate text-center leading-7">{project}</span>
            </span>
          )}
          {(branchSlot ?? branch) && (
            <div className="flex shrink-0 items-center [@media(max-width:900px)]:hidden">
              {branchSlot ??
                (branch && (
                  <span className={pill} title={branch}>
                    <GitBranch size={14} strokeWidth={1.3} className="shrink-0 text-(--color-muted)" />
                    <span className="max-w-[140px] truncate font-mono">{branch}</span>
                    <ChevronDown size={12} className="text-(--color-faint)" />
                  </span>
                ))}
            </div>
          )}
          {menuItems && menuItems.length > 0 && (
            <details ref={menuRef} className="relative ml-2 shrink-0">
              <summary
                aria-label={t("titlebar.menu.open")}
                title={t("titlebar.menu.open")}
                className="grid size-8 cursor-pointer list-none place-items-center rounded-lg text-(--color-muted) hover:bg-(--color-hover) hover:text-(--color-foreground) [&::-webkit-details-marker]:hidden"
              >
                <MoreHorizontal size={16} />
              </summary>
              <div role="menu" data-state="open" className="dropdown-in origin-top-left absolute left-0 top-9 z-50 min-w-44 rounded-(--radius-pop) border border-(--color-border) bg-(--color-popup) p-1 shadow-(--shadow-pop)">
                {editorInMenu && editor && <div className="flex items-center justify-between gap-2 border-b border-(--color-hairline) py-1.5 pl-2.5">
                  <span className="whitespace-nowrap">{t("titlebar.externalEditor")}</span>
                  {editor}
                </div>}
                {menuItems.map((item) => (
                  <div key={item.id}>
                    {item.separatorBefore && <div className="mx-1 my-1 h-px bg-(--color-hairline)" role="separator" />}
                    <button
                      type="button"
                      role="menuitem"
                      disabled={item.disabled}
                      aria-description={item.description}
                      title={item.disabled ? item.description : undefined}
                      onClick={() => {
                        menuRef.current?.removeAttribute("open");
                        item.onSelect?.();
                      }}
                      className="block w-full rounded-md px-3 py-1.5 text-left text-(--color-foreground) hover:bg-(--color-hover) disabled:cursor-not-allowed disabled:opacity-45 disabled:hover:bg-transparent"
                    >
                      {item.label}
                    </button>
                  </div>
                ))}
              </div>
            </details>
          )}
        </div>
      )}

      {!landing && commitSlot}

      <div className="ml-auto flex shrink-0 items-center">
      {pendingEntry}
      {/* 右簇：提交按钮（App 注入）+ 编辑器芯片（未配置时禁用）+ dock 开关（会话态）+ 自绘窗口控制。 */}
      {!editorInMenu && editor}
      {!landing && inlineTools && onToggleTerminal && (
        <button
          type="button"
          onClick={onToggleTerminal}
          aria-label={t("titlebar.terminal")}
          aria-pressed={terminalActive === true}
          title={shortcut ? `${t("titlebar.terminal")} (${shortcut})` : t("titlebar.terminal")}
          className={`app-no-drag mr-2 grid size-8 shrink-0 place-items-center rounded-lg hover:bg-(--color-hover) ${
            terminalActive ? "bg-(--color-selected) text-(--color-foreground)" : "text-(--color-muted) hover:text-(--color-foreground)"
          }`}
        >
          <SquareTerminal size={15} strokeWidth={1.5} />
        </button>
      )}
      {!landing && inlineTools && onToggleDock && (
        <button
          type="button"
          onClick={onToggleDock}
          aria-label={t("titlebar.dock")}
          aria-pressed={dockOpen === true}
          title={t("titlebar.dock")}
          className={`app-no-drag mr-2 grid size-8 shrink-0 place-items-center rounded-lg hover:bg-(--color-hover) ${
            dockOpen ? "bg-(--color-selected) text-(--color-foreground)" : "text-(--color-muted) hover:text-(--color-foreground)"
          }`}
        >
          {/* 参考形态：关 = PanelRightOpen（展开），开 = PanelRightClose（收合）。 */}
          {dockOpen ? (
            <PanelRightClose size={15} strokeWidth={1.5} />
          ) : (
            <PanelRightOpen size={15} strokeWidth={1.5} />
          )}
        </button>
      )}
      {appMenu}
      <WindowControls platform={platform} />
      </div>
      </div>
    </header>
  );
}
