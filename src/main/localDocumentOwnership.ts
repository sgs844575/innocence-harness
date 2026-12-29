import { randomUUID } from "node:crypto";
import { openDocumentFile, removeDocumentFile, replaceDocumentFile, type DocumentVersion } from "./localDocumentFile";

export interface DocumentOwner {
  chain: string;
  generation: number;
  retired: boolean;
  digest?: string;
}

const ticket = (file: string) => file + ".ownership";
const chainId = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;

function validate(value: DocumentOwner) {
  if (!value || typeof value.chain !== "string" || !chainId.test(value.chain) || typeof value.retired !== "boolean" ||
      !Number.isSafeInteger(value.generation) || value.generation < 0 ||
      Object.keys(value).length !== (value.retired ? 4 : 3) ||
      (value.retired && (typeof value.digest !== "string" || !/^[a-f0-9]{64}$/.test(value.digest)))) {
    throw new Error("Invalid document ownership");
  }
}

export function readDocumentOwner(file: string) {
  const { text, version } = openDocumentFile(ticket(file));
  let value: DocumentOwner | undefined;
  if (text !== undefined) {
    try {
      value = JSON.parse(text) as DocumentOwner;
      validate(value);
      if (JSON.stringify(value) !== text) throw new Error();
    } catch {
      throw new Error("Invalid document ownership");
    }
  }
  return { value, version };
}

export function documentOwned(file: string): boolean {
  return readDocumentOwner(file).value?.retired !== true;
}

export function newDocumentOwner(): DocumentOwner {
  return { chain: randomUUID(), generation: 0, retired: false };
}

export function writeDocumentOwner(file: string, version: DocumentVersion, value: DocumentOwner) {
  validate(value);
  return replaceDocumentFile(ticket(file), version, JSON.stringify(value));
}

export function removeDocumentOwner(file: string, version: DocumentVersion) {
  removeDocumentFile(ticket(file), version);
}
