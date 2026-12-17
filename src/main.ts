import { mount } from 'svelte';
import { platformCapabilities } from './lib/platform';
import { getCurrentWindow } from '@tauri-apps/api/window';
import App from './App.svelte';
import './app.css';
import { applyTheme, bootThemeKey, builtInThemes, parseTheme, type ThemeDefinition, type ThemeMode } from './lib/themes';

function bootTheme(): { theme: ThemeDefinition; mode: ThemeMode } {
  try {
    const cached = localStorage.getItem(bootThemeKey);
    if (cached) {
      const value = JSON.parse(cached) as { definition?: unknown; mode?: unknown };
      if (value.mode === 'light' || value.mode === 'dark' || value.mode === 'system')
        return { theme: parseTheme(JSON.stringify(value.definition)), mode: value.mode };
    }
  } catch { }
  return { theme: builtInThemes[0], mode: 'system' };
}

const boot = bootTheme();
applyTheme(document.documentElement, boot.theme, boot.mode, window.matchMedia('(prefers-color-scheme: dark)').matches);
let windowShown = false;
const showDesktopWindow = () => {
  if (windowShown || !platformCapabilities().desktop) return;
  windowShown = true;
  void getCurrentWindow().show().then(() => getCurrentWindow().setFocus());
};

mount(App, {
  target: document.getElementById('app')!,
  props: platformCapabilities().desktop ? { onready: showDesktopWindow } : {},
});

if (platformCapabilities().desktop) setTimeout(showDesktopWindow, 1500);
