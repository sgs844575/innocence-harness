import { serviceLabel } from "../../../lib/connectionSource";
import type { PendingRequestItem } from "../../../../../shared/pendingRequestsIpc";

/** 简号只用于视觉核对；跳转和操作始终使用完整请求引用。 */
export const serialLabel = (serial: number) => "R" + String(serial).padStart(2, "0");

export function sourceLabel(t: (key: string) => string, item: PendingRequestItem) {
  const { source, surface, routeId, childId } = item;
  const detail = source === "subagent" ? childId : source === "teammate" ? routeId : undefined;
  const label = t("pending.source." + source);
  const aux = surface === "aux" && t("pending.source.aux");
  return [serviceLabel(t, item.service, item.serviceOrigin), aux, !aux || source !== "main" ? label : undefined, detail].filter(Boolean).join(" · ");
}
