import { realpathSync } from "node:fs";
import path from "node:path";
import {
  loadInnocenceConfig,
  parseRuleSpec,
  type PolicyRule,
  type ProjectPermissionConfig,
} from "@innocenceharness/harness-permissions";
import type { HarnessPlugin } from "@innocenceharness/harness-electron";

interface ProjectRulesSubscription {
  /** 每个会话只写自己的快照，发布不能覆盖其他订阅者。 */
  rules: PolicyRule[];
  published: boolean;
}

// 只保留活会话订阅；最后一个会话退出后连同根键一起删除。
const projects = new Map<string, Set<ProjectRulesSubscription>>();

function canonicalRoot(workspaceRoot: string): string {
  let key = path.resolve(workspaceRoot);
  try {
    key = realpathSync.native(key);
  } catch {
    // 尚未挂载的工作区仍用规范化绝对路径，不能因此丢配置或改根。
  }
  key = path.normalize(key);
  return process.platform === "win32" ? key.toLowerCase() : key;
}

/** 保存与撤销严格校验。启动时配置有误只保留有效拒绝，等用户修复后再启用允许规则。 */
function parseProjectRules(
  workspaceRoot: string, config: ProjectPermissionConfig | undefined,
  onInvalid?: () => void,
): PolicyRule[] {
  const denies: PolicyRule[] = [];
  const allows: PolicyRule[] = [];
  let valid = true;
  function invalid() {
    if (!onInvalid) throw new Error("invalid project permission rule");
    valid = false;
    onInvalid();
  }
  for (const kind of ["deny", "allow"] as const) {
    const specs = config?.[kind];
    if (specs === undefined) continue;
    if (!Array.isArray(specs)) {
      invalid();
      continue;
    }
    const rules = kind === "deny" ? denies : allows;
    for (const spec of specs) {
      try {
        rules.push({ ...parseRuleSpec(spec, kind, workspaceRoot), source: "project" });
      } catch {
        invalid();
      }
    }
  }
  return valid ? [...denies, ...allows] : denies;
}

/** 保存或撤销成功后同步替换本项目规则；无活订阅时不保留悬空根。 */
export function publishProjectRules(workspaceRoot: string, config: ProjectPermissionConfig): void {
  // 先校验再通知；非法快照不能部分替换任一活会话。
  const rules = parseProjectRules(workspaceRoot, config);
  const subscriptions = projects.get(canonicalRoot(workspaceRoot));
  if (!subscriptions) return;
  for (const subscription of subscriptions) {
    subscription.rules = rules;
    subscription.published = true;
  }
}

/**
 * 项目权限规则作为会话插件：激活时现读磁盘并订阅，注册一个稳定包装规则。
 * 运行时只持有该包装，保存/撤销通过 publishProjectRules 原地替换其内部规则。
 */
export function projectRulesPlugin(workspaceRoot: string): HarnessPlugin {
  let root: string | undefined;
  let subscriptions: Set<ProjectRulesSubscription> | undefined;
  let subscription: ProjectRulesSubscription | undefined;
  let disposed = false;

  const unsubscribe = (): void => {
    if (!subscriptions || !subscription) return;
    subscriptions.delete(subscription);
    if (subscriptions.size === 0 && root) projects.delete(root);
    subscription = undefined;
  };

  return {
    name: "project-permission-rules",
    async activate(ctx) {
      if (disposed || root !== undefined) return;
      const key = canonicalRoot(workspaceRoot);

      // 先订阅再加载：加载期间到达的发布必须压过旧磁盘快照。
      let current = projects.get(key);
      if (!current) {
        current = new Set();
        projects.set(key, current);
      }
      const entry: ProjectRulesSubscription = { rules: [], published: false };
      current.add(entry);
      root = key;
      subscriptions = current;
      subscription = entry;

      let loaded: PolicyRule[];
      try {
        const config = await loadInnocenceConfig(key);
        loaded = parseProjectRules(workspaceRoot, config.permissions, () => {
          // 不记录规则原文或解析器消息：它们可能含路径内容。
          ctx.log("error", "invalid project permission rule");
        });
      } catch (error) {
        unsubscribe();
        root = undefined;
        throw error;
      }
      if (disposed) {
        unsubscribe();
        return;
      }
      if (!entry.published) entry.rules = loaded;

      const wrapper = {
        name: "project-permission-rules",
        source: "project" as const,
        match(call: Parameters<PolicyRule["match"]>[0]) {
          for (const rule of entry.rules) {
            const vote = rule.match(call);
            if (vote !== "skip") return vote;
          }
          return "skip";
        },
      };
      try {
        ctx.registerPolicyRule(wrapper);
      } catch (error) {
        unsubscribe();
        root = undefined;
        throw error;
      }
    },
    dispose() {
      if (disposed) return;
      disposed = true;
      unsubscribe();
      root = undefined;
      subscriptions = undefined;
    },
  };
}
