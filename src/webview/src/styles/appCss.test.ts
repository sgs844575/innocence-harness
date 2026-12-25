import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("./app.css", import.meta.url)), "utf8");

function tokenBlock(pattern: RegExp): string {
  const match = [...css.matchAll(pattern)].find((entry) => entry[1]?.includes("--color-background"));
  if (!match) throw new Error("semantic token block not found");
  return match[1]!;
}

function tokenKeys(block: string): string[] {
  return [...block.matchAll(/(--[\w-]+)\s*:/g)].map((match) => match[1]!).sort();
}

const themeTokens = tokenBlock(/@theme\s*\{([^}]*)\}/gs);
const darkTokens = tokenBlock(/(?:^|\n)\.dark\s*\{([^}]*)\}/g);
const lightScopeTokens = tokenBlock(/(?:^|\n)\.light-scope\s*\{([^}]*)\}/g);

describe("semantic token blocks", () => {
  it("keeps the dark and default semantic key sets identical", () => {
    expect(tokenKeys(darkTokens)).toEqual(tokenKeys(themeTokens));
  });

  it("keeps the nested light scope and default semantic key sets identical", () => {
    expect(tokenKeys(lightScopeTokens)).toEqual(tokenKeys(themeTokens));
  });

  it("does not introduce unsupported pending or error status tokens", () => {
    expect(css).not.toMatch(/--color-status-pending\s*:/);
    expect(css).not.toMatch(/--layout-dot-pending\s*:/);
    expect(css).not.toMatch(/--layout-dot-error\s*:/);
  });
});

describe("focus-visible CSS", () => {
  it("uses semantic tokens for the shared keyboard focus ring", () => {
    expect(css).toMatch(
      /button:focus-visible,\s*textarea:focus-visible\s*\{[^}]*outline:\s*var\(--focus-ring-width\)\s+solid\s+var\(--color-accent\);[^}]*outline-offset:\s*var\(--focus-ring-offset\);/s,
    );
  });
});

describe("reduced motion CSS", () => {
  it("disables the shared drawer animation in the reduce branch", () => {
    const reduced = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";
    expect(reduced).toMatch(/\.drawer-in[^{]*\{[^}]*animation:\s*none/s);
    expect(reduced).toMatch(/\.animate-spin[^{]*\{[^}]*animation:\s*none/s);
  });
});

describe("code theme CSS slots", () => {
  it("uses the selected theme backgrounds for light, dark, and nested light scopes", () => {
    expect(css).toMatch(/\.msg-body pre\s*\{[^}]*var\(--sdm-bg/s);
    expect(css).toMatch(/\.dark \.msg-body pre\s*\{[^}]*var\(--shiki-dark-bg/s);
    expect(css).toMatch(/\.dark \.light-scope \.msg-body pre\s*\{[^}]*var\(--sdm-bg/s);
    expect(css).toMatch(/\[data-streamdown="code-block-body"\][^{]*\{[^}]*background:\s*transparent/s);
  });
});

describe("diagram block CSS", () => {
  it("uses one tokenized card and removes spacing from the nested render surface", () => {
    expect(css).toMatch(
      /\[data-streamdown="mermaid-block"\]\s*\{[^}]*gap:\s*0[^}]*border-radius:\s*var\(--radius-pop\)[^}]*padding:\s*0/s,
    );
    expect(css).toMatch(
      /\[data-streamdown="mermaid-block"\]\s*>\s*:last-child\s*\{[^}]*border:\s*0[^}]*background:\s*var\(--color-markdown-code\)/s,
    );
    expect(css).toMatch(
      /\[data-streamdown="mermaid"\]\s*\{[^}]*margin:\s*0[^}]*border:\s*0[^}]*padding:\s*0/s,
    );
    expect(css).toMatch(
      /\[data-streamdown="mermaid-block-actions"\]\s*\{[^}]*border:\s*0[^}]*background:\s*transparent/s,
    );
  });
});
