import { ConnectionFailure } from "./connectionFailure";
import type { ExtensionClient, TransportEvents } from "./connections";
import { StdioJsonRpcClient, type StdioServerOptions } from "./jsonrpc";
import { WsJsonRpcClient, type WsServerOptions } from "./jsonrpc-ws";
import { HttpJsonRpcClient, type HttpServerOptions } from "./jsonrpc-http";

export { failureKind } from "./connectionFailure";

export function createClient(
  options: StdioServerOptions | WsServerOptions | HttpServerOptions, events?: TransportEvents,
): ExtensionClient {
  if (!("url" in options)) return new StdioJsonRpcClient(options, events);
  let url: URL;
  try { url = new URL(options.url); } catch { throw new ConnectionFailure("invalid"); }
  if (url.username || url.password || url.hash) throw new ConnectionFailure("invalid");
  if (url.protocol === "http:" || url.protocol === "https:") return new HttpJsonRpcClient(options, events);
  if (url.protocol === "ws:" || url.protocol === "wss:") return new WsJsonRpcClient(options, events);
  throw new ConnectionFailure("invalid");
}
