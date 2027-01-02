export type DataRootFailure =
  | "same" | "nested" | "unsafe" | "readOnly" | "busy"
  | "unknown" | "conflict" | "changed" | "copy" | "unclear";
export type DataRootPreview = { current: string; target: string } & (
  | { ok: true; existing: boolean; additional: number; token: string }
  | { ok: false; error: DataRootFailure }
);
export type DataRootResult = { ok: true } | { ok: false; error: DataRootFailure };
export interface DataRootMigrationApi {
  pickDirectory(): Promise<string | null>;
  previewDataRoot(parentDir: string): Promise<DataRootPreview>;
  cancelDataRootPreview(): Promise<void>;
  onDataRootCopying(listener: (token: string) => void): () => void;
  setDataRoot(parentDir: string, token: string): Promise<DataRootResult>;
}
