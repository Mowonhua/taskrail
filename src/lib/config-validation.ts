import type { AppConfig } from './contracts';
import { guideSteps } from './onboarding';
import { builtInThemes, validateTheme } from './themes';
import { translate } from './i18n';
import { parseProjectIcon } from './project-icons';
import { documentPathKey } from './resource-paths';

export function validateAppConfig(value: unknown): AppConfig | null {
  if (value === null) return null;
  const fail = (): never => { throw new Error(`STATE_CONFIG_INVALID: ${translate('项目配置格式无效，原配置已保留，请修复配置后重新打开应用。')}`); };
  if (!record(value) || !Array.isArray(value.projects)) return fail();
  const guide = value.onboarding;
  if (guide !== undefined && (!record(guide) || typeof guide.collapsed !== 'boolean' ||
      typeof guide.dismissed !== 'boolean' || !Array.isArray(guide.completed) ||
      guide.completed.some(id => !guideSteps.some(step => step.id === id)))) return fail();
  const identities = new Set<string>(); const paths = new Set<string>();
  for (const project of value.projects) {
    if (!record(project) || !nonempty(project.id) || !nonempty(project.name) || !nonempty(project.path)) return fail();
    if (project.archived !== undefined && typeof project.archived !== 'boolean') return fail();
    if (project.icon !== undefined && parseProjectIcon(project.icon) === null) return fail();
    const path = documentPathKey(project.path);
    if (identities.has(project.id) || paths.has(path)) return fail();
    identities.add(project.id); paths.add(path);
  }
  if (value.activeProjectId !== null && value.activeProjectId !== undefined && typeof value.activeProjectId !== 'string') return fail();
  if (value.activeTopicId !== null && value.activeTopicId !== undefined && typeof value.activeTopicId !== 'string') return fail();
  if (value.lastTopicByScope !== undefined && (!record(value.lastTopicByScope) ||
    Object.entries(value.lastTopicByScope).some(([scope, id]) =>
      !nonempty(id) || !(scope === 'local' ? !id.startsWith('r_') : /^r_[a-f0-9]{64}_$/.test(scope) && id.startsWith(scope))))) return fail();
  if (value.legacyMigrationDismissed !== undefined && typeof value.legacyMigrationDismissed !== 'boolean') return fail();
  for (const list of [value.topicOrder, value.pinnedTopicIds, value.importedLegacyKeys]) {
    if (list !== undefined && (!Array.isArray(list) || list.some(item => !nonempty(item)))) return fail();
  }
  const themeIds = new Set(builtInThemes.map(theme => theme.id));
  if (value.customThemes !== undefined) {
    if (!Array.isArray(value.customThemes)) return fail();
    for (const source of value.customThemes) {
      try {
        const theme = validateTheme(source);
        if (themeIds.has(theme.id)) return fail();
        themeIds.add(theme.id);
      } catch { return fail(); }
    }
  }
  if (value.preferences !== undefined) {
    if (!record(value.preferences)) return fail();
    const p = value.preferences;
    if (p.canvasPreview !== undefined && (typeof p.canvasPreview !== 'string' || !['compact', 'medium', 'spacious'].includes(p.canvasPreview))) return fail();
    if (p.locale !== undefined && typeof p.locale !== 'string') return fail();
    for (const flag of [p.autoCheckUpdates, p.autoDownloadUpdates, p.keepTransparentOnBlur, p.sidebarOpen, p.sortTopicsByUpdate, p.headingAdd]) if (flag !== undefined && typeof flag !== 'boolean') return fail();
    if (p.sidebarView !== undefined && p.sidebarView !== 'nav' && p.sidebarView !== 'outline') return fail();
    if (p.theme !== undefined && (typeof p.theme !== 'string' || !['light', 'dark', 'system'].includes(p.theme))) return fail();
    if (p.themeId !== undefined && (typeof p.themeId !== 'string' || !themeIds.has(p.themeId))) return fail();
    if (p.fontFamily !== undefined && typeof p.fontFamily !== 'string') return fail();
    for (const number of [p.fontSize, p.contentWidth]) if (number !== undefined && (typeof number !== 'number' || !Number.isFinite(number) || number <= 0)) return fail();
    if (p.paragraphIndent !== undefined && (typeof p.paragraphIndent !== 'number' || !Number.isFinite(p.paragraphIndent) || p.paragraphIndent < 0)) return fail();
  }
  if (value.window !== undefined) {
    if (!record(value.window)) return fail();
    const w = value.window;
    for (const coordinate of [w.x, w.y]) if (coordinate !== undefined && !Number.isFinite(coordinate)) return fail();
    for (const length of [w.width, w.height]) if (length !== undefined && (typeof length !== 'number' || !Number.isFinite(length) || length <= 0)) return fail();
    if (w.maximized !== undefined && typeof w.maximized !== 'boolean') return fail();
  }
  if (value.projectViews !== undefined) {
    if (!record(value.projectViews)) return fail();
    for (const view of Object.values(value.projectViews)) if (!validView(view)) return fail();
  }
  if (value.excludedProjectIds !== undefined) {
    if (!Array.isArray(value.excludedProjectIds) || value.excludedProjectIds.some(id => !nonempty(id))) return fail();
  }
  if (value.inspiration !== undefined) {
    if (!record(value.inspiration) || !nonempty(value.inspiration.path)) return fail();
    if (value.inspiration.active !== undefined && typeof value.inspiration.active !== 'boolean') return fail();
    if (value.inspiration.view !== undefined && !validView(value.inspiration.view)) return fail();
  }
  return value as unknown as AppConfig;
}
function validView(view: unknown): boolean {
  if (!record(view) || !['todo', 'archive', 'source'].includes(String(view.mode))) return false;
  if (typeof view.cursor !== 'number' || !Number.isSafeInteger(view.cursor) || view.cursor < 0) return false;
  if (typeof view.scrollTop !== 'number' || !Number.isFinite(view.scrollTop) || view.scrollTop < 0) return false;
  if (!Array.isArray(view.folded) || view.folded.some(key => typeof key !== 'string')) return false;
  if (view.expandedCompletedGroups !== undefined && (!Array.isArray(view.expandedCompletedGroups) || view.expandedCompletedGroups.some(key => typeof key !== 'string'))) return false;
  if (view.sourceView !== undefined && view.sourceView !== 'todo' && view.sourceView !== 'archive') return false;
  if (view.sourceReturn !== undefined) {
    if (!record(view.sourceReturn)) return false;
    for (const key of ['cursor', 'scrollTop', 'anchor', 'offset']) {
      const coordinate = view.sourceReturn[key];
      if (typeof coordinate !== 'number' || !Number.isFinite(coordinate) || (key !== 'offset' && coordinate < 0)) return false;
    }
  }
  return true;
}
function record(value: unknown): value is Record<string, unknown> { return typeof value === 'object' && value !== null && !Array.isArray(value); }
function nonempty(value: unknown): value is string { return typeof value === 'string' && value.trim().length > 0; }
