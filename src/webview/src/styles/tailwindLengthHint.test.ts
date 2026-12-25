import { readdirSync, readFileSync } from "node:fs";
import { join, relative } from "node:path";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const sourceRoot = fileURLToPath(new URL("../", import.meta.url));

function sourceFiles(directory: string): string[] {
  return readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const full = join(directory, entry.name);
    if (entry.isDirectory()) return sourceFiles(full);
    if (!entry.isFile() || !/\.tsx?$/.test(entry.name) || /\.test\.tsx?$/.test(entry.name)) return [];
    return [full];
  });
}

const files = sourceFiles(sourceRoot);

function violations(pattern: RegExp): string[] {
  return files.flatMap((file) => {
    const source = readFileSync(file, "utf8");
    return [...source.matchAll(pattern)].map((match) => `${relative(sourceRoot, file)}: ${match[0]}`);
  });
}

describe("Tailwind length type hints", () => {
  it("uses length-hinted shorthand for every font-size token", () => {
    expect(violations(/text-\(--font-size-/g)).toEqual([]);
  });

  it("uses length-hinted shorthand for the focus ring width", () => {
    expect(violations(/outline-\(--focus-ring-width\)/g)).toEqual([]);
  });
});
