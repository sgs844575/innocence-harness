import type { AskUserItem } from "@innocenceharness/plugin-ask";
import type { ConnectionForm, ConnectionReply } from "@innocenceharness/plugin-mcp/connections";
import { createMcpAuthorizationPort, type AccountAuthServiceDeps } from "../accountAuth";
import { createAskUserPort } from "../askUserPort";
import zhCN from "../locales/zh-CN.json";
import enUS from "../locales/en-US.json";
import type { ConnectionInteraction } from "./contract";

/** 反向表单只允许选择预先核实的选项，窗口不能填入协议值或自行添加字段。 */
function prompt(form: ConnectionForm, zh: boolean) {
  if (!form || !Array.isArray(form.fields) || !form.fields.length || form.fields.length > 4) return;
  const text = zh ? zhCN : enUS;
  const questions: AskUserItem[] = [];
  const keys = new Set<string>();
  const values: Map<string, boolean | string>[] = [];
  for (const { key, question, options } of form.fields) {
    if (!key || ["__proto__", "constructor", "prototype"].includes(key) || keys.has(key) || !question ||
        !options.length || options.length > 4) return;
    keys.add(key);
    const allowed = new Map<string, boolean | string>();
    for (const option of options) {
      const value = option.value;
      const label = typeof value === "boolean" ? text[value ? "extension.true" : "extension.false"] : option.label;
      if (!label.trim() || allowed.has(label)) return;
      allowed.set(label, value);
    }
    questions.push({ question, options: [...allowed.keys()].map(label => ({ label })) });
    values.push(allowed);
  }
  return {
    questions,
    accept(answers: string[]): ConnectionReply {
      if (answers.length !== values.length || answers.some((label, i) => !values[i].has(label))) return { action: "cancel" };
      return { action: "accept", content: Object.fromEntries([...keys].map((key, i) => [key, values[i].get(answers[i])!])) };
    },
  };
}

export function createConnectionInteraction(deps: AccountAuthServiceDeps): ConnectionInteraction {
  const chinese = () => (deps.locale?.() ?? "zh-CN").toLowerCase().startsWith("zh");
  return {
    async authorize(owner, server, signal) {
      const { service, connectionId, build, routeId, sessionId, taskId, partition } = owner;
      if (!build || !build.messageId || service === "—" || signal.aborted || !owner.current?.())
        return { status: "declined", reason: "Unavailable" };
      const purpose = (chinese() ? zhCN : enUS)["extension.purpose"];
      const authorize = createMcpAuthorizationPort({ ...deps, partition, current: owner.current, verify: owner.verify }, {
        routeId, sessionId, taskId, build: { ...build, signal, extension: { service, connectionId, purpose, serviceOrigin: owner.source } },
      });
      return authorize(server);
    },
    async elicit(owner, form, scope, signal) {
      const { service, connectionId, sessionId, routeId, taskId } = owner;
      const route = { sessionId, routeId, taskId };
      const origin = () => deps.requests?.origins.extension(route, scope);
      const source = origin();
      if (!source?.messageId || !owner.current?.() || signal.aborted || service === "—") return { action: "cancel" };
      const data = prompt(form, chinese());
      if (!data) return { action: "decline" };
      const ask = createAskUserPort(deps, route, {
        ...source, signal, kind: "question", extension: { service, connectionId, purpose: form.purpose, serviceOrigin: owner.source },
      });
      const result = await ask(data.questions, { scope, signal });
      if (signal.aborted || !owner.current?.() || origin()?.messageId !== source.messageId) return { action: "cancel" };
      if (result.status !== "answered") return { action: "decline" };
      return data.accept(result.answers.map(item => item.answers[0]));
    },
  };
}
