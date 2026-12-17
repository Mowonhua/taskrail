import { isTauri } from '@tauri-apps/api/core';
export function platformCapabilities(native = isTauri(), userAgent = navigator.userAgent) {
  const android = native && /Android/i.test(userAgent);
  return { native, android, desktop: native && !android };
}

export function isWindowsDesktop(desktop = platformCapabilities().desktop, userAgent = navigator.userAgent): boolean {
  return desktop && /Windows/i.test(userAgent);
}
