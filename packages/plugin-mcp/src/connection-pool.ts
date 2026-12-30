import type { ConnectionPoolOwner } from "./connections";
import type { ServerOptions } from "./connection-options";
import type { ConnectionSubscription } from "./connection-subscription";
import { SharedConnection } from "./shared-connection";

export class ConnectionPool implements ConnectionPoolOwner {
  private readonly connections = new Map<string, SharedConnection>();
  private readonly releasing = new Map<string, Promise<void>>();
  private readonly subscriptions = new Set<ConnectionSubscription>();
  private closed = false;
  private disposing?: Promise<void>;

  track(subscription: ConnectionSubscription): boolean {
    if (this.closed) return false;
    this.subscriptions.add(subscription);
    return true;
  }

  forget(subscription: ConnectionSubscription): void {
    this.subscriptions.delete(subscription);
  }

  acquire(key: string, config: ServerOptions): SharedConnection {
    const existing = this.connections.get(key);
    if (existing) return existing;
    const connection = new SharedConnection(config, (closing) => {
      this.connections.delete(key);
      this.releasing.set(key, closing);
      void closing.then(() => {
        if (this.releasing.get(key) === closing) this.releasing.delete(key);
      });
    }, this.releasing.get(key));
    this.connections.set(key, connection);
    return connection;
  }

  dispose(): Promise<void> {
    this.closed = true;
    return this.disposing ??= Promise.allSettled(
      [...this.subscriptions].map((subscription) => subscription.close("retired")).concat([...this.releasing.values()]),
    ).then(() => {});
  }
}

// 宿主按创建函数身份区分动态装载的插件实例，不能每份订阅重新构造函数。
export const createConnectionPool = () => new ConnectionPool();
