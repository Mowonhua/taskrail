import { invoke } from '@tauri-apps/api/core';
import { platformCapabilities } from './platform';

export const GENERIC_FAMILIES = ['sans-serif', 'serif', 'monospace', 'cursive', 'fantasy', 'system-ui'] as const;
export const DEFAULT_FONT_STACK = '"Microsoft YaHei", "PingFang SC", sans-serif';

export interface FontStackSlots {
  /** 依出现顺序排列的具名字体；第一项为主字体，第二项为备用字体。 */
  named: string[];
  generic: string | null;
}

export function isGenericFamily(family: string): boolean {
  return (GENERIC_FAMILIES as readonly string[]).includes(family.toLowerCase());
}

export function quoteFontFamily(family: string): string {
  return `"${family.replace(/\\/g, '\\\\').replace(/"/g, '\\"')}"`;
}

export function composeFontStack(named: string[], generic: string | null): string {
  const families = named.filter((family) => family.trim() !== '').map(quoteFontFamily);
  if (generic) families.push(generic);
  return families.join(', ');
}

function splitTopLevelFamilies(input: string): string[] {
  const families: string[] = [];
  let current = '';
  let quote: string | null = null;
  for (let index = 0; index < input.length; index += 1) {
    const character = input[index];
    if (quote) {
      if (character === '\\' && quote === '"' && input[index + 1]) {
        current += character + input[index + 1];
        index += 1;
        continue;
      }
      if (character === quote) quote = null;
      current += character;
      continue;
    }
    if (character === '"' || character === "'") {
      quote = character;
      current += character;
      continue;
    }
    if (character === ',') {
      families.push(current);
      current = '';
      continue;
    }
    current += character;
  }
  families.push(current);
  return families;
}

export function parseFontStack(input: string): FontStackSlots {
  const named: string[] = [];
  let generic: string | null = null;
  for (const token of splitTopLevelFamilies(input)) {
    const trimmed = token.trim();
    if (trimmed === '') continue;
    const quote = trimmed[0];
    let family: string;
    if ((quote === '"' || quote === "'") && trimmed.endsWith(quote) && trimmed.length > 1) {
      family = trimmed.slice(1, -1).replaceAll(`\\${quote}`, quote).replaceAll('\\\\', '\\');
    } else {
      family = trimmed.replaceAll(/["']/g, '');
    }
    family = family.trim().replaceAll(/\s+/g, ' ');
    if (family === '') continue;
    if (isGenericFamily(family)) generic = family.toLowerCase();
    else named.push(family);
  }
  return { named, generic };
}

const probeCache = new Map<string, boolean>();
const PROBE_CONTROLS = ['monospace', 'serif'] as const;

export function probeFontInstalled(family: string): boolean {
  if (isGenericFamily(family)) return true;
  if (probeCache.has(family)) return probeCache.get(family)!;
  let installed = false;
  if (typeof document !== 'undefined') {
    const context = document.createElement('canvas').getContext('2d');
    if (context) {
      const text = 'taskrail 正文字体 0123';
      for (const control of PROBE_CONTROLS) {
        context.font = `72px ${control}`;
        const baseline = context.measureText(text).width;
        context.font = `72px ${quoteFontFamily(family)}, ${control}`;
        if (Math.abs(context.measureText(text).width - baseline) > 0.5) {
          installed = true;
          break;
        }
      }
    }
  }
  probeCache.set(family, installed);
  return installed;
}

export function resetProbeCache(): void {
  probeCache.clear();
}

export const CURATED_BROWSER_FONTS: readonly string[] = [
  // Windows
  'Microsoft YaHei', 'SimSun', 'SimHei', 'KaiTi', 'FangSong', 'DengXian', 'Segoe UI', 'Consolas',
  'Cascadia Code', 'Arial', 'Calibri', 'Cambria', 'Times New Roman', 'Georgia', 'Verdana', 'Tahoma',
  'Trebuchet MS', 'Courier New', 'Comic Sans MS', 'Impact', 'Palatino Linotype',
  // macOS
  'PingFang SC', 'Hiragino Sans GB', 'Songti SC', 'Kaiti SC', 'STHeiti', 'Menlo', 'Monaco',
  'Helvetica Neue', 'Avenir Next', 'Optima', 'Hoefler Text', 'SF Mono',
  // 跨平台开源与常见中文字体
  'Noto Sans SC', 'Noto Serif SC', 'Noto Sans Mono CJK SC', 'Source Han Sans SC', 'Source Han Serif SC',
  'LXGW WenKai', 'LXGW WenKai Mono GB', 'Sarasa Gothic SC', 'HarmonyOS Sans SC', 'MiSans',
  'OPPO Sans', 'Alibaba PuHuiTi', 'Fira Code', 'JetBrains Mono', 'Source Code Pro', 'Roboto',
  'Open Sans', 'Lato', 'Inter', 'Oswald', 'Merriweather', 'Noto Sans', 'Noto Serif', 'Ubuntu'
];

let systemFontsPromise: Promise<string[]> | null = null;

export function loadSystemFontFamilies(): Promise<string[]> {
  systemFontsPromise ??= platformCapabilities().desktop
    ? invoke<string[]>('list_system_fonts').catch((error) => {
        systemFontsPromise = null;
        throw error;
      })
    : Promise.resolve(CURATED_BROWSER_FONTS.filter((family) => probeFontInstalled(family)));
  return systemFontsPromise;
}
