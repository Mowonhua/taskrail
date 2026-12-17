import paperPackage from '../../themes/paper.json';
import monoPackage from '../../themes/mono.json';
import neumorphicPackage from '../../themes/neumorphic.json';
import liquidGlassPackage from '../../themes/liquid-glass.json';
import frostedGlassPackage from '../../themes/frosted-glass.json';
import { applyAppearance, validateAppearance, type ThemeAppearance } from './theme-appearance';
import { translate } from './i18n';

export type ThemeMode = 'light' | 'dark' | 'system';
export const bootThemeKey = 'taskrail:boot-theme';
export const paletteKeys = ['canvas', 'sidebar', 'surface', 'ink', 'muted', 'line', 'accent', 'accent-soft', 'hover', 'danger', 'code', 'selection', 'selection-ink'] as const;
export type ThemePalette = Record<typeof paletteKeys[number], string>;
export interface ThemeDefinition {
  version: 1;
  id: string;
  name: string;
  monochrome?: boolean;
  corners?: 'rounded' | 'square';
  appearance?: { light: ThemeAppearance; dark: ThemeAppearance };
  light: ThemePalette;
  dark: ThemePalette;
}

export const builtInThemes: readonly ThemeDefinition[] = [paperPackage, monoPackage, neumorphicPackage, liquidGlassPackage, frostedGlassPackage].map(validateTheme);

export function validateTheme(value: unknown): ThemeDefinition {
  const fail = (): never => { throw new Error(`THEME_INVALID: ${translate('主题需包含 version: 1、唯一 id、名称及完整的浅色和深色六位十六进制配色。')}`); };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail();
  const theme = value as Record<string, unknown>;
  if (theme.version !== 1 || typeof theme.id !== 'string' || !/^[a-z][a-z0-9-]{0,63}$/.test(theme.id)) return fail();
  if (typeof theme.name !== 'string' || !theme.name.trim() || theme.name.length > 80) return fail();
  if (theme.monochrome !== undefined && typeof theme.monochrome !== 'boolean') return fail();
  if (theme.corners !== undefined && theme.corners !== 'rounded' && theme.corners !== 'square') return fail();
  let appearance: ThemeDefinition['appearance'];
  if (theme.appearance !== undefined) {
    if (typeof theme.appearance !== 'object' || theme.appearance === null || Array.isArray(theme.appearance)) return fail();
    const source = theme.appearance as Record<string, unknown>;
    appearance = { light: validateAppearance(source.light), dark: validateAppearance(source.dark) };
  }
  const palettes = {} as Record<'light' | 'dark', ThemePalette>;
  for (const mode of ['light', 'dark'] as const) {
    const source = theme[mode];
    if (typeof source !== 'object' || source === null || Array.isArray(source)) return fail();
    const colors = source as Record<string, unknown>;
    palettes[mode] = {} as ThemePalette;
    for (const key of paletteKeys) {
      if (!Object.hasOwn(colors, key) || typeof colors[key] !== 'string' || !/^#[0-9a-f]{6}$/i.test(colors[key])) return fail();
      palettes[mode][key] = colors[key];
    }
  }
  if (theme.monochrome && new Set(Object.values(palettes).flatMap(palette => Object.values(palette).map(color => color.toUpperCase()))).size !== 2) return fail();
  return { version: 1, id: theme.id, name: theme.name.trim(), ...(theme.monochrome === undefined ? {} : { monochrome: theme.monochrome }), ...(theme.corners === undefined ? {} : { corners: theme.corners }), ...(appearance === undefined ? {} : { appearance }), ...palettes };
}
export function parseTheme(text: string): ThemeDefinition {
  if (text.length > 65536) throw new Error(`THEME_INVALID: ${translate('主题文件不能超过 64 KiB。')}`);
  let value: unknown;
  try { value = JSON.parse(text.replace(/^\uFEFF/, '')); }
  catch { throw new Error(`THEME_INVALID: ${translate('主题文件不是有效的 JSON。')}`); }
  return validateTheme(value);
}
export function applyTheme(root: HTMLElement, theme: ThemeDefinition, mode: ThemeMode, systemDark: boolean): void {
  const resolved = mode === 'system' ? (systemDark ? 'dark' : 'light') : mode;
  root.dataset.theme = resolved;
  root.dataset.corners = theme.corners ?? 'rounded';
  root.dataset.monochrome = String(theme.monochrome === true);
  applyAppearance(root, theme.monochrome ? undefined : theme.appearance?.[resolved]);
  root.style.colorScheme = resolved;
  for (const key of paletteKeys) root.style.setProperty(`--${key}`, theme[resolved][key]);
}
