const SKIPPED_KEYS: Readonly<Record<string, string>> = {
  "frontmatter-unparseable": "frontmatterUnparseable",
  "required-empty": "requiredEmpty",
  "name-collision": "nameCollision",
  "unsupported-declaration": "unsupportedDeclaration",
  "unsafe-path": "unsafePath",
  "missing-component": "missingComponent",
  "invalid-config": "invalidConfig",
};
const BLOCK_KEYS: Readonly<Record<string, string>> = {
  "no-components": "noComponents",
  "required-dependency": "requiredDependency",
  "unsafe-path": "unsafePath",
};

export function pluginSkippedReasonKey(reason: string): string {
  return SKIPPED_KEYS[reason] ?? "unsupportedDeclaration";
}

export function pluginBlockReasonKey(reason: string): string {
  return BLOCK_KEYS[reason] ?? "noComponents";
}
