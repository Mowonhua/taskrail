import { derived, readonly, writable } from 'svelte/store';
import { coreMessages } from './core-messages';
import { appMessages } from './app-messages';
import { editorMessages } from './editor-messages';
import { taskRowMessages } from './task-row-messages';
import { platformMessages } from './platform-messages';
import { collaborationMessages } from './collaboration-messages';

export type Locale = 'zh-CN' | 'en';
export type LocalePreference = Locale | 'system';
export type Translator = (source: string, parameters?: Record<string, string | number>) => string;

export function resolveLocale(preference: unknown, languages: readonly string[] = []): Locale {
  if (preference === 'en') return 'en';
  if (preference !== 'system') return 'zh-CN';
  for (const language of languages) {
    if (/^zh(?:-|$)/i.test(language)) return 'zh-CN';
    if (/^en(?:-|$)/i.test(language)) return 'en';
  }
  return 'en';
}
export function createTranslator(language: Locale): Translator {
  return (source, parameters = {}) => {
    const template = language === 'en' && Object.hasOwn(messages, source) ? messages[source] : source;
    return template.replace(/\{(\w+)\}/g, (token, name: string) => Object.hasOwn(parameters, name) ? String(parameters[name]) : token);
  };
}
export function setLocalePreference(preference: LocalePreference): void {
  currentPreference = preference;
  currentLocale = resolveLocale(preference, typeof navigator === 'undefined' ? [] : navigator.languages);
  if (typeof document !== 'undefined') document.documentElement.lang = currentLocale;
  languageStore.set(currentLocale);
}
export const translate: Translator = (source, parameters) => createTranslator(currentLocale)(source, parameters);

const messages: Record<string, string> = {
  ...coreMessages, ...appMessages, ...editorMessages, ...platformMessages,
  ...collaborationMessages, ...taskRowMessages,
};
let currentPreference: LocalePreference = 'zh-CN';
let currentLocale: Locale = 'zh-CN';
const languageStore = writable<Locale>(currentLocale);
export const locale = readonly(languageStore);
export const t = derived(locale, createTranslator);

if (typeof window !== 'undefined') {
  const handleLanguageChange = () => { if (currentPreference === 'system') setLocalePreference('system'); };
  window.addEventListener('languagechange', handleLanguageChange);
  import.meta.hot?.dispose(() => window.removeEventListener('languagechange', handleLanguageChange));
}
