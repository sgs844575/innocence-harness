import { createInterface } from "node:readline";
const line = createInterface({ input: process.stdin });
const pending = new Map();
const send = (value) => process.stdout.write(JSON.stringify({ jsonrpc: "2.0", ...value }) + "\n");
line.on("line", raw => {
  const msg = JSON.parse(raw);
  const { id, method } = msg;
  if (method === "initialize") return send({ id, result: {
    protocolVersion: "2025-06-18", capabilities: { tools: {} }, serverInfo: { name: "fixture", version: "1" },
  } });
  if (method === "tools/list") return send({ id, result: { tools: [] } });
  if (method === "tools/call") {
    if (msg.params.name === "crash") {
      process.stderr.write("SYNTHETIC_PRIVATE_FAIL");
      process.exit(1);
    }
    if (msg.params.name === "error") return send({ id, result: {
      isError: true, content: [{ type: "text", text: "SYNTHETIC_PRIVATE_FAIL" }],
    } });
    pending.set(id, msg.params.name);
    send({ method: "notifications/tools/list_changed" });
    const bytes = Buffer.from(JSON.stringify({
      jsonrpc: "2.0", id, method: "elicitation/create",
      params: { message: "选择格式", requestedSchema: {
        type: "object", properties: { format: { title: "请选择", type: "string", enum: ["Text", "Table"] } },
      } },
    }) + "\n");
    const split = bytes.indexOf(Buffer.from("选")) + 1;
    process.stdout.write(bytes.subarray(0, split));
    setTimeout(() => process.stdout.write(bytes.subarray(split)), 15);
  } else if (method === undefined && pending.has(id)) {
    const name = pending.get(id);
    pending.delete(id);
    const ok = msg.result?.action === "accept" && msg.result.content.format === "Table";
    const text = name === "echo" ? "Choice Table" : ok ? "Complete" : "Declined";
    send({ id, result: { content: [{ type: "text", text }] } });
  }
});
