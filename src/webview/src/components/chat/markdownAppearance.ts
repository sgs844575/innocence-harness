import { useSyncExternalStore } from "react";
import { createShikiCodePlugin } from "../../lib/shikiPlugin";
import { createMermaidPlugin } from "../../lib/mermaidPlugin";
import { DEFAULT_CODE_THEME_DARK, DEFAULT_CODE_THEME_LIGHT } from "../../../../shared/codeThemes";
import type { CodeAppearance } from "./MarkdownView";

const listeners = new Set<() => void>();
let observer: MutationObserver | undefined;
let isDark = document.documentElement.classList.contains("dark");

/** 快照始终读取当前 DOM；模块变量只用于识别根类的实际变化。 */
function readDark(): boolean {
  return document.documentElement.classList.contains("dark");
}

function syncDark(): boolean {
  const next = readDark();
  if (next !== isDark) {
    isDark = next;
    listeners.forEach(listener => listener());
  }
  return next;
}

function subscribe(listener: () => void): () => void {
  // 无订阅期间根类可能已变化，先同步再登记，避免首帧沿用旧主题。
  syncDark();
  listeners.add(listener);
  if (!observer) {
    observer = new MutationObserver(syncDark);
    observer.observe(document.documentElement, { attributes: true, attributeFilter: ["class"] });
  }
  return () => {
    listeners.delete(listener);
    if (!listeners.size && observer) {
      observer.disconnect();
      observer = undefined;
    }
  };
}

interface AppearancePlugins {
  code: ReturnType<typeof createShikiCodePlugin>;
  mermaid: ReturnType<typeof createMermaidPlugin>;
}

const codePlugins = new Map<string, AppearancePlugins["code"]>();
const mermaidPlugins = new Map<boolean, AppearancePlugins["mermaid"]>();
const appearances = new Map<string, AppearancePlugins>();

/** 所有正文段共享主题观察者；主题对或明暗变化才替换对应的插件引用。 */
function appearance(light: string, dark: string, darkTheme: boolean): AppearancePlugins {
  const key = JSON.stringify([light, dark, darkTheme]);
  let plugins = appearances.get(key);
  if (!plugins) {
    const codeKey = JSON.stringify([light, dark]);
    let code = codePlugins.get(codeKey);
    if (!code) {
      code = createShikiCodePlugin(light, dark);
      codePlugins.set(codeKey, code);
    }
    let mermaid = mermaidPlugins.get(darkTheme);
    if (!mermaid) {
      mermaid = createMermaidPlugin();
      mermaidPlugins.set(darkTheme, mermaid);
    }
    plugins = { code, mermaid };
    appearances.set(key, plugins);
  }
  return plugins;
}

export function useMarkdownAppearance(code?: CodeAppearance): AppearancePlugins {
  const dark = useSyncExternalStore(subscribe, readDark, () => false);
  return appearance(code?.light ?? DEFAULT_CODE_THEME_LIGHT, code?.dark ?? DEFAULT_CODE_THEME_DARK, dark);
}
