// QA 守卫（AC-1 / AC-3）：三个令牌块同名同值（浅色镜像逐值相等、暗色全键非空）、
// 本轮新增令牌在三块齐备、v4 胶囊令牌已退场、减弱动效分支覆盖本轮全部动效。
import { readFileSync } from "node:fs";
import { fileURLToPath } from "node:url";
import { describe, expect, it } from "vitest";

const css = readFileSync(fileURLToPath(new URL("./app.css", import.meta.url)), "utf8");

function tokenBlock(pattern: RegExp): string {
  const match = [...css.matchAll(pattern)].find((entry) => entry[1]?.includes("--color-background"));
  if (!match) throw new Error("semantic token block not found");
  return match[1]!;
}

function tokenValues(block: string): Record<string, string> {
  const out: Record<string, string> = {};
  for (const match of block.matchAll(/(--[\w-]+)\s*:\s*([^;]+);/g)) out[match[1]!] = match[2]!.trim();
  return out;
}

const theme = tokenValues(tokenBlock(/@theme\s*\{([^}]*)\}/gs));
const dark = tokenValues(tokenBlock(/(?:^|\n)\.dark\s*\{([^}]*)\}/g));
const lightScope = tokenValues(tokenBlock(/(?:^|\n)\.light-scope\s*\{([^}]*)\}/g));

// 本轮新增令牌（实现名；交接规格 13.5 的 --color-capsule-hover / --layout-row-padding-inline-end
// 在实现里叫 --color-capsule-border-hover / --layout-row-padding-end）。
const NEW_LAYOUT = [
  "--layout-capsule-gap", "--layout-capsule-gap-narrow", "--layout-capsule-border-width",
  "--layout-capsule-blur", "--layout-capsule-max-width", "--layout-capsule-padding-inline-start",
  "--layout-capsule-padding-inline-end", "--layout-capsule-line-height", "--layout-capsule-secondary-line-height",
  "--layout-capsule-pop-width", "--layout-capsule-pop-offset", "--layout-capsule-pop-edge",
  "--layout-sidebar-width", "--layout-sidebar-row-height", "--layout-sidebar-section-height",
  "--layout-sidebar-indent", "--layout-sidebar-footer-gap", "--layout-sidebar-icon-btn",
  "--layout-list-gap", "--layout-row-padding-inline", "--layout-row-padding-end", "--layout-row-gap-narrow",
  "--layout-dot-unread", "--layout-menu-width", "--layout-frame-border-width", "--layout-sidebar-divider-width",
] as const;
const NEW_COLOR = [
  "--color-capsule-border", "--color-capsule-border-hover", "--shadow-status-pop", "--shadow-frame",
  "--radius-row", "--radius-control-sm", "--color-row-hover", "--color-row-selected",
  "--color-status-unread", "--color-text-secondary", "--color-text-tertiary",
  "--icon-size-xs", "--icon-size-2xs", "--font-weight-medium", "--font-size-kbd", "--tracking-kbd",
] as const;

describe("refresh token blocks agree", () => {
  it("keeps the nested light scope value-identical to the default theme block", () => {
    expect(lightScope).toEqual(theme);
  });

  it("defines every default token in the dark block with a non-empty value", () => {
    for (const key of Object.keys(theme)) {
      expect(dark[key], key).toBeTruthy();
    }
    expect(Object.keys(dark).sort()).toEqual(Object.keys(theme).sort());
  });

  it("carries every new layout token in all three blocks with one shared value", () => {
    for (const key of NEW_LAYOUT) {
      expect(theme[key], key).toBeTruthy();
      expect(dark[key], key).toBe(theme[key]);
      expect(lightScope[key], key).toBe(theme[key]);
    }
  });

  it("carries every new color/radius/font token in all three blocks", () => {
    for (const key of NEW_COLOR) {
      expect(theme[key], key).toBeTruthy();
      expect(dark[key], key).toBeTruthy();
      expect(lightScope[key], key).toBe(theme[key]);
    }
  });

  it("pins the signed-off shell and sidebar dimensions", () => {
    expect(theme["--layout-sidebar-width"]).toBe("264px");
    expect(theme["--layout-sidebar-row-height"]).toBe("32px");
    expect(theme["--layout-sidebar-icon-btn"]).toBe("24px");
    expect(theme["--radius-row"]).toBe("8px");
    expect(theme["--layout-frame-border-width"]).toBe("0.5px");
    expect(theme["--shadow-frame"]).toBe("0 1px 2px 0 rgb(0 0 0 / 5%)");
    expect(theme["--font-weight-medium"]).toBe("500");
  });

  it("retires the v4 pill tokens and never adds pending/error status tokens", () => {
    for (const key of ["--layout-pill-gap", "--layout-pill-padding-inline", "--layout-pill-title-max", "--layout-dot-pending", "--layout-dot-error"]) {
      expect(css, key).not.toContain(`${key}:`);
    }
  });
});

describe("reduced motion covers every refresh animation", () => {
  const reduced = css.match(/@media\s*\(prefers-reduced-motion:\s*reduce\)\s*\{([\s\S]*?)\n\}/)?.[1] ?? "";

  it.each([".drawer-in", ".dropdown-in", ".modal-in", ".animate-spin", ".icon-swap", ".text-swap"])(
    "stops %s in the reduce branch",
    (selector) => {
      const escaped = selector.replace(".", "\\.");
      expect(reduced).toMatch(new RegExp(`${escaped}[^{]*\\{[^}]*animation:\\s*none`, "s"));
    },
  );

  it("stops the summary accordion transition in the reduce branch", () => {
    expect(reduced).toMatch(/\.acc-panel\s*\{[^}]*transition:\s*none/s);
  });
});