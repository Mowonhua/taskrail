import { translate } from './i18n';

export const appearanceProperties = {
  'scrollbar-track': 'color',
  'scrollbar-thumb': 'color',
  'scrollbar-thumb-hover': 'color',
  'scrollbar-thumb-active': 'color',
  'scrollbar-radius': 'length',
  'scrollbar-thumb-shadow': 'shadow',
  'scrollbar-track-shadow': 'shadow',
  'window-material': 'material',
  'window-background': 'color',
  'surface-sheen-start': 'color',
  'surface-sheen-middle': 'color',
  'surface-sheen-end': 'color',
  'surface-reflection': 'color',
  'surface-saturation': 'factor',
  'surface-contrast': 'factor',
  'surface-brightness': 'factor',
  'sidebar-shadow': 'shadow',
  'workspace-shadow': 'shadow',
  'floating-border-top': 'color',
  'floating-border-right': 'color',
  'floating-border-bottom': 'color',
  'floating-border-left': 'color',
  'floating-radius-top-left': 'length',
  'floating-radius-top-right': 'length',
  'floating-radius-bottom-right': 'length',
  'floating-radius-bottom-left': 'length',
  'control-sheen-start': 'color',
  'control-sheen-end': 'color',
  'control-hover-background': 'color',
  'control-hover-shadow': 'shadow',
  'control-hover-lift': 'lift',
  'control-blur': 'length',
  'field-background': 'color',
  'backdrop-background': 'color',
  'sidebar-background': 'color',
  'floating-background': 'color',
  'menu-background': 'color',
  'sidebar-blur': 'length',
  'floating-blur': 'length',
  'control-shadow': 'shadow',
  'control-pressed-shadow': 'shadow',
  'field-shadow': 'shadow',
  'nav-active-shadow': 'shadow',
  'tabs-shadow': 'shadow',
  'tab-active-shadow': 'shadow',
  'floating-shadow': 'shadow',
  'task-checkbox-shadow': 'shadow',
  'task-checkbox-checked-shadow': 'shadow',
  'task-checkbox-border': 'color',
  'task-checkbox-checked-background': 'color',
  'task-checkbox-checked-color': 'color',
  'task-checkbox-checked-mark': 'symbol',
  'task-checkbox-checked-mark-size': 'length',
  'task-checkbox-checked-mark-width': 'length',
  'task-checkbox-checked-mark-height': 'length',
  'task-checkbox-checked-mark-radius': 'length',
  'task-checkbox-checked-mark-background': 'color',
  'task-checkbox-checked-mark-shadow': 'shadow',
  'control-radius': 'length',
  'field-radius': 'length',
  'nav-radius': 'length',
  'tabs-radius': 'length',
  'tab-radius': 'length',
  'floating-radius': 'length',
  'tabs-padding': 'length',
  'tabs-gap': 'length',
  'tab-active-weight': 'weight',
  'control-background': 'color',
  'control-border': 'color',
  'field-border': 'color',
  'nav-active-background': 'color',
  'tabs-background': 'color',
  'tab-active-background': 'color',
  'divider-color': 'color',
  'floating-border': 'color',
} as const;

export type ThemeAppearance = {
  [Key in keyof typeof appearanceProperties]?: typeof appearanceProperties[Key] extends 'length' | 'weight' | 'factor' | 'lift' ? number : string;
};

export function validateAppearance(value: unknown): ThemeAppearance {
  const fail = (): never => { throw new Error(`THEME_INVALID: ${translate('视觉参数需使用支持的颜色、尺寸、字重、完成标记或最多四层的像素阴影。')}`); };
  if (typeof value !== 'object' || value === null || Array.isArray(value)) return fail();
  const source = value as Record<string, unknown>;
  const result: Record<string, string | number> = {};
  for (const [key, kind] of Object.entries(appearanceProperties)) {
    if (!Object.hasOwn(source, key)) continue;
    const entry = source[key];
    if (kind === 'length' || kind === 'weight' || kind === 'factor' || kind === 'lift') {
      if (typeof entry !== 'number' || !Number.isFinite(entry)) return fail();
      if (kind === 'length' && (entry < 0 || entry > 32)) return fail();
      if (kind === 'factor' && (entry < .5 || entry > 2)) return fail();
      if (kind === 'lift' && (entry < 0 || entry > 2)) return fail();
      if (kind === 'weight' && (!Number.isInteger(entry) || entry < 100 || entry > 900)) return fail();
    } else {
      if (typeof entry !== 'string') return fail();
      if (kind === 'material' && !['opaque', 'transparent', 'blur', 'acrylic'].includes(entry)) return fail();
      if (kind === 'color' && !/^(#[0-9a-f]{6}(?:[0-9a-f]{2})?|transparent)$/i.test(entry)) return fail();
      if (kind === 'symbol' && entry !== '' && entry !== '✓' && entry !== '●') return fail();
      if (kind === 'shadow' && entry !== 'none') {
        const layers = entry.split(',');
        if (entry.length > 512 || layers.length > 4 || layers.some(layer => !/^(?:inset )?-?(?:0|[1-9]\d?)px -?(?:0|[1-9]\d?)px (?:0|[1-9]\d?)px #[0-9a-f]{6}(?:[0-9a-f]{2})?$/i.test(layer.trim()))) return fail();
      }
    }
    result[key] = entry;
  }
  return result as ThemeAppearance;
}

export function applyAppearance(root: HTMLElement, appearance?: ThemeAppearance): void {
  for (const key of Object.keys(appearanceProperties) as (keyof ThemeAppearance)[]) {
    const value = appearance && Object.hasOwn(appearance, key) ? appearance[key] : undefined;
    if (value === undefined) root.style.removeProperty(`--${key}`);
    else if (appearanceProperties[key] === 'symbol') root.style.setProperty(`--${key}`, JSON.stringify(value));
    else root.style.setProperty(`--${key}`, appearanceProperties[key] === 'length' || appearanceProperties[key] === 'lift' ? `${value}px` : String(value));
  }
}
