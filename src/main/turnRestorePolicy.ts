import { checkedFilePath } from "@innocenceharness/secure-storage-node";
import type { SessionSpineSuite } from "@innocenceharness/harness-electron";
import type { PermissionMode, PolicyRule } from "@innocenceharness/harness-permissions";
import type { StoredTurnReview } from "@innocenceharness/task-workspace";
import { readProjectRules } from "./projectRuleStore";

export interface TurnRestorePolicyPorts {
  permissions(): Promise<SessionSpineSuite["permissions"]>;
  mode(): PermissionMode;
  rules(sessionId: string): readonly PolicyRule[];
}

type Phase = "read" | "preview" | "approve";

/** 还原是独立的用户写入。只继承拒绝约束，每次通过单独的询问边界。 */
export function createTurnRestorePolicy(ports: TurnRestorePolicyPorts) {
  return createPolicy(ports, readProjectRules);
}

/** 清单内可复用同一项目规则快照。仅开放预览检查，批准与写入必须重新读取。 */
export async function approvalListingPolicy(ports: TurnRestorePolicyPorts, sessionId: string, root: string) {
  const config = await readProjectRules(root);
  const permissions = await ports.permissions();
  const rules = [...ports.rules(sessionId)];
  const permit = createPolicy({
    mode: ports.mode, permissions: async () => permissions, rules: () => rules,
  }, async () => config);
  return {
    version: config.version,
    check(name: "Write" | "Edit", path: string, args: Readonly<Record<string, unknown>>) {
      return permit({
        sessionId, routeId: "main", workspaceRoot: root,
        files: [{ path, sources: [name === "Write" ? "write" : "edit"] }],
      }, [path], "preview", { name, args });
    },
  };
}

function createPolicy(ports: TurnRestorePolicyPorts, read: typeof readProjectRules) {
  return async function permit(
    record: Pick<StoredTurnReview, "sessionId" | "routeId" | "workspaceRoot"> & {
      files: readonly Pick<StoredTurnReview["files"][number], "path" | "sources">[];
    },
    paths: readonly string[], phase: Phase,
    original?: { name: "Write" | "Edit"; args: Readonly<Record<string, unknown>> },
  ): Promise<boolean> {
    if (!paths.length || new Set(paths).size !== paths.length || record.routeId !== "main") return false;
    try {
      const root = record.workspaceRoot;
      const permissions = await ports.permissions();
      const config = await read(root);
      const mode = ports.mode();
      const allowedPaths = new Set(paths);
      const service = permissions.createPermissionsService({
        mode: mode === "plan" ? "plan" : "ask", workspaceRoot: root,
        validateResource: async (resource) => {
          if (resource.kind !== "path" || !allowedPaths.has(resource.scope)) throw new Error("Unknown review resource");
          await checkedFilePath(root, resource.scope);
        },
        decider: {
          // 预览只能确认请求可以进入审批。明确批准由命令端消费本次票据后才传入。
          ask: async ({ resource }) => resource.action === "read" || phase === "approve" ? "allow" : "deny",
        },
      });
      for (const spec of config.deny) service.registerPolicyRule(permissions.parseRuleSpec(spec, "deny"));
      for (const rule of ports.rules(record.sessionId)) {
        service.registerPolicyRule({
          name: rule.name, match: (call) => rule.match(call) === "deny" ? "deny" : "skip",
        });
      }
      for (const path of paths) {
        const file = record.files.find((item) => item.path === path);
        if (!file) return false;
        const tools = ["Read"];
        if (phase !== "read") {
          if (original) tools.push(original.name);
          else {
            tools.push("Write");
            if (file.sources.includes("edit")) tools.push("Edit");
          }
        }
        for (const toolName of tools) {
          const readOnly = toolName === "Read";
          const outcome = await service.engine.resolve({
            toolName, args: !readOnly && original ? structuredClone(original.args) : { path },
            resource: { kind: "path", action: readOnly ? "read" : "write", scope: path },
            origin: { kind: "main", routeId: record.routeId },
          }, { readOnly, sideEffect: readOnly ? "none" : "paths" });
          if (readOnly) {
            if (outcome.decision !== "allow") return false;
          } else if (outcome.via !== "ask" || outcome.decision !== (phase === "approve" ? "allow" : "deny")) {
            return false;
          }
        }
      }
      return config.version === (await read(root)).version && mode === ports.mode();
    } catch {
      return false;
    }
  };
}
