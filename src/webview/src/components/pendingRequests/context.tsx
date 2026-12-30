import { createContext, useContext } from "react";
import type { PendingRequestItem, PendingRequestRef } from "../../../../shared/pendingRequestsIpc";

export interface PendingCards {
  items: PendingRequestItem[];
  ready: boolean;
  target?: PendingRequestItem;
  open: () => void;
  backToConnections?: () => void;
  arrived: (ref: PendingRequestRef) => void;
  unavailable: (ref: PendingRequestRef) => void;
  dismiss: () => void;
}

export const PendingCardContext = createContext<PendingCards | undefined>(undefined);
export const usePendingCards = () => useContext(PendingCardContext);
