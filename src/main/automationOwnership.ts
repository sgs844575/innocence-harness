import { randomUUID } from "node:crypto";
import { openAutomationFile, replaceAutomationFile, type AutomationVersion } from "./automationStoreFile";

export interface AutomationOwner {
  chain: string;
  generation: number;
  retired: boolean;
  digest?: string;
}

const ticket = (file: string) => file + ".ownership";

export function readAutomationOwner(file: string) {
  const { text, version } = openAutomationFile(ticket(file));
  let value: AutomationOwner | undefined;
  if (text !== undefined) {
    const stored = JSON.parse(text) as AutomationOwner;
    if (!stored || !/^[a-f0-9-]{36}$/.test(stored.chain) || typeof stored.retired !== "boolean" ||
        !Number.isSafeInteger(stored.generation) || stored.generation < 0 ||
        (stored.retired && !/^[a-f0-9]{64}$/.test(stored.digest ?? ""))) {
      throw new Error("Invalid automation ownership");
    }
    value = stored;
  }
  return { value, version };
}

export function automationOwned(file: string): boolean {
  return readAutomationOwner(file).value?.retired !== true;
}

export function newAutomationOwner(): AutomationOwner {
  return { chain: randomUUID(), generation: 0, retired: false };
}

export function writeAutomationOwner(file: string, version: AutomationVersion, value: AutomationOwner) {
  return replaceAutomationFile(ticket(file), version, JSON.stringify(value));
}
