/** 用户选择附加到请求体的参数。路径、身份和对话由运行时独占。 */
export type JsonValue = null | boolean | number | string | JsonValue[] | { [key: string]: JsonValue };
export type ModelParameters = Record<string, JsonValue>;

const reserved = new Set([
  "proto", "prototype", "constructor", "model", "modelid", "provider", "providerid", "provideroptions",
  "authorization", "authorisation", "auth", "bearer", "token", "accesstoken", "refreshtoken", "secret",
  "key", "apikey", "apitoken", "credential", "credentials", "password", "account", "apiurl", "baseurl",
  "endpoint", "url", "host", "method", "headers", "header", "body", "signal", "stream", "streamoptions",
  "messages", "message", "input", "prompt", "system", "instructions", "contents", "systeminstruction",
  "conversation", "conversationid", "previousresponseid", "responseid", "user", "userid", "session", "sessionid",
  "accountid", "clientid", "clientsecret", "identity", "safetyidentifier", "cachekey", "promptcachekey", "store",
  "cookie", "cookies", "extrabody", "extraheaders", "requestoptions", "requestinit", "fetch",
  "tools", "toolchoice", "toolconfig", "paralleltoolcalls", "functions", "functioncall", "functioncallingconfig",
  "cachedcontent", "mcpservers", "websearchoptions", "websearch", "toolresources", "tooluse", "toolconfiguration",
  "outputconfig", "textformat", "text", "candidatecount", "n", "bestof", "modalities", "audio", "prediction",
  "contextwindow", "maxinput", "maxoutput", "maxtokens", "maxcompletiontokens", "maxinputtokens", "maxoutputtokens",
  "reasoning", "reasoningeffort", "reasoningtokenbudget", "thinking", "thinkingbudget", "thinkingconfig", "thinkinglevel",
  "enablereasoning", "enablethinking", "reasoningbudget", "thinkingbudgettokens", "thinkingtype", "includethoughts",
  "responseformat", "responseschema", "responsejsonschema", "responsemimetype", "responsemodalities",
]);

function plainObject(value: object): boolean {
  const prototype = Object.getPrototypeOf(value);
  return prototype === null || prototype === Object.prototype;
}

/** 全量拒绝非法对象，不保留用户可能误以为仍生效的局部参数。 */
export function isModelParameters(value: unknown): value is ModelParameters {
  if (!value || typeof value !== "object" || !plainObject(value)) return false;
  const pending: unknown[] = [value];
  const seen = new WeakSet<object>();
  while (pending.length) {
    const item = pending.pop();
    if (item === null || typeof item === "string" || typeof item === "boolean" || Number.isFinite(item)) continue;
    if (!item || typeof item !== "object" || seen.has(item)) return false;
    seen.add(item);
    if (Array.isArray(item)) {
      for (const member of item) pending.push(member);
    } else {
      if (!plainObject(item)) return false;
      for (const [key, member] of Object.entries(item)) {
        const name = key.toLowerCase().replace(/[-_.\s]/g, "");
        if (!name || reserved.has(name) || /(?:apikey|authtoken|accesstoken|refreshtoken|authorization)$/.test(name)) return false;
        pending.push(member);
      }
    }
  }
  return true;
}
