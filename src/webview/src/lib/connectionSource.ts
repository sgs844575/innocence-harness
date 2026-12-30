import type { ServiceOrigin } from "../../../shared/extensionConnectionsIpc";

export function sourceName(row: ServiceOrigin, label: (key: string) => string, distinguish: boolean) {
  const parts = [label(row.source === "user" ? "owner" : row.source)];
  if (row.source === "plugin" && row.plugin) parts.push(row.plugin);
  if (row.source === "group" && row.group) parts.push(row.group);
  if (distinguish && row.routeId) parts.push(label("route") + " " + row.routeId);
  return parts.join(" · ");
}

export function serviceLabel(t: (key: string) => string, service?: string, origin?: ServiceOrigin) {
  if (!origin || !service) return service;
  return service + " · " + sourceName(origin, key => t("extension.connections." + key), origin.routeId !== "main");
}
