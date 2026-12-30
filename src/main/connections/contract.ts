import type {
  ConnectionBinding, ConnectionControl, ConnectionScope, ConnectionPoolOwner,
} from "@innocenceharness/plugin-mcp/connections";
import type { ConnectionRow, ConnectionSessionRef } from "../../shared/extensionConnectionsIpc";
import type { AskUserIdentity, AuthorizationBuild } from "../askUserPort";

export interface ConnectionOwner extends AskUserIdentity {
  workspaceRoot: string;
  permission: string;
  build?: AuthorizationBuild;
  current?(): boolean;
  invalidate?(): void;
}

export interface Definition {
  source: ConnectionRow["source"];
  plugin?: string;
  displayName?: string;
  group?: string;
  identity: string;
  current?(): boolean | Promise<boolean>;
}

export interface ConnectionSetup {
  /** 相同组件在同一会话的多次装配共用槽位，不同分组与插件独立。 */
  key: string;
  reusable?(): Promise<boolean>;
  describe(name: string): Definition;
}

export type ConnectionFactory = (setup: ConnectionSetup) => ConnectionScope;

export interface RequestOwner extends ConnectionOwner {
  verify?(): Promise<boolean>;
  source?: Pick<ConnectionRow, "source" | "plugin" | "group" | "routeId">;
  connectionId: string;
  service: string;
  partition: string;
}

export interface ConnectionInteraction {
  authorize(owner: RequestOwner, ...args: Parameters<NonNullable<ConnectionBinding["authorize"]>>):
    ReturnType<NonNullable<ConnectionBinding["authorize"]>>;
  elicit(owner: RequestOwner, ...args: Parameters<NonNullable<ConnectionBinding["elicit"]>>):
    ReturnType<NonNullable<ConnectionBinding["elicit"]>>;
}

export interface ConnectionRecord extends ConnectionSessionRef {
  slot: string;
  row: ConnectionRow;
  live?: {
    root: string;
    controller: AbortController;
    control: ConnectionControl;
    current(): Promise<boolean>;
    retrying: boolean;
    invalidate?(): void;
  };
}

export type Pool = ConnectionPoolOwner;
