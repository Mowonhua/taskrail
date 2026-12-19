export interface Project {
  id: string; name: string; path: string;
  icon?: string;
  archived?: boolean;
}
export type ViewMode = 'todo' | 'archive' | 'source';
export type CanvasPreviewDensity = 'compact' | 'medium' | 'spacious';
import type { ThemeDefinition, ThemeMode } from './themes';
import type { LocalePreference } from './i18n';
import type { TaskAnchor } from './editor/task-anchors';
export interface Preferences {
  locale?: LocalePreference;
  theme: ThemeMode; themeId?: string; fontFamily: string; fontSize: number; contentWidth: number;
  paragraphIndent: number;
  autoCheckUpdates?: boolean;
  autoDownloadUpdates?: boolean;
  /** 缺省为 false，沿用系统材质行为；true 时请求 Acrylic 在窗口失焦后继续透明。仅原生材质支持时生效。 */
  keepTransparentOnBlur?: boolean;
  sidebarView?: 'nav' | 'outline';
  sidebarOpen?: boolean;
  sortTopicsByUpdate?: boolean;
  headingAdd?: boolean;
  canvasPreview?: CanvasPreviewDensity;
}
export interface InspirationDoc {
  path: string;
  view?: ProjectView;
  active?: boolean;
}
export interface WindowPlacement {
  x?: number; y?: number; width?: number; height?: number;
  maximized?: boolean;
}
export interface AppConfig {
  onboarding?: import('./onboarding').GuideProgress;
  projects: Project[]; activeProjectId: string | null; preferences: Preferences; projectViews: Record<string, ProjectView>;
  activeTopicId?: string | null;
  lastTopicByScope?: Record<string, string>;
  topicOrder?: string[];
  pinnedTopicIds?: string[];
  /** 已完成迁入的旧版文件规范键；保留原始 projects 与 inspiration 以便随时续迁。 */
  importedLegacyKeys?: string[];
  legacyMigrationDismissed?: boolean;
  excludedProjectIds?: string[];
  customThemes?: ThemeDefinition[];
  inspiration?: InspirationDoc;
  window?: WindowPlacement;
}
export interface ProjectView {
  mode: ViewMode; cursor: number; scrollTop: number; folded: string[];
  expandedCompletedGroups?: string[];
  sourceView?: 'todo' | 'archive';
  sourceReturn?: SourceReturn;
}
export interface SourceReturn { cursor: number; scrollTop: number; anchor: number; offset: number }
export interface FileSnapshot { path: string; text: string; revision: string }
export interface RecoveryDraft { path: string; text: string; baseRevision: string; savedAt: number; anchors?: TaskAnchor[] }
export interface FilePort {
  isMissing(path: string): Promise<boolean>;
  read(path: string): Promise<FileSnapshot>;
  write(path: string, text: string, expectedRevision: string): Promise<FileSnapshot>;
  create(path: string, text: string): Promise<FileSnapshot>;
  loadConfig(): Promise<AppConfig | null>;
  saveConfig(config: AppConfig): Promise<void>;
  loadRecovery(path: string): Promise<RecoveryDraft | null>;
  saveRecovery(draft: RecoveryDraft): Promise<void>;
  clearRecovery(path: string): Promise<void>;
  chooseFile(create: boolean): Promise<string | null>;
  watch(path: string, onChange: () => void): Promise<() => void>;
  removeOwned?(path: string): Promise<void>;
}
