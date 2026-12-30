import type { AutomationDefinition, AutomationRunLocation } from "../../../../shared/automationIpc";
import type { AutomationControls } from "../../state/useAutomationRun";
import type { RefObject } from "react";
export type AutomationTranslate = (key: string) => string;
export type LeaveGuard = (proceed: () => void) => void;
export type AutomationGuardRef = RefObject<LeaveGuard | null>;
export type AutomationDestination = Exclude<AutomationRunLocation, { kind: "unavailable" }>;
export interface AutomationJump {
  id: string;
  runId: string;
  location: AutomationDestination;
  mode: "chat" | "review";
}
export interface AutomationViewProps {
  t: AutomationTranslate;
  onBack: () => void;
  onManageModels?: () => void;
  initialHistoryId?: string;
  guardRef?: AutomationGuardRef;
  onNavigate?: (jump: AutomationJump) => void;
}
interface PageProps {
  t: AutomationTranslate;
  sessions: AutomationControls["sessions"];
  onBack: () => void;
}
export interface AutomationEditorProps extends PageProps {
  item?: AutomationDefinition;
  generate?: boolean;
  guardRef?: AutomationGuardRef;
  onSaved: (item: AutomationDefinition) => void;
}
export interface AutomationHistoryProps extends PageProps {
  item: AutomationDefinition;
  onEdit: () => void;
  onTrial: () => void;
  trialDisabled: boolean;
  onNavigate?: (jump: AutomationJump) => void;
}
export interface AutomationTaskReviewProps {
  t: AutomationTranslate;
  location: Extract<AutomationDestination, { kind: "task" }>;
}
