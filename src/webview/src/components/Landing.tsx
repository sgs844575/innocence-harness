// 落地页：品牌标识 + 38px 时间问候语 + 副标题 + 居中输入卡 + 状态行 + 建议卡片。
import { GitBranch } from "lucide-react";
import logoUrl from "../../../../logo.svg";
import type { AttachmentPart, ChatContextUsageSnapshot, HarnessSettings } from "../../../shared/ipc";
import { Composer, type ComposerDraft } from "./Composer";
import { ProjectPicker } from "./composer/ProjectPicker";
import { QuickActions } from "./QuickActions";
import { landingOwner, type LandingSource } from "./landing/useLandingInput";
import { LandingStatusRow } from "./landing/LandingStatusRow";
import { activeModelVision } from "../lib/modelVision";
import { greetingKeyForHour } from "../lib/time";
import type { ComposerDrafts } from "../state/composerDrafts";
import type { RecentProject } from "../state/useSessions";

interface Props {
  t: (key: string) => string;
  appName: string;
  pendingProject: string;
  /** 落地态项目根的 Git 分支（null = 非仓库/未检测，隐藏分支胶囊）。 */
  branch: string | null;
  recentProjects: RecentProject[];
  onPickProject: (workspaceRoot: string) => void;
  onOpenProjectDir: () => void;
  settings: HarnessSettings | null;
  streaming: boolean;
  onPatchSettings: (patch: Partial<HarnessSettings>) => void;
  onSend: (text: string, attachments: AttachmentPart[]) => void | Promise<void>;
  onStop: () => void;
  draft?: ComposerDraft;
  composerDrafts?: ComposerDrafts;
  draftSource?: LandingSource;
  draftFallback?: string;
  onQuickPick: (prompt: string) => void;
  onManageModels?: () => void;
  /** 落地页上下文容量快照；缺省显示 0% 灰环。 */
  contextUsage?: ChatContextUsageSnapshot | null;
}

export function Landing({
  t,
  appName,
  pendingProject,
  branch,
  recentProjects,
  onPickProject,
  onOpenProjectDir,
  settings,
  streaming,
  onPatchSettings,
  onSend,
  onStop,
  draft,
  composerDrafts,
  draftSource = "chat",
  draftFallback,
  onQuickPick,
  onManageModels,
  contextUsage,
}: Props): React.JSX.Element {
  const owner = composerDrafts && landingOwner(draftSource, pendingProject, draftFallback ?? settings?.workspaceRoot);
  return (
    <div className="relative flex h-full min-w-0 flex-1 flex-col items-center justify-center overflow-y-auto px-6 py-8 [@media(max-height:760px)]:justify-start [@media(max-height:760px)]:py-4">
      <div className="w-full max-w-(--layout-composer-max)">
        <header className="stagger-in flex flex-col items-center text-center" style={{ "--i": 0 } as React.CSSProperties}>
          <img
            src={logoUrl}
            alt={appName}
            title={appName}
            className="mb-4 size-12 shrink-0 drop-shadow-(--shadow-brand) [@media(max-height:760px)]:mb-3 [@media(max-height:760px)]:size-10"
          />
          <h1
            id="landing-title"
            className="text-(length:--font-size-display) font-(--font-weight-strong) leading-(--line-height-display) tracking-(--tracking-display) text-(--color-foreground-strong) [@media(max-height:760px)]:text-(length:--font-size-display-compact)"
          >
            {t(greetingKeyForHour(new Date().getHours()))}
          </h1>
          <p className="mt-3 max-w-[58ch] text-(length:--font-size-body) leading-(--line-height-body) text-(--color-muted) [@media(max-height:760px)]:mt-2">
            {t("landing.subtitle")}
          </p>
        </header>

        <div className="stagger-in mt-7 w-full [@media(max-height:760px)]:mt-5" style={{ "--i": 1 } as React.CSSProperties}>
          <Composer
            t={t}
            mode="landing"
            key={owner}
            sessionId={owner}
            composerDrafts={composerDrafts}
            streaming={streaming}
            settings={settings}
            onPatchSettings={onPatchSettings}
            onSend={onSend}
            onStop={onStop}
            workspaceRoot={pendingProject}
            draft={draft}
            onManageModels={onManageModels}
            visionSupported={activeModelVision(settings)}
            header={
              <div className="flex min-w-0 items-center gap-2 [&>button]:h-(--layout-control-height) [&>button]:rounded-(--radius-pill) [&>button]:border [&>button]:border-(--color-hairline) [&>button]:bg-(--color-surface) [&>button]:px-2 [&>button]:text-(length:--font-size-small) [&>button]:text-(--color-muted) [&>button]:transition-colors [&>button]:duration-(--duration-quick) [&>button]:ease-(--ease-smooth-out) [&>button:hover]:border-(--color-border-hover) [&>button:hover]:bg-(--color-hover) [&>button:hover]:text-(--color-foreground) [&>button>svg:first-child]:size-(--icon-size-sm) [&>button>svg:last-child:not(:first-child)]:size-(--icon-size-xs)">
                <ProjectPicker
                  t={t}
                  value={pendingProject}
                  recent={recentProjects}
                  onSelect={onPickProject}
                  onOpenProject={onOpenProjectDir}
                />
                {branch && (
                  <span className="inline-flex h-(--layout-control-height) shrink-0 items-center gap-1.5 rounded-(--radius-pill) border border-(--color-hairline) bg-(--color-surface) px-2 text-(length:--font-size-small) text-(--color-muted)">
                    <GitBranch size={16} strokeWidth={1.5} />
                    <span className="max-w-[240px] truncate font-mono text-(--color-foreground)" title={branch}>{branch}</span>
                  </span>
                )}
              </div>
            }
          />
          <LandingStatusRow t={t} workspaceRoot={pendingProject} contextUsage={contextUsage} />
        </div>
        <QuickActions t={t} onPick={onQuickPick} />
      </div>
    </div>
  );
}
