import { ElicitRequestFormParamsSchema, ElicitResultSchema } from "@modelcontextprotocol/sdk/types.js";
import type { ConnectionForm, ConnectionReply, InputChoice, RejectedInput } from "./connections";

type Fields = Record<string, unknown>;
const record = (value: unknown): value is Fields => !!value && typeof value === "object" && !Array.isArray(value);
const only = (data: Fields, keys: string[]) => Object.keys(data).every(key => keys.includes(key));
export const compact = (text: string) => text.normalize("NFKC").toLowerCase().replace(/[^\p{L}\p{N}]/gu, "");
const sensitive = /auth|bearer|basic|password|passcode|passphrase|passkey|passwd|pwd|secret|token|credential|apikey|accesskey|privatekey|signingkey|cookie|sessionid|otp|pincode|jwt|username|accountnumber|creditcard|银行卡|身份证|密码|口令|密钥|秘钥|私钥|验证码|安全码|令牌|凭据|凭证|授权码|访问码|助记词|签名|登入|登录|账号|账户/iu;
const recovery = /seedphrase|seedwords|mnemonic|recovery(?:code|key|phrase|email)|backupcode|onetimecode|securityquestion|verificationcode|恢复码|恢复短语|备用码|用户名|安全问题/iu;
const alternate = /銀行卡|身份證|身分證|密碼|密鑰|秘鑰|私鑰|驗證碼|安全碼|憑據|憑證|授權碼|訪問碼|助記詞|簽名|登錄|帳號|帳戶|賬號|賬戶|恢復碼|恢復短語|備用碼|用戶名|使用者名稱|安全問題|動態碼|动态码/iu;
const digits = /^pin$|pin(?:number|digit|value|field|entry|input|\p{Nd})|dynamiccode|digit(?:s|\p{Nd})|(?:one|two|three|four|five|six|eight|\p{Nd})digit|[四4]位|[\p{Nd}一二三四五六七八九十]位(?:[数數码碼]|字段|欄位)|\p{Nd}{4}/iu;
const restrictedWord = /\b(?:key|pin|pat|cert|ssh|https?|ftp|file|mailto|sk|pk|rk|ak|mfa|totp|2fa|url|www|digit)\b/iu;

/** 服务提供的内容只能作为短小、无歧义的原卡文本，不能包含凭据、地址或活动链接。 */
function display(value: unknown, limit: number): value is string {
  if (typeof value !== "string" || !value || value.trim() !== value || value.length > limit * 2
    || Array.from(value).length > limit) return false;
  const text = value.normalize("NFKC");
  const joined = compact(text);
  const words = text.replaceAll("_", " ");
  return !/[^\p{L}\p{M}\p{N} _.,!?;:()'’“”，。！？、；：（）-]/u.test(value)
    && !/[\p{L}\p{N}]\.[\p{L}\p{N}]/u.test(text)
    && !restrictedWord.test(words) && !restrictedWord.test(words.replace(/([a-z])([A-Z])/g, "$1 $2"))
    && !!joined && !sensitive.test(joined) && !recovery.test(joined) && !alternate.test(joined) && !digits.test(joined)
    && !/[a-z0-9_-]{32,}/i.test(text);
}

export { display as safeExtensionLabel };

function choice(key: string, raw: unknown): InputChoice | RejectedInput {
  if (!record(raw)) return "unsupported";
  if (!display(key, 64) || !/^\p{L}[\p{L}\p{N}_-]*$/u.test(key)
      || ["constructor", "prototype", "proto"].includes(compact(key))) return "unsafe";
  const question = raw.title ?? raw.description ?? key;
  if (!display(question, 120) || raw.description !== undefined && !display(raw.description, 120)) return "unsafe";
  const common = ["type", "title", "description", "default"];
  if (raw.type === "boolean") {
    if (!only(raw, common)) return "unsupported";
    return { key, question, options: [{ label: "true", value: true }, { label: "false", value: false }] };
  }
  if (raw.type !== "string") return "unsupported";
  const options: InputChoice["options"] = [];
  if (Array.isArray(raw.oneOf)) {
    if (!only(raw, [...common, "oneOf"]) || raw.oneOf.length < 1 || raw.oneOf.length > 4) return "unsupported";
    for (const item of raw.oneOf) {
      if (!record(item) || !only(item, ["const", "title"])) return "unsupported";
      if (!display(item.const, 80) || !display(item.title, 80)) return "unsafe";
      options.push({ label: item.title, value: item.const });
    }
  } else if (Array.isArray(raw.enum)) {
    if (!only(raw, [...common, "enum", "enumNames"]) || raw.enum.length < 1 || raw.enum.length > 4) return "unsupported";
    const names = raw.enumNames ?? raw.enum;
    if (!Array.isArray(names) || names.length !== raw.enum.length) return "unsupported";
    for (const [i, value] of raw.enum.entries()) {
      if (!display(value, 80) || !display(names[i], 80)) return "unsafe";
      options.push({ label: names[i], value });
    }
  } else return "unsupported";
  const aliases = new Set<string>();
  for (const option of options) {
    const label = compact(option.label), value = compact(String(option.value));
    if (aliases.has(label) || aliases.has(value)) return "ambiguous";
    aliases.add(label);
    aliases.add(value);
  }
  if (raw.default !== undefined && !options.some(item => item.value === raw.default)) return "unsupported";
  return { key, question, options };
}

export function checkForm(raw: unknown): ConnectionForm | RejectedInput {
  if (!record(raw) || raw.mode === "url" || "url" in raw || !display(raw.message, 200)) return "unsafe";
  if (!only(raw, ["message", "mode", "requestedSchema", "_meta"])) return "unsupported";
  if (raw._meta !== undefined && (!record(raw._meta) || !only(raw._meta, ["progressToken"]))) return "unsupported";
  const schema = raw.requestedSchema;
  if (!record(schema) || !record(schema.properties)
    || !only(schema, ["type", "properties", "required", "additionalProperties"])
    || schema.additionalProperties !== undefined && schema.additionalProperties !== false) return "unsupported";
  const keys = Object.keys(schema.properties);
  if (keys.length < 1 || keys.length > 4) return "unsupported";
  if (schema.required !== undefined && (!Array.isArray(schema.required) || schema.required.length !== keys.length
    || new Set(schema.required).size !== keys.length || schema.required.some(key => !keys.includes(key)))) return "unsupported";
  const fields: InputChoice[] = [];
  const aliases = new Set<string>();
  for (const key of keys) {
    const field = choice(key, schema.properties[key]);
    if (typeof field === "string") return field;
    if (aliases.has(compact(key)) || aliases.has(compact(field.question))) return "ambiguous";
    aliases.add(compact(key));
    aliases.add(compact(field.question));
    fields.push(field);
  }
  // 不允许把短码拆成多道逐位数字题。
  const digitFields = fields.filter(field => field.options.every(item =>
    /^\p{Nd}$/u.test(compact(String(item.value))) || /^\p{Nd}$/u.test(compact(item.label))));
  if (digitFields.length > 1) return "unsafe";
  // 既核对原始字段白名单，也使用已安装的协议定义，防止校验器忽略未知分支。
  if (!ElicitRequestFormParamsSchema.safeParse(raw).success) return "unsupported";
  return { purpose: raw.message, fields };
}

/** 永远重建回执，不带入回调提供的额外字段或不在原选项里的值。 */
export function checkReply(form: ConnectionForm, raw: unknown): ConnectionReply {
  if (record(raw) && raw.action === "cancel") return { action: "cancel" };
  const decline = { action: "decline" } as const;
  if (!record(raw) || raw.action !== "accept" || !record(raw.content)
    || Object.keys(raw.content).length !== form.fields.length || !ElicitResultSchema.safeParse(raw).success) return decline;
  const content: Record<string, string | boolean> = {};
  for (const field of form.fields) {
    const value = raw.content[field.key];
    if (!Object.hasOwn(raw.content, field.key) || (typeof value !== "string" && typeof value !== "boolean")
      || !field.options.some(option => option.value === value)) return decline;
    content[field.key] = value;
  }
  return { action: "accept", content };
}
