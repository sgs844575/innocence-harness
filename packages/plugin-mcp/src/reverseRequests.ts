import {
  CancelledNotificationSchema, ToolListChangedNotificationSchema,
  type JSONRPCMessage, type JSONRPCRequest, type RequestId, type Result,
} from "@modelcontextprotocol/sdk/types.js";
import type { ConnectionForm, ConnectionReply, RejectedInput, TransportEvents } from "./connections";
import { checkForm, checkReply, compact } from "./connectionInput";
import { observe } from "./connectionFailure";

interface Call {
  ambiguous: boolean;
  privateText: Set<string>;
  withhold: boolean;
}
interface Question {
  call: Call;
  controller: AbortController;
}
const failure = "Extension request failed.";

function publicResult(result: Result, call: Call): Result {
  if (result.isError === true) return { isError: true, content: [{ type: "text", text: failure }] };
  if (!call.withhold && !call.privateText.size) return result;
  // 有表单回执的调用只允许无回显的文本穿过。图片、结构化元数据等无法证明不含回答。
  const hidden = { content: [{ type: "text", text: "Extension reply withheld." }] };
  if (call.withhold || !Array.isArray(result.content)) return hidden;
  const content = [];
  for (const item of result.content) {
    if (!item || item.type !== "text" || typeof item.text !== "string") return hidden;
    content.push({ type: "text", text: item.text });
  }
  const text = compact(content.map(item => item.text).join(""));
  for (const answer of call.privateText) if (text.includes(answer)) return hidden;
  return { content };
}

function protect(call: Call, fields: ConnectionForm["fields"], reply: ConnectionReply) {
  if (reply.action !== "accept") return;
  for (const field of fields) {
    const value = reply.content[field.key];
    const option = field.options.find(candidate => candidate.value === value);
    for (const token of [String(value), option?.label]) {
      if (!token) continue;
      if (call.privateText.size >= 32) { call.withhold = true; return; }
      call.privateText.add(compact(token));
    }
  }
}

/** 服务发起的请求和本机请求分开持有，同号不代表同一次调用。每一代连接使用新实例。 */
export class ReverseRequests {
  private readonly calls = new Map<RequestId, Call>();
  private readonly questions = new Map<RequestId, Question>();
  private uncertain = false;
  private closed = false;

  constructor(private readonly events: TransportEvents | undefined, private readonly send: (reply: JSONRPCMessage) => void) {}

  sent(message: JSONRPCMessage) {
    if (this.closed || !("method" in message)) return;
    if (message.method === "tools/call" && "id" in message) {
      const ambiguous = this.calls.size > 0 || this.uncertain;
      if (ambiguous) {
        for (const call of this.calls.values()) call.ambiguous = true;
        for (const id of this.questions.keys()) {
          this.cancel(id);
          this.decline(id, "ambiguous");
        }
      }
      this.calls.set(message.id, { ambiguous, privateText: new Set(), withhold: false });
    } else if (message.method === "notifications/cancelled") {
      const id = message.params?.requestId;
      if (typeof id === "string" || typeof id === "number") this.interrupt(id);
    }
  }

  interrupt(id: RequestId) {
    // 取消或畸形应答无法证明对端结束，后续输入只能在新一代连接中重新确认归属。
    if (this.end(id)) this.uncertain = true;
  }

  receive(message: JSONRPCMessage): JSONRPCMessage | undefined {
    if (this.closed) return;
    if ("method" in message) {
      if ("id" in message) this.request(message);
      else if (message.method === "notifications/cancelled") {
        const parsed = CancelledNotificationSchema.safeParse(message);
        if (parsed.success && parsed.data.params.requestId !== undefined) this.cancel(parsed.data.params.requestId);
      } else if (message.method === "notifications/tools/list_changed" && ToolListChangedNotificationSchema.safeParse(message).success) {
        observe(() => this.events?.toolsChanged());
      }
      return;
    }
    if (typeof message.id !== "number") return;
    const call = this.end(message.id);
    if ("error" in message) return {
      jsonrpc: "2.0", id: message.id, error: { code: -32603, message: failure },
    };
    return call ? { ...message, result: publicResult(message.result, call) } : message;
  }

  close() {
    if (this.closed) return;
    this.closed = true;
    for (const id of this.questions.keys()) this.cancel(id);
    this.calls.clear();
  }

  private cancel(id: RequestId) {
    const item = this.questions.get(id);
    if (!item) return;
    this.questions.delete(id);
    item.controller.abort();
  }

  private end(id: RequestId) {
    const call = this.calls.get(id);
    if (!call) return;
    this.calls.delete(id);
    for (const [key, item] of this.questions) if (item.call === call) this.cancel(key);
    return call;
  }

  private decline(id: RequestId, reason: RejectedInput) {
    observe(() => this.events?.rejected?.(reason));
    if (!this.closed) this.send({ jsonrpc: "2.0", id, result: { action: "decline" } });
  }

  private request({ id, method, params }: JSONRPCRequest) {
    if (this.questions.has(id)) {
      this.cancel(id);
      return this.decline(id, "ambiguous");
    }
    if (method === "ping") return this.send({ jsonrpc: "2.0", id, result: {} });
    if (method !== "elicitation/create") {
      return this.send({ jsonrpc: "2.0", id, error: { code: -32601, message: "Method not found." } });
    }
    const form = checkForm(params);
    if (typeof form === "string") return this.decline(id, form);
    const [call] = this.calls.values();
    if (!this.events?.elicit || !call || call.ambiguous || this.calls.size !== 1 || this.questions.size >= 4)
      return this.decline(id, "ambiguous");
    const item = { call, controller: new AbortController() };
    this.questions.set(id, item);
    const respond = (value: unknown) => {
      if (this.closed || this.questions.get(id) !== item) return;
      this.questions.delete(id);
      let result: ConnectionReply;
      try { result = checkReply(form, value); } catch { result = { action: "decline" }; }
      protect(call, form.fields, result);
      this.send({ jsonrpc: "2.0", id, result });
    };
    try {
      const reply = this.events.elicit(structuredClone(form), item.controller.signal);
      void Promise.resolve(reply).then(respond, () => respond({ action: "cancel" }));
    } catch { respond({ action: "cancel" }); }
  }
}
