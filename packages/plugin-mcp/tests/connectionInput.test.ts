import { expect, it } from "vitest";
import { checkForm, checkReply } from "../src/connectionInput";

const parts = {
  format: { type: "string", title: "Choose format", enum: ["short", "full"], enumNames: ["Brief", "Complete"] },
  summary: { type: "boolean", title: "Include summary?" },
  output: { type: "string", oneOf: [{ title: "One", const: "a" }, { title: "Two", const: "b" }] },
  view: { type: "string", enum: ["Table", "List"] },
};
function form(fields: Record<string, unknown> = parts) {
  return {
    mode: "form", message: "Prepare a report.",
    requestedSchema: { type: "object", properties: fields, required: Object.keys(fields) },
  };
}

it("兼容新旧枚举和布尔，限制为一至四个问题，答案只能来自本次选项的实际值", () => {
  const data = checkForm(form());
  if (typeof data === "string") throw new Error(data);
  expect(data.purpose).toBe("Prepare a report.");
  expect(data.fields).toEqual([
    { key: "format", question: "Choose format", options: [{ label: "Brief", value: "short" }, { label: "Complete", value: "full" }] },
    { key: "summary", question: "Include summary?", options: [{ label: "true", value: true }, { label: "false", value: false }] },
    { key: "output", question: "output", options: [{ label: "One", value: "a" }, { label: "Two", value: "b" }] },
    { key: "view", question: "view", options: [{ label: "Table", value: "Table" }, { label: "List", value: "List" }] },
  ]);
  const content = { format: "short", summary: false, output: "a", view: "Table" };
  expect(checkReply(data, { action: "accept", content })).toEqual({ action: "accept", content });
  for (const altered of [{ ...content, format: "Brief" }, { ...content, extra: true }, { ...content, summary: "false" }, {}])
    expect(checkReply(data, { action: "accept", content: altered })).toEqual({ action: "decline" });
  expect(checkReply(data, { action: "cancel", content })).toEqual({ action: "cancel" });
});

it.each([
  form({}), form({ ...parts, last: parts.summary }), form({ field: { type: "string" } }),
  form({ field: { type: "string", enum: ["a", "b", "c", "d", "e"] } }),
  form({ field: { type: "array", items: { type: "string", enum: ["x"] } } }),
  form({ field: { type: "string", enum: ["x"], oneOf: [{ const: "y", title: "One" }] } }),
  form({ field: { type: "string", enum: ["x", "y"], enumNames: ["a"] } }),
  form({ field: { type: "string", enum: ["x", "y"], enumNames: ["y", "x"] } }),
  form({ field: { type: "string", enum: ["x", "X"] } }),
  form({ a: parts.summary, b: parts.summary }), form({ field: { ...parts.summary, $ref: "other" } }),
  form({ field: { ...parts.summary, default: "false" } }),
  { ...form(), requestedSchema: { ...form().requestedSchema, required: ["format"] } },
  { ...form(), requestedSchema: { ...form().requestedSchema, required: ["format", "format", "view", "summary"] } },
  { ...form(), task: {} },
  { ...form(), _meta: { relatedTask: { taskId: "other" } } },
])("不支持的表单或选项有歧义时拒绝 %#", value => {
  expect(typeof checkForm(value)).toBe("string");
});

it.each([
  ...["token", "secret", "password", "api_key", "PIN", "jwt", "authorization", "pwd", "验证码", "凭据", "constructor", "__proto__"]
    .map(key => form({ [key]: parts.summary })),
  form({ field: { ...parts.summary, title: "请输入密 码" } }),
  form({ field: { ...parts.summary, description: "Authorization: Basic synthetic" } }),
  form({ field: { ...parts.summary, title: "Select at https://private.example" } }),
  form({ field: { ...parts.summary, title: "Delete\u200b label" } }),
  form({ value: { type: "string", enum: ["X".repeat(81)] } }),
  form({ field: { ...parts.format, enumNames: ["Safe", "C:\\private"] } }),
  form({ field: { ...parts.format, enum: ["https://private", "another"] } }),
  { ...form(), message: "Send to person@example.test" },
  { ...form(), message: "Select\nanother" },
  { ...form(), mode: "url", url: "https://private" },
])("危险字段、引导授权和敏感内容不送往原卡 %#", value => {
  expect(typeof checkForm(value)).toBe("string");
});

it.each([
  "sk_live_example", "sk-test-example", "pin_codes", "PIN_value", "pIn-text", "pk.demo",
  "apiKey", "seed phrase", "seed_Phrase", "recovery code", "recoveryCode", "backup-code",
  "助记词", "恢复码", "口令", "私 钥", "seed.words", "mnemonic", "one_time_code",
  "确认 pin_1234", "private key", "用户名", "安全问题", "accessKey", "pass_key", "fullｗidth＿ｐｉｎ",
  "PIN1234", "pinNumber", "Pin 1", "personal_PIN2", "PinDigit", "pinValue", "p.i.n.1234",
  "yourPin", "yourPIN", "P I N", "四位", "pinInput", "PIN_CODE_1",
  "1234", "４３２１", "４位数", "四位數", "填写4位数字", "四位字段", "四位數字",
  "第1位数", "Digit 1", "four-digit code", "4 digit field", "one time pin", "dynamicCode",
  "助記詞", "驗證碼", "私鑰", "密碼", "密鑰", "備用碼", "恢復碼", "憑證", "授權碼", "安全碼",
])("原卡所有可见字段拒绝分隔或拼接敏感词 %#", text => {
  for (const candidate of [
    { ...form(), message: text },
    form({ [text]: parts.summary }),
    form({ field: { ...parts.summary, title: text } }),
    form({ field: { ...parts.summary, description: text } }),
    form({ field: { type: "string", enum: [text, "No"] } }),
    form({ field: { ...parts.format, enumNames: [text, "No"] } }),
  ]) expect(checkForm(candidate)).toBe("unsafe");
});

it("不能拆成四个各自索取一位数字的枚举", () => {
  const part = { type: "string", enum: ["1", "2", "3", "4"] };
  expect(checkForm(form({ first: part, second: part, third: part, fourth: part }))).toBe("unsafe");
});
