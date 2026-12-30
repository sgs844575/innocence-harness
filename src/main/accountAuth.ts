// 账号授权宿主面（交互式授权波）：令牌存储的懒装配 + MCP 服务器授权端口
// 的会话绑定。同意面复用 ask_user 的聊天问题卡基础设施（pendingQuestions
// 注册表 + 广播/应答/落定），浏览器打开走 shell.openExternal 注入端口。
// 本模块保持 Electron-free（组合根注入 openExternal），Node 可测。
import path from "node:path";
import { createHash } from "node:crypto";
import zhCN from "./locales/zh-CN.json";
import enUS from "./locales/en-US.json";
import { sessionDisplayLabel } from "./sessionDisplayLabel";
import { openSecureStorage } from "@innocenceharness/secure-storage-node";
import {
  createAccountAuthorizer,
  createAuthorizationStore,
  type AccountAuthorizer,
  type ServerAuthorizationConfig,
  type AuthorizationStore,
} from "@innocenceharness/harness-auth";
import { createAskUserPort, type AskUserIdentity, type AskUserPortDeps, type AuthorizationBuild } from "./askUserPort";

/**
 * MCP 授权端口的产出结构 —— plugin-mcp McpAuthorizationOutcome 的宿主侧
 * 镜像（镜像契约：插件侧保持运行时所有者，宿主不静态依赖 staged 插件的
 * 类型面；两边同形修改）。
 */
export type McpAuthorizationOutcome =
  | { status: "authorized"; headers: Record<string, string> }
  | { status: "none" }
  | { status: "declined"; reason: string }
  | { status: "failed"; reason: string };

/** 组合根注入的端口（全部可测替换）。 */
export interface AccountAuthServiceDeps extends AskUserPortDeps {
  locale?(): string;
  partition?: string;
  current?(): boolean;
  verify?(): Promise<boolean>;
  /** 令牌存储根（~/.innocence/auth-tokens）。 */
  tokensRoot(): string;
  /** 打开外部浏览器（Electron shell.openExternal 的注入面）。 */
  openExternal(url: string): Promise<void>;
  /** fetch 注入面（默认全局 fetch）。 */
  fetchImpl?: AccountFetch;
  log?(level: "info" | "warn" | "error", message: string): void;
}

type AccountFetch = (url: string, init?: RequestInit) => Promise<Response>;

let storeCache: { root: string; store: AuthorizationStore } | undefined;

async function tokensStore(deps: AccountAuthServiceDeps): Promise<AuthorizationStore> {
  const root = deps.tokensRoot();
  if (storeCache?.root !== root) storeCache = { root, store: createAuthorizationStore(await openSecureStorage(root, { dirs: [] })) };
  return storeCache.store;
}

/** 调试/测试：丢弃缓存的存储实例（目录换了根时重建）。 */
export function resetAccountAuthCache(): void {
  storeCache = undefined;
}

/**
 * 创建绑定到一次路由会话身份的 MCP 授权端口：同意卡经该会话的 ask
 * 队列串行浮出（与 ask_user 同一张卡面），授权成功后的 Bearer 头由
 * plugin-mcp 在连接前合并进请求头。返回结构化结果，不抛出。
 */
export function createMcpAuthorizationPort(
  deps: AccountAuthServiceDeps,
  identity: AskUserIdentity & { build?: AuthorizationBuild },
): (server: { name: string; url: string; oauth?: ServerAuthorizationConfig }) => Promise<McpAuthorizationOutcome> {
  const { signal } = identity.build ?? {};
  const sessionCurrent = deps.requests?.bind(identity.sessionId);
  let invalid = false;
  const active = () => !invalid && !signal?.aborted && sessionCurrent?.() !== false && deps.current?.() !== false;
  const requireCurrent = async () => {
    if (active() && deps.verify) {
      try { if (!await deps.verify()) invalid = true; }
      catch { invalid = true; }
    }
    if (!active()) throw new DOMException("Authorization cancelled", "AbortError");
  };
  const ask = createAskUserPort(deps, identity, identity.build ?? {
    messageId: deps.requests ? "" : deps.resolveMessageId?.(identity.sessionId) ?? "",
  });
  const send = deps.fetchImpl ?? ((url, init) => fetch(url, init));
  const create = async (target: { name: string; url: string; oauth?: ServerAuthorizationConfig }): Promise<AccountAuthorizer> => {
    const store = await tokensStore(deps);
    // 同名服务可能属于不同工作区、账号或授权目标。不能猜测旧的按名令牌归属。
    const key = createHash("sha256").update(JSON.stringify([deps.partition, target.name, target.url, target.oauth])).digest("hex");
    const scoped: AuthorizationStore = {
      read: async () => { await requireCurrent(); return store.read(key); },
      write: async (_name, value) => { await requireCurrent(); return store.write(key, value); },
      delete: async () => { await requireCurrent(); return store.delete(key); },
    };
    return createAccountAuthorizer({
      store: scoped,
      signal,
      fetchImpl: async (url, init) => {
        await requireCurrent();
        if (!signal) return send(url, init);
        return send(url, { ...init, signal: init?.signal ? AbortSignal.any([signal, init.signal]) : signal });
      },
      openExternal: async (url) => {
        await requireCurrent();
        return deps.openExternal(url);
      },
      consent: async (server) => {
        await requireCurrent();
        const t = (deps.locale?.() ?? "zh-CN").toLowerCase().startsWith("zh") ? zhCN : enUS;
        const service = identity.build?.extension?.service ?? sessionDisplayLabel(server.key);
        if (!service) return false;
        const outcome = await ask([{
          question: t["extension.prompt"].replace("{service}", () => service),
          header: t["extension.account"],
          options: [
            { label: t["extension.approve"], description: t["extension.open"] },
            { label: t["extension.skip"], description: t["extension.decline"] },
          ],
        }]);
        if (outcome.status !== "answered") return false;
        await requireCurrent();
        const [answer] = outcome.answers;
        return outcome.answers.length === 1 && answer?.answers.length === 1 && answer.answers[0] === t["extension.approve"];
      },
      log: level => deps.log?.(level, "Account authorization unavailable"),
    });
  };
  return async (server) => {
    const cancelled = { status: "declined", reason: "Authorization cancelled" } as const;
    if (!active()) return cancelled;
    try {
      const authorizer = await create(server);
      if (!active()) return cancelled;
      const result = await authorizer.authorize({ key: server.name, url: server.url, oauth: server.oauth });
      await requireCurrent();
      if (result.status === "failed" || result.status === "declined")
        return { status: result.status, reason: "Authorization unavailable" };
      return result;
    } catch {
      return active() ? { status: "failed", reason: "Authorization unavailable" } : cancelled;
    }
  };
}

/** 授权令牌根（组合根解析：appDataRoot()/auth-tokens）。 */
export function accountTokensRoot(appRoot: string): string {
  return path.join(appRoot, "auth-tokens");
}
