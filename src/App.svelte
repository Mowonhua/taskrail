<script lang="ts">
  import { defaultPreferences } from './lib/config-defaults';
  import OnboardingChecklist from './lib/OnboardingChecklist.svelte';
  import { detectGuideSetup, guideSteps, type GuideProgress, type GuideStep } from './lib/onboarding';
  import { dismissOnOutsidePress, modalFocus } from './lib/dialog';
  import { downloadCanvasFile, exportMarkdownFile, exportThemeTemplateFile } from './lib/file-export';
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteSet } from 'svelte/reactivity';
  import {
    AccountAvatar, AgentPanel, ServicePanel, ServiceUnreachable, SharePanel,
    fetchProfile, LOCAL_CONNECTION_ID, serviceScopeKey, localClient, type ServiceConnection,
  } from './lib/collaboration';
  import { createWorkspaceServices } from './lib/session/workspace-services.svelte';
  import { createTopicSessions, toSummary, type TopicSessions } from './lib/session/topic-sessions.svelte';
  import { canWrite, disconnected } from './lib/session/service-topics';
  import {
    AssignmentInbox, AssignmentList, AssignmentSettings, clearDiscussionDrafts,
    type AssignmentSession, type Destination, type InboxEntry,
  } from './lib/assignments';
  import { bindDiscussion } from './lib/session/topic-discussion';
  import { topicErrorCode } from './lib/topics/errors';
  import { locale, t, setLocalePreference } from './lib/i18n';
  import { flip } from 'svelte/animate';
  import { fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { isWindowsDesktop, platformCapabilities } from './lib/platform';
  import appIcon from '../src-tauri/icons/icon.png';
  import WindowControls from './lib/WindowControls.svelte';
  import UpdatePanel from './lib/UpdatePanel.svelte';
  import Toast from './lib/Toast.svelte';
  import SettingsPanel from './lib/SettingsPanel.svelte';
  import ArchiveSettings from './lib/topics/ArchiveSettings.svelte';
  import ImportDialog from './lib/topics/ImportDialog.svelte';
  import TopicDiffDialog from './lib/topics/TopicDiffDialog.svelte';
  import SearchPanel from './lib/topics/SearchPanel.svelte';
  import AggregateView from './lib/topics/AggregateView.svelte';
  import ProjectIcon from './lib/ProjectIcon.svelte';
  import ProjectIconPicker from './lib/ProjectIconPicker.svelte';
  import { UpdateCoordinator } from './lib/updater/update-coordinator';
  import type { UpdateStatus } from './lib/updater/contracts';
  import { formatBytes } from './lib/updater/format-bytes';
  import packageInfo from '../package.json';
  import { invoke } from '@tauri-apps/api/core';
  import { getTaskAnchors, type TaskAnchor } from './lib/editor';
  import { canDelegate, delegationShortcutLabel, taskAt } from './lib/editor/task-menu';
  import { BrowserFilePort } from './lib/browser-files';
  import type { AppConfig, FilePort, ViewMode } from './lib/contracts';
  import { createTopicPort, type TopicDocument, type TopicPort, type TopicSummary } from './lib/topics';
  import {
    collectLegacySources,
    type LegacyImportSource,
    exportTopicZip,
    reorderTopics,
    resolveTopicsDirectory,
    togglePinnedTopic,
  } from './lib/session/topic-transfer';
  import { errorMessage } from './lib/errors';
  import { createTopicIndex } from './lib/session/topic-index.svelte';
  import { getHiddenRanges, taskIsArchived } from './lib/markdown';
  import { activeOutlineFrom, outlineEntries } from './lib/markdown/outline';
  import { validateAppConfig } from './lib/config-validation';
  import { applyTheme, bootThemeKey, builtInThemes, parseTheme } from './lib/themes';
  import { WindowMaterialController, type WindowMaterial } from './lib/window-material';
  import { registerDrawerGestures } from './lib/mobile-navigation';
  import { createCardWindowController } from './lib/card-window';
  import CanvasPanel from './lib/canvas/CanvasPanel.svelte';
  import './lib/canvas/canvas.css';
  import { createCanvasAssetPort } from './lib/canvas/assets';
  import type { CanvasSession } from './lib/canvas/types';
  import { createTopicBackupController, TauriTopicBackupPort } from './lib/topics/backups';

  let { onready }: { onready?: () => void } = $props();
  const { native, android, desktop } = platformCapabilities();
  const mobile = android || import.meta.env.DEV && new URLSearchParams(location.search).has('mobile-preview');
  const showCliTools = !mobile && isWindowsDesktop(desktop);
  const steps = guideSteps.filter(step => (step.id !== 'cli' || showCliTools) && (step.id !== 'skill' || desktop));
  const narrowWindow = window.matchMedia('(max-width: 600px)');
  let compact = $state(mobile || (!native && narrowWindow.matches));
  const canvasAssets = createCanvasAssetPort(native);
  let canvasSession = $state.raw<CanvasSession | null>(null);
  let canvasClosing = $state(false);
  let canvasPanel = $state.raw<CanvasPanel>();
  let bundleBusy = $state(false);
  const windowMaterial = new WindowMaterialController(document.documentElement, (material, theme, keepTransparentOnBlur) =>
    desktop ? invoke<boolean>('set_window_material', { material, theme: theme === 'system' ? null : theme, keepTransparentOnBlur }) : Promise.resolve(false));

  let files: FilePort;
  let topics: TopicPort;
  let settingsPanel = $state.raw<SettingsPanel>();
  let serviceTarget = $state.raw<TopicSummary | null>(null);
  let destination = $state('');
  let disposed = false;
  let topicsDir = 'topics';
  let editorHost: HTMLDivElement;
  let config = $state<AppConfig>({ projects: [], activeProjectId: null, activeTopicId: null, preferences: { ...defaultPreferences }, projectViews: {} });
  const guide = $derived(config.onboarding);
  const guideFinished = $derived(steps.every(step => guide?.completed.includes(step.id)));
  let settingsTarget = $state<'cli' | 'skill' | 'agents' | 'services' | 'appearance'>('appearance');
  let ready = $state(false);
  let configReady = $state(false);
  let booted = $state(false);
  let configError = $state('');
  let updater: UpdateCoordinator | undefined;
  let updateStatus = $state<UpdateStatus>({ kind: 'idle' });
  const updateNotice = $derived.by(() => {
    switch (updateStatus.kind) {
      case 'ready': return $t('更新已就绪');
      case 'available': return $t('发现新版本');
      case 'downloading': return $t('正在下载更新…');
      default: return '';
    }
  });
  const updateDownloadSize = $derived(updateStatus.kind === 'downloading' && updateStatus.downloadedBytes !== undefined
    ? ` ${formatBytes(updateStatus.downloadedBytes)}${updateStatus.totalBytes ? ` / ${formatBytes(updateStatus.totalBytes)}` : ''}`
    : '');
  let updateInstalling = $state(false);
  let backupBusy = $state(false);
  let screen = $state<'project' | 'all' | 'assignments'>('project');
  let sidebar = $state(true);
  let sidebarView = $state<'nav' | 'outline'>('nav');
  let activeHeadingFrom = $state<number | null>(null);
  let reducedMotion = $state(false);
  let cardMode = $state(false);
  let cardTransitioning = $state(false);
  let appShell: HTMLDivElement;
  const cardWindow = desktop ? createCardWindowController() : undefined;

  async function toggleCardMode(event: MouseEvent): Promise<void> {
    if (cardTransitioning) return;
    cardTransitioning = true;
    const button = event.currentTarget as HTMLButtonElement;
    const animate = !window.matchMedia('(prefers-reduced-motion: reduce)').matches;
    let transition: Animation | undefined;
    try {
      if (animate && appShell.animate) {
        transition = appShell.animate([{ opacity: 1 }, { opacity: 0 }], { duration: 100, easing: 'ease-out', fill: 'forwards' });
        await transition.finished;
      }
      if (cardMode) await cardWindow?.exit({ animate });
      else await cardWindow?.enter({ animate });
      cardMode = !cardMode;
      menuOpen = false;
      topicIndex.closeSearch();
      await tick();
      transition?.cancel();
      if (animate && appShell.animate) {
        transition = appShell.animate([{ opacity: 0 }, { opacity: 1 }], { duration: 160, easing: 'ease-out', fill: 'forwards' });
        await transition.finished;
      }
      if (event.detail > 0) button.blur();
    } catch (error) {
      notify($t("卡片模式切换失败：{error}", { error: errorMessage(error) }));
    } finally {
      transition?.cancel();
      cardTransitioning = false;
      if (event.detail === 0) {
        await tick();
        button.focus({ preventScroll: true });
      }
    }
  }

  let projectFilter = $state('');
  let projectSearchOpen = $state(false);
  let draggedTopicId = $state<string | null>(null);
  let topicDropTarget = $state<{ id: string; after: boolean } | null>(null);
  let configTimer: ReturnType<typeof setTimeout>;
  let configQueue: Promise<void> = Promise.resolve();
  let toast = $state<{ message: string; undoable: boolean } | null>(null);
  let fatal = $state('');
  let menuOpen = $state(false);
  let topicMenu = $state<{ topic: TopicSummary; x: number; y: number } | null>(null);
  let crumbMenu = $state<{ x: number; y: number } | null>(null);
  let removeTarget = $state<TopicSummary | null>(null);
  let renameTarget = $state<TopicSummary | null>(null);
  let iconTarget = $state<TopicSummary | null>(null);
  let dialog = $state<'import' | 'rename' | 'settings' | 'help' | 'conflict' | 'recovery' | 'remove' | 'archived-topics' | 'updates' | 'icon' | 'profile' | 'share' | 'migrate' | 'assignment-settings' | 'inbox' | 'force-end' | null>(null);
  let topicNameInput = $state('');
  const settingsDialog = $derived(dialog === 'settings' || dialog === 'profile' || dialog === 'updates');
  let systemDark = $state(false);
  let themeImportBusy = $state(false);
  let themeExportBusy = $state(false);

  let missingLegacyKeys = $state.raw<Set<string> | null>(null);
  let importBusy = $state(false);

  const themes = $derived([...builtInThemes, ...(config.customThemes ?? [])]);
  const selectedTheme = $derived(themes.find(theme => theme.id === config.preferences.themeId) ?? builtInThemes[0]);
  const resolvedThemeMode = $derived(config.preferences.theme === 'system' ? (systemDark ? 'dark' : 'light') : config.preferences.theme);
  const selectedWindowMaterial = $derived((selectedTheme.monochrome ? 'opaque' :
    selectedTheme.appearance?.[resolvedThemeMode]?.['window-material'] ?? 'opaque') as WindowMaterial);

  const pinnedTopicIds = $derived(new Set(config.pinnedTopicIds ?? []));
  const workspaceServices = createWorkspaceServices({
    native, desktop,
    isDisposed: () => disposed,
    localLabel: () => $t('本机内嵌'),
    localTopics: () => topics,
    hasConflict: id => topicSessions.hasConflict(id),
    getActiveTopicId: () => topicSessions.active?.topic.id,
    getTopicSummaries: () => topicSessions.topicSummaries,
    onFlushBeforeSwitch: () => topicSessions.flushBeforeSwitch(),
    onPersistConfig: persistConfig,
    onConnectionDropped(id) {
      const account = accounts.get(id);
      if (!account) return;
      clearDiscussionDrafts(account);
      unread.delete(account.serviceId);
      accounts.delete(id);
    },
    onResetNavigation() {
      projectFilter = '';
      topicIndex.query = '';
      topicSessions.clearPendingResume();
    },
    onServiceSwitched: () => topicSessions.onServiceSwitched(),
    onTopicsRevoked: ids => topicSessions.removeTopics(ids),
    onTopicConflict: (id, local, external) => topicSessions.recordConflict(id, local, external),
    onTopicSaved: (id, library, doc) => topicSessions.handleExternalSave(id, library, doc),
    onRefreshSummary: summary => topicSessions.refreshSummary(summary),
    onRoleWillLoseWrite(id) {
      if (topicSessions.active?.topic.id === id && canvasSession && !canvasSession.readOnly) {
        void canvasPanel?.flush();
        closeCanvas();
      }
    },
    onRoleApplied: (id, role) => topicSessions.applyRoleChange(id, role),
    onMissingImages: warnMissingImages,
    onScheduleIndex: () => topicIndex.schedule(),
    onOpenAccountPanel: () => settingsPanel?.openAccount(),
    onOpenProfileDialog: () => openDialog('profile'),
    isSettingsDialogOpen: () => settingsDialog,
    hasOpenDialog: () => !!dialog,
    onRetryRecovered: (target, prefix) => topicSessions.onRetryRecovered(target, prefix),
    notify,
  });
  const topicIndex = createTopicIndex({
    native,
    isAllScreen: () => screen === 'all',
    orderedTopics: () => topicSessions.orderedTopics,
    availableTopics: () => topicSessions.availableTopics,
    excludedProjectIds: () => topicSessions.excludedProjectIds,
    hasRole: workspaceServices.hasRole,
    checkRole: workspaceServices.checkRole,
    editable: workspaceServices.editable,
    libraryFor: workspaceServices.libraryFor,
    portFor: workspaceServices.portFor,
    sessionStateFor: id => topicSessions.sessionStateFor(id),
    topicsDir: () => topicsDir,
    onDiscussionFailure: discussionFailure,
  });
  const topicSessions: TopicSessions = createTopicSessions({
    native, mobile, workspaceServices, topicIndex, canvasAssets, openCanvas,
    get config() { return config; },
    get files() { return files; },
    get topics() { return topics; },
    get topicsDir() { return topicsDir; },
    get editorHost() { return editorHost; },
    get compact() { return compact; },
    get disposed() { return disposed; },
    get backupBusy() { return backupBusy; },
    get writebackBlocked() { return !!backupController?.writebackBlocked; },
    get showServiceUnreachable() { return showServiceUnreachable; },
    get screen() { return screen; },
    set screen(next) { screen = next; },
    get sidebar() { return sidebar; },
    set sidebar(open) { sidebar = open; },
    hasCanvas: () => !!canvasSession,
    flushCanvas: () => canvasPanel?.flush(),
    hasOpenDialog: () => !!dialog,
    isSettingsDialogOpen: () => settingsDialog,
    hasOpenMenu: () => menuOpen || !!topicMenu,
    onOpenProfileDialog: () => openDialog('profile'),
    onOpenRecovery: () => { dialog = 'recovery'; },
    onCloseDialog(action) {
      dialog = null;
      if (action === 'rename') renameTarget = null;
      if (action === 'icon') iconTarget = null;
      if (action === 'remove') removeTarget = null;
    },
    onCloseTopicMenu: () => { topicMenu = null; },
    onOpenProject(blank) {
      menuOpen = false;
      if (blank) {
        topicMenu = null;
        crumbMenu = null;
        topicIndex.closeSearch();
      }
      toast = null;
      fatal = '';
      screen = 'project';
    },
    onTopicsRemoved(ids, includesActive) {
      if (topicMenu && ids.has(topicMenu.topic.id)) topicMenu = null;
      if (serviceTarget && ids.has(serviceTarget.id)) {
        if (dialog === 'share' || dialog === 'migrate') dialog = null;
        serviceTarget = null;
      }
      if (topicSessions.recovery && ids.has(topicSessions.recovery.topic.id) && dialog === 'recovery') dialog = null;
      if (renameTarget && ids.has(renameTarget.id)) renameTarget = null;
      if (removeTarget && ids.has(removeTarget.id)) removeTarget = null;
      if (iconTarget && ids.has(iconTarget.id)) iconTarget = null;
      if (includesActive) {
        if (dialog === 'conflict') dialog = null;
        canvasSession = null;
      }
    },
    onFatal: message => { fatal = message; },
    onActivityChanged: activityChanged,
    hasDiscussion: session => rows?.session === session,
    onRebindDiscussion(session) {
      if (rows?.session === session) rows.rebind();
    },
    onRefreshDiscussion(session) {
      if (!rows || session && rows.session !== session) return false;
      void rows.refresh();
      return true;
    },
    onDestroyDiscussion: () => rows?.destroy(),
    scheduleConfig, persistConfig, notify,
  });
  const visibleTopics = $derived(topicSessions.availableTopics.filter(topic => topic.name.toLocaleLowerCase().includes(projectFilter.toLocaleLowerCase())));
  const unimportedLegacySources = $derived(collectLegacySources(config, $t('灵感')).filter(source => !source.imported));
  const availableLegacySources = $derived.by(() => {
    const missing = missingLegacyKeys;
    return missing ? unimportedLegacySources.filter(source => !missing.has(source.key)) : [];
  });
  const activeConnection = $derived(topicSessions.activeTopic ? workspaceServices.connectionFor(topicSessions.activeTopic.id) : workspaceServices.selectedConnection);
  const showServiceUnreachable = $derived(
    workspaceServices.remoteOffline && (
      workspaceServices.signedOut
      || (screen === 'project' && !topicSessions.hasCachedActiveTopic)
      || screen === 'assignments'
      || (screen === 'all' && topicSessions.aggregatedTopics.length === 0)
    ),
  );
  const showLegacyBanner = $derived(booted && !workspaceServices.signedOut && !fatal && !showServiceUnreachable && !config.legacyMigrationDismissed && availableLegacySources.length > 0);

  const accounts = new Map<string, AssignmentSession>();
  const unread = new SvelteSet<string>();
  let activityVersion = $state(0);
  let rows = $state.raw<ReturnType<typeof bindDiscussion> | null>(null);
  let forceEnd = $state.raw<(() => void) | null>(null);
  const panelAccount = $derived(workspaceServices.selectedConnection && accountFor(workspaceServices.selectedConnection));
  const hasUnread = $derived(!!panelAccount && unread.has(panelAccount.serviceId));
  const offline = $derived(!!topicSessions.activeTopic && (topicSessions.activeTopic.revision < 0 ||
    workspaceServices.isOffline(workspaceServices.libraryFor(topicSessions.activeTopic.id)?.prefix ?? '')));
  const canConfigure = $derived(topicSessions.writable && !!rows?.discussion.version && rows.discussion.agents.length > 0
    && !topicSessions.activeTopic?.archived && !offline && !topicSessions.conflict);

  function accountFor(connection: ServiceConnection): AssignmentSession | undefined {
    const library = connection.remote ? workspaceServices.libraryForConnection(connection.id) : null;
    if (connection.remote && !library) return;
    const key = connection.id;
    const existing = accounts.get(key);
    if (existing && existing.profile === connection.profile) return existing;
    const client = library?.client ?? localClient;
    const session: AssignmentSession = {
      serviceId: library?.prefix ?? LOCAL_CONNECTION_ID,
      profile: connection.profile,
      async rpc<T>(action: string, params: Record<string, unknown>) {
        if (disposed || accounts.get(key) !== session) throw disconnected();
        const result = await client.rpc<T>(action, params);
        if (disposed || accounts.get(key) !== session) throw disconnected();
        if (action === 'ack') void checkInbox(session);
        return result;
      },
    };
    accounts.set(key, session);
    return session;
  }

  async function checkInbox(session: AssignmentSession): Promise<void> {
    try {
      const items = await session.rpc<InboxEntry[]>('inbox', { after: 0, limit: 1 });
      if (items.length) unread.add(session.serviceId);
      else unread.delete(session.serviceId);
    } catch (error) {
      if (topicErrorCode(error) !== 'UNAUTHORIZED' || disposed) return;
      const library = workspaceServices.libraryByPrefix(session.serviceId);
      if (library && workspaceServices.currentLibrary === library && accounts.get(library.connectionId) === session) {
        await library.offline.revoke(null, error);
      }
    }
  }

  $effect(() => {
    const session = workspaceServices.selectedConnection && accountFor(workspaceServices.selectedConnection);
    if (!session) return;
    const refresh = () => {
      if (document.hidden || backupBusy || backupController?.writebackBlocked) return;
      activityVersion++;
      void checkInbox(session);
    };
    untrack(refresh);
    const timer = setInterval(refresh, 30000);
    return () => clearInterval(timer);
  });

  function activityChanged(): void {
    activityVersion++;
    if (screen === 'all' || topicIndex.searchOpen) topicIndex.schedule();
    const account = activeConnection && accountFor(activeConnection);
    if (account) void checkInbox(account);
  }

  function discussionFailure(id: string, error: unknown): void {
    const code = topicErrorCode(error);
    if (code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND') {
      const library = workspaceServices.libraryFor(id);
      if (library) void library.offline.revoke(library.rawId(id), error).catch(cause => notify(errorMessage(cause)));
      else topicSessions.removeTopics(new Set([id]));
    } else if (code !== 'TOPIC_NETWORK') notify(errorMessage(error));
  }

  $effect(() => {
    const session = topicSessions.liveSession;
    const connection = activeConnection;
    const controller = topicSessions.editor;
    if (!session || !controller || !connection) return;
    const account = accountFor(connection);
    const id = session.topic.id;
    const role = workspaceServices.roleOf(id);
    const topic = workspaceServices.libraryFor(id)?.rawId(id) ?? id;
    if (!role || !account || offline || topicSessions.conflict) return;
    const current = () => !disposed && topicSessions.active === session && screen === 'project' &&
      topicSessions.getSession(id) === session && workspaceServices.roleOf(id) === role && accounts.get(connection.id) === account;
    const binding = bindDiscussion({
      account, topic, role, editor: controller, session, current,
      writable: () => workspaceServices.editable(id) && !session.topic.archived && !offline && !backupBusy &&
        !backupController?.writebackBlocked && !canvasSession && !updateInstalling,
      report: error => discussionFailure(id, error),
      changed: activityChanged,
      onCommentPosted: mentionsAgent => {
        completeStep('comment');
        if (mentionsAgent) completeStep('mention');
      },
      onDelegated: missing => {
        completeStep('delegate');
        if (missing.length) notify($t('已委托，以下图片未能加载：{names}', { names: missing.join('、') }));
      },
      confirmEnd: action => { forceEnd = action; openDialog('force-end'); },
    });
    rows = binding;
    untrack(() => void binding.refresh());
    return () => {
      binding.destroy();
      if (rows === binding) rows = null;
      if (dialog === 'assignment-settings' || dialog === 'force-end') dialog = null;
      forceEnd = null;
    };
  });

  function assignmentLabel(account: AssignmentSession, topic: string, task: string): string {
    const id = account.serviceId === LOCAL_CONNECTION_ID ? topic : account.serviceId + topic;
    const name = topicSessions.topicSummaries.find(item => item.id === id)?.name ?? '';
    const state = topicSessions.sessionStateFor(id);
    const anchor = state && getTaskAnchors(state).find(item => item.id === task);
    if (!anchor || !state) return name;
    const line = state.doc.lineAt(anchor.marker);
    const title = state.sliceDoc(anchor.marker + 3, line.to).trim();
    return title ? name + '  ' + title : name;
  }

  async function navigateTask(account: AssignmentSession, target: Destination): Promise<boolean> {
    const panel = dialog;
    const library = workspaceServices.libraryByPrefix(account.serviceId);
    if (account.serviceId !== (workspaceServices.currentLibrary?.prefix ?? LOCAL_CONNECTION_ID)) {
      throw new Error($t('请先切换到该主题所属的服务。'));
    }
    const id = library?.virtualId(target.topic) ?? target.topic;
    let generation = topicSessions.getOpenGeneration();
    const current = () => !disposed && generation === topicSessions.getOpenGeneration() && dialog === panel &&
      panelAccount === account;
    let topic = topicSessions.topicSummaries.find(item => item.id === id);
    if (!topic) {
      const doc = await (library ?? topics).read(id);
      if (!current()) return false;
      topic = toSummary(doc);
      topicSessions.upsertTopicSummary(topic);
    }
    if (!current()) return false;
    const opening = topicSessions.openTopic(topic, undefined, undefined, { allowArchived: true });
    generation = topicSessions.getOpenGeneration();
    await opening;
    await tick();
    if (!current() || topicSessions.active?.topic.id !== id || !topicSessions.editor || !rows || rows.session !== topicSessions.active) return false;
    const binding = rows;
    if (!binding.ready) await binding.refresh();
    if (!current() || rows !== binding || !binding.ready || !topicSessions.editor) return false;
    const anchor = topicSessions.editor.taskAnchors.find(item => item.id === target.task);
    const item = topicSessions.editor.model.tasks.find(candidate => candidate.from === anchor?.from);
    if (!anchor || !item) {
      if (!panel) notify($t('无法定位原待办。'));
      return false;
    }
    topicSessions.setMode(taskIsArchived(topicSessions.editor.model, item) ? 'archive' : 'todo');
    const position = topicSessions.editor.taskAnchors.find(item => item.id === target.task);
    if (!position) return false;
    dialog = null;
    topicIndex.closeSearch();
    topicSessions.editor.focusAt(position.from);
    if (target.commentId) {
      binding.discussion.focusComment(target.task, target.commentId);
      topicSessions.editor.setTaskComments(target.task, true);
    }
    return true;
  }

  $effect(() => {
    const session = topicSessions.liveSession;
    const controller = topicSessions.editor;
    if (!session || !controller) return;
    return untrack(() => topicSessions.watchTopic(session, controller));
  });

  function openServiceSettings(): void {
    openDialog('settings');
    settingsTarget = 'services';
  }

  $effect(() => {
    topicSessions.consumePendingResume();
  });

  const outlineVisible = $derived(sidebarView === 'outline' && screen === 'project' && !!topicSessions.active && !showServiceUnreachable);
  const outlineItems = $derived.by(() => {
    void topicSessions.version;
    if (!topicSessions.active || !topicSessions.editor) return [];
    const model = topicSessions.editor.model;
    return outlineEntries(model, topicSessions.previewMode, getHiddenRanges(model, topicSessions.mode));
  });

  $effect(() => {
    if (screen !== 'project' || !topicSessions.active || reducedMotion || selectedTheme.monochrome) return;
    void topicSessions.mode;
    const enter = editorHost.animate?.([{ opacity: 0.58 }, { opacity: 1 }], { duration: 140, easing: 'ease-out' });
    return () => enter?.cancel();
  });

  $effect(() => {
    if (!configReady) return;
    setLocalePreference(config.preferences.locale ?? 'zh-CN');
    if (ready) scheduleConfig();
  });

  $effect(() => {
    if (!configReady || backupController?.writebackBlocked) return;
    const p = config.preferences;
    applyTheme(document.documentElement, selectedTheme, p.theme, systemDark);
    try { localStorage.setItem(bootThemeKey, JSON.stringify({ definition: selectedTheme, mode: p.theme })); } catch { }
    document.documentElement.style.setProperty('--document-font', p.fontFamily);
    document.documentElement.style.setProperty('--document-size', `${p.fontSize}px`);
    document.documentElement.style.setProperty('--document-width', `${p.contentWidth}px`);
    document.documentElement.style.setProperty('--paragraph-indent', `${p.paragraphIndent}em`);
    if (ready) scheduleConfig();
  });
  $effect(() => {
    void topicSessions.sortByUpdate;
    if (ready) scheduleConfig();
  });
  $effect(() => { void topicIndex.query; void topicIndex.includeArchived; void topicIndex.tasksOnly; if (ready && (topicIndex.searchOpen || screen === 'all')) topicIndex.schedule(); });
  $effect(() => {
    if (!configReady) return;
    document.documentElement.dataset.canvasPreview = config.preferences.canvasPreview ?? 'compact';
    void tick().then(() => topicSessions.editor?.view.requestMeasure());
    if (ready) scheduleConfig();
  });
  $effect(() => {
    if (!configReady) return;
    const enabled = config.preferences.headingAdd ?? false;
    topicSessions.editor?.setHeadingAddEnabled(enabled);
    if (ready) scheduleConfig();
  });

  $effect(() => {
    if (!topicSessions.active) return;
    const view = topicSessions.editor?.view;
    if (!view) return;
    let frame = 0;
    const schedule = (): void => {
      if (frame) return;
      frame = requestAnimationFrame(() => { frame = 0; if (outlineVisible) activeHeadingFrom = computeActiveHeading(); });
    };
    view.scrollDOM.addEventListener('scroll', schedule, { passive: true });
    return () => { view.scrollDOM.removeEventListener('scroll', schedule); if (frame) cancelAnimationFrame(frame); };
  });
  $effect(() => {
    void topicSessions.version;
    void topicSessions.mode;
    if (!outlineVisible) return;
    const frame = requestAnimationFrame(() => { activeHeadingFrom = computeActiveHeading(); });
    return () => cancelAnimationFrame(frame);
  });
  $effect(() => {
    if (!outlineVisible || activeHeadingFrom === null) return;
    void activeHeadingFrom;
    void tick().then(() => document.querySelector('.outline-item.outline-active')?.scrollIntoView({ block: 'nearest' }));
  });
  let initialMaterialReady: Promise<void> | undefined;
  // 显式明暗同步原生窗口；system 解除原生覆盖，避免 WebView 的媒体查询被上一次显式模式锁住。
  $effect(() => {
    if (!configReady) return;
    const update = windowMaterial.update(selectedWindowMaterial, config.preferences.theme, config.preferences.keepTransparentOnBlur ?? false)
      .catch(error => notify($t("窗口材质应用失败：{error}", { error: errorMessage(error) })));
    initialMaterialReady ??= update;
    if (ready) scheduleConfig();
  });

  /**
   * 开始内部主题拖动；只记录稳定 ID，排序在成功放下时提交。
   * Windows 上依赖窗口配置 dragDropEnabled=false，避免原生文件拖放拦截 HTML 拖放事件。
   */
  function startTopicDrag(event: DragEvent, id: string): void {
    if (topicSessions.sortByUpdate || !event.dataTransfer) return;
    event.dataTransfer.effectAllowed = 'move';
    event.dataTransfer.setData('application/x-taskrail-topic', id);
    draggedTopicId = id;
    topicDropTarget = null;
  }

  function previewTopicDrop(event: DragEvent, id: string): void {
    if (!draggedTopicId || draggedTopicId === id) { topicDropTarget = null; return; }
    if (pinnedTopicIds.has(draggedTopicId) !== pinnedTopicIds.has(id)) { topicDropTarget = null; return; }
    event.preventDefault();
    if (event.dataTransfer) event.dataTransfer.dropEffect = 'move';
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    topicDropTarget = { id, after: event.clientY >= bounds.top + bounds.height / 2 };
  }

  function dropTopic(event: DragEvent, id: string): void {
    previewTopicDrop(event, id);
    const sourceId = draggedTopicId;
    const target = topicDropTarget;
    draggedTopicId = null; topicDropTarget = null;
    if (!sourceId || !target) return;
    const next = reorderTopics(topicSessions.availableTopics, config.pinnedTopicIds, config.topicOrder, sourceId, target.id, target.after);
    if (!next) return;
    config.pinnedTopicIds = next.pinnedTopicIds;
    config.topicOrder = next.topicOrder;
    scheduleConfig();
  }

  function warnMissingImages(topic: string, missing: string[]): void {
    if (topicSessions.active?.topic.id === topic) {
      notify($t('待接取任务中的以下图片未能加载：{names}', { names: missing.join('、') }));
    }
  }

  function notify(message: string, undoable = false): void {
    toast = { message, undoable };
  }

  async function prepareUpdateInstall(): Promise<boolean> {
    if (backupBusy || backupController?.writebackBlocked) return false;
    updateInstalling = true;
    toast = null;
    await tick();
    if (canvasPanel && !await canvasPanel.flush()) { updateInstalling = false; return false; }
    topicSessions.captureUI(); clearTimeout(configTimer);
    await captureWindowPlacement();
    const saved = await topicSessions.flushAll();
    const configured = await persistConfig();
    return saved.every(Boolean) && configured;
  }

  async function checkUpdates(): Promise<void> {
    if (!updater) return;
    await updater.check();
    if (updateStatus.kind === 'current') notify($t('当前已是最新版本。'));
  }

  function updatePreferences(autoCheck: boolean, autoDownload: boolean): void {
    config.preferences.autoCheckUpdates = autoCheck;
    config.preferences.autoDownloadUpdates = autoDownload;
    updater?.setAutoDownload(autoDownload); scheduleConfig();
  }

  async function importTheme(event: Event): Promise<void> {
    const input = event.currentTarget as HTMLInputElement;
    const file = input.files?.[0];
    if (!file || themeImportBusy) return;
    themeImportBusy = true;
    try {
      if (file.size > 65536) throw new Error($t("THEME_INVALID: 主题文件不能超过 64 KiB。"));
      const theme = parseTheme(await file.text());
      if (themes.some(existing => existing.id === theme.id)) throw new Error($t("THEME_DUPLICATE: 此主题 ID 已存在，请修改文件中的 id 或先移除已有主题。"));
      config.customThemes = [...(config.customThemes ?? []), theme];
      config.preferences.themeId = theme.id;
      await persistConfig();
    } catch (error) { notify(errorMessage(error)); }
    finally { input.value = ''; themeImportBusy = false; }
  }

  function removeTheme(): void {
    config.customThemes = (config.customThemes ?? []).filter(theme => theme.id !== selectedTheme.id);
    config.preferences.themeId = 'paper';
  }

  async function exportThemeTemplate(): Promise<void> {
    if (themeExportBusy) return;
    themeExportBusy = true;
    const template = { ...selectedTheme, id: `custom-${selectedTheme.id}`.slice(0, 64), name: $t("{name}（自制）", { name: selectedTheme.name }).slice(0, 80) };
    try {
      const result = await exportThemeTemplateFile({
        text: JSON.stringify(template, null, 2),
        name: `${template.id}.json`,
        files,
        android: mobile && native,
        desktop,
        title: () => $t("保存主题模板"),
        filterName: () => $t("JSON 主题"),
      });
      if (result === 'saved' && desktop && !(mobile && native)) notify($t("主题模板已保存"));
    } catch (error) { notify($t("主题模板保存失败：{error}", { error: errorMessage(error) })); }
    finally { themeExportBusy = false; }
  }

  const backupController = native ? createTopicBackupController({
    port: new TauriTopicBackupPort(),
    setBusy: busy => { backupBusy = busy; },
    beforeFlush: async () => {
      toast = null;
      await tick();
    },
    flushCanvas: async () => !canvasPanel || await canvasPanel.flush(),
    flushSessions: async () => {
      await topicSessions.waitTopicLocks();
      topicSessions.captureUI();
      const saved = await topicSessions.flushAll();
      return saved.every(Boolean);
    },
    flushConfig: () => { clearTimeout(configTimer); return persistConfig(); },
    freezeAndReload: () => {
      clearTimeout(configTimer);
      topicSessions.bumpOpenGeneration();
      topicIndex.cancel();
      updater?.dispose();
      topicSessions.freezeForReload();
      try { localStorage.removeItem(bootThemeKey); } catch { }
      window.location.reload();
    },
  }) : undefined;

  function scheduleConfig(): void {
    if (backupController?.writebackBlocked) return;
    clearTimeout(configTimer);
    configTimer = setTimeout(() => { void persistConfig(); }, 250);
  }
  async function persistConfig(): Promise<boolean> {
    if (!files || !configReady || backupController?.writebackBlocked) return false;
    topicSessions.captureUI();
    const snapshot = JSON.parse(JSON.stringify(config)) as AppConfig;
    configQueue = configQueue.catch(() => {}).then(() => files.saveConfig(snapshot));
    try { await configQueue; configError = ''; return true; }
    catch (error) { configError = $t("配置保存失败：{error}", { error: errorMessage(error) }); notify(configError); return false; }
  }

  async function captureWindowPlacement(): Promise<void> {
    if (!desktop) return;
    try {
      const { getCurrentWindow } = await import('@tauri-apps/api/window');
      const appWindow = getCurrentWindow();
      if (cardMode) { await cardWindow?.exit({ animate: false }); cardMode = false; }
      if (await appWindow.isMaximized()) {
        config.window = { ...(config.window ?? {}), maximized: true };
        return;
      }
      const [position, size] = await Promise.all([appWindow.outerPosition(), appWindow.innerSize()]);
      config.window = { x: position.x, y: position.y, width: size.width, height: size.height, maximized: false };
    } catch { }
  }

  function openCanvas(session: CanvasSession): void {
    if (canvasSession) return;
    menuOpen = false; topicIndex.closeSearch(); topicMenu = null; crumbMenu = null;
    canvasSession = session;
  }
  function closeCanvas(): void {
    const previous = canvasSession;
    canvasSession = null;
    void tick().then(() => {
      previous?.close();
      topicSessions.checkActiveExternalOnCanvasClose();
    });
  }
  $effect(() => { canvasPanel?.setLocked(updateInstalling || canvasClosing || backupBusy); });

  function showList(next: 'all' | 'assignments'): void {
    topicSessions.bumpOpenGeneration();
    if (compact) sidebar = false;
    topicSessions.captureUI();
    topicSessions.discardUntouchedDraft();
    screen = next;
    topicIndex.query = ''; topicIndex.closeSearch(); toast = null; topicIndex.clearPrompt();
    if (next === 'all') void topicIndex.update();
  }

  function toggleTopicAggregation(topic: TopicSummary): void {
    const next = new Set(config.excludedProjectIds ?? []);
    const excluded = next.has(topic.id);
    if (excluded) next.delete(topic.id);
    else next.add(topic.id);
    config.excludedProjectIds = next.size ? [...next] : undefined;
    topicMenu = null;
    menuOpen = false;
    scheduleConfig();
    if (screen === 'all') {
      if (!excluded) topicIndex.excludeTopic(topic.id);
      void topicIndex.update();
    }
  }

  function toggleTopicPin(topic: TopicSummary): void {
    config.pinnedTopicIds = togglePinnedTopic(config.pinnedTopicIds, topic.id);
    topicMenu = null;
    menuOpen = false;
    scheduleConfig();
  }

  const destinations = $derived(workspaceServices.destinationsFor(serviceTarget));
  const shareConnection = $derived(serviceTarget ? workspaceServices.connectionFor(serviceTarget.id) : null);
  const shareId = $derived(serviceTarget && shareConnection
    ? workspaceServices.libraryFor(serviceTarget.id)?.rawId(serviceTarget.id) ?? serviceTarget.id : '');

  function updateGuide(change: Partial<GuideProgress>) {
    if (disposed || !guide) return;
    config.onboarding = { ...guide, ...change };
    scheduleConfig();
  }

  function completeStep(id: GuideStep) {
    if (!guide || guide.completed.includes(id)) return;
    updateGuide({ completed: [...guide.completed, id] });
  }

  function restoreGuide() {
    dialog = null;
    setSidebarView('nav');
    expandSidebar();
    updateGuide({ dismissed: false, collapsed: false });
    checkGuideSetup();
  }

  function checkGuideSetup() {
    detectGuideSetup({ guide, desktop, showCliTools, hasTopics: topicSessions.availableTopics.length > 0, onComplete: completeStep });
  }

  $effect(() => {
    if (rows?.discussion.hasConnectedAgent) untrack(() => completeStep('agent'));
  });

  function openAgentSettings() {
    if (!activeConnection && !workspaceServices.selectedConnection) {
      notify($t('请先连接服务。'));
      return;
    }
    openDialog('settings');
    settingsTarget = 'agents';
  }

  async function openGuideStep(id: GuideStep) {
    if (compact) sidebar = false;
    topicIndex.closeSearch();
    if (id === 'cli' || id === 'skill') {
      openDialog('settings');
      settingsTarget = id;
      return;
    }
    if (id === 'agent') return openAgentSettings();
    if (screen !== 'project') {
      const topic = topicSessions.activeTopic ?? topicSessions.availableTopics[0];
      if (topic) await topicSessions.openTopic(topic);
      else await topicSessions.openBlankDraft();
    }
    const session = topicSessions.active;
    const controller = topicSessions.editor;
    if (!session || !controller || dialog || topicSessions.switching) return;
    if (topicSessions.mode !== 'todo') topicSessions.setMode('todo');
    if (!controller.taskAnchors.length) {
      if (id !== 'comment' && !guide?.completed.includes('agent')) {
        openAgentSettings();
        notify($t('请先接入可用的 Agent。'));
        return;
      }
      controller.view.focus();
      notify($t('请先在正文中添加一条待办。'));
      return;
    }
    if (session.saver.hasLocalChanges && !await session.saver.flush()) return;
    await tick();
    if (session !== topicSessions.active || screen !== 'project' || dialog) return;
    const binding = rows;
    if (!binding || binding.session !== session || binding.discussion.role === 'viewer') {
      notify($t('请在可参与讨论的在线主题中操作。'));
      return;
    }
    await binding.refresh();
    if (binding !== rows || !binding.ready || dialog || screen !== 'project') return;
    if (id !== 'comment' && !binding.discussion.hasConnectedAgent && binding.discussion.role !== 'commenter') {
      openAgentSettings();
      notify($t('请先接入可用的 Agent。'));
      return;
    }
    const current = taskAt(controller.state, controller.state.selection.main.head);
    const model = controller.model;
    const tasks = new Map(model.tasks.map(task => [task.from, task]));
    const eligible = (anchor: TaskAnchor) => {
      const item = tasks.get(anchor.from);
      return item && !taskIsArchived(model, item) && (id !== 'delegate' || canDelegate(controller.state, anchor));
    };
    const task = current && eligible(current) ? current : controller.taskAnchors.find(eligible);
    if (!task) {
      notify($t(id === 'delegate' ? '当前主题没有可委托的待办。' : '请先在正文中添加一条待办。'));
      return;
    }
    controller.focusAt(task.from);
    if (id === 'delegate') controller.openDelegation(task);
    else {
      binding.discussion.composerFocus = { task: task.id, mention: id === 'mention' };
      controller.setTaskComments(task.id, true);
    }
  }

  function openDialog(next: typeof dialog, target?: TopicSummary | null): void {
    if (workspaceServices.signedOut && next === 'import') next = 'profile';
    settingsTarget = 'appearance';
    if (mobile && next === 'help') return;
    menuOpen = false; topicMenu = null; dialog = next;
    if (next === 'share' || next === 'migrate') {
      serviceTarget = target ?? null;
      destination = '';
    }
    if (next === 'archived-topics' && native) {
      for (const topic of topicSessions.archivedTopics) void workspaceServices.checkRole(topic.id).catch(error => notify(errorMessage(error)));
    }
    workspaceServices.setInitialInvite();
    if (next === 'remove') removeTarget = target ?? topicSessions.active?.topic ?? null;
    if (next === 'rename') {
      renameTarget = target ?? topicSessions.active?.topic ?? null;
      topicNameInput = renameTarget?.name ?? '';
    }
  }

  function openIconPicker(topic: TopicSummary): void {
    iconTarget = topic;
    openDialog('icon');
  }

  async function removeTopic(): Promise<void> {
    if (removeTarget) await topicSessions.retireTopic(removeTarget, false);
  }

  function showTopicMenu(event: MouseEvent, topic: TopicSummary): void {
    event.preventDefault();
    if (topicSessions.topicActionBusy) return;
    if (native) void workspaceServices.checkRole(topic.id).catch(error => notify(errorMessage(error)));
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    topicMenu = { topic, x: Math.max(8, Math.min(event.clientX || bounds.left, window.innerWidth - 230)), y: Math.max(8, Math.min(event.clientY || bounds.bottom, window.innerHeight - 330)) };
    menuOpen = false;
    void tick().then(() => document.querySelector<HTMLElement>('[data-project-menu] button')?.focus());
  }

  function showCrumbMenu(event: MouseEvent): void {
    const bounds = (event.currentTarget as HTMLElement).getBoundingClientRect();
    crumbMenu = { x: Math.min(bounds.left, window.innerWidth - 230), y: bounds.bottom + 6 };
    void tick().then(() => document.querySelector<HTMLElement>('[data-crumb-menu] button')?.focus());
  }

  function closeTopicMenu(): void {
    const id = topicMenu?.topic.id;
    topicMenu = null;
    if (id) document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${id}"]`)?.focus();
  }

  function notifyUnsaved(): void {
    if (topicSessions.saveStatus?.kind === 'error') {
      notify($t('保存失败：{error}', { error: topicSessions.saveStatus.message }));
      return;
    }
    notify(configError || $t('仍有正文或配置未保存，请处理保存失败后关闭。'));
  }

  async function exportCanvasBundle(): Promise<void> {
    if (!topicSessions.active || bundleBusy) return;
    bundleBusy = true; menuOpen = false;
    try {
      topicSessions.captureUI();
      const current = topicSessions.active;
      const bytes = await exportTopicZip({
        text: current.state.doc.toString(),
        topicId: current.topic.id,
        topicsDir,
        canvasAssets: topicSessions.assetsFor(current.topic.id),
      });
      await downloadCanvasFile(new Blob([bytes as BlobPart], { type: 'application/zip' }), `${current.topic.name}.zip`, { native, android });
    } catch (error) { notify(errorMessage(error)); }
    finally { bundleBusy = false; }
  }

  async function exportMarkdown(text = topicSessions.active?.state.doc.toString() ?? '', name = `${topicSessions.active?.topic.name ?? $t("未命名主题")}.md`): Promise<void> {
    menuOpen = false;
    try {
      if (await exportMarkdownFile({ text, name, files, android: mobile && native, desktop }) === 'saved') notify($t("副本已保存"));
    } catch (error) {
      if (!native) throw error;
      notify(errorMessage(error));
    }
  }

  async function probeMissingLegacySources(): Promise<void> {
    const missing = new Set<string>();
    await Promise.all(unimportedLegacySources.map(async source => {
      try {
        if (await files.isMissing(source.path)) missing.add(source.key);
      } catch {}
    }));
    if (!disposed) missingLegacyKeys = missing;
  }

  function removeLegacySource(source: LegacyImportSource): void {
    if (source.kind === 'inspiration') {
      delete config.inspiration;
    } else {
      const id = source.legacyId;
      config.projects = config.projects.filter(project => project.id !== id);
      if (config.activeProjectId === id) config.activeProjectId = null;
      if (!topicSessions.topicSummaries.some(topic => topic.id === id)) {
        delete config.projectViews[id];
        config.excludedProjectIds = config.excludedProjectIds?.filter(item => item !== id);
      }
    }
    void persistConfig();
  }

  async function finishBatchImport(importedTopics: TopicDocument[], importedIntoCurrentLibrary: boolean, failedMessages: string[]): Promise<void> {
    await persistConfig();
    topicIndex.schedule();

    const firstOpenable = importedTopics.find(doc => !doc.archived);
    if (importedTopics.length && workspaceServices.currentLibrary && !importedIntoCurrentLibrary) {
      notify($t('已导入本机内嵌服务。'));
    } else if (firstOpenable) {
      await topicSessions.openTopic(toSummary(firstOpenable));
    }

    if (failedMessages.length) {
      notify($t('导入完成（成功 {ok}，失败 {failed}）：{errors}', {
        ok: importedTopics.length,
        failed: failedMessages.length,
        errors: failedMessages.join('；'),
      }));
    }
  }

  function closeProjectSearch(): void {
    projectSearchOpen = false;
    projectFilter = '';
  }

  function openProjectSearch(): void {
    setSidebarView('nav');
    expandSidebar();
    projectSearchOpen = true;
    topicIndex.closeSearch();
    void tick().then(() => document.getElementById('project-filter')?.focus());
  }

  function setSidebarView(next: 'nav' | 'outline'): void {
    if (sidebarView === next) return;
    sidebarView = next;
    if (config.preferences.sidebarView !== next) { config.preferences.sidebarView = next; scheduleConfig(); }
  }

  $effect(() => {
    if (!mobile) return;
    return registerDrawerGestures({
      isOpen: () => sidebar,
      blocked: () => !booted || !!dialog || !!canvasSession || menuOpen || topicIndex.searchOpen || !!crumbMenu || updateInstalling || topicSessions.topicActionBusy || backupBusy,
      setOpen: open => open ? expandSidebar() : closeSidebar(),
    });
  });

  function closeSidebar(): void {
    sidebar = false;
    if (config.preferences.sidebarOpen !== false) { config.preferences.sidebarOpen = false; scheduleConfig(); }
  }

  function expandSidebar(): void {
    sidebar = true;
    if (!config.preferences.sidebarOpen) { config.preferences.sidebarOpen = true; scheduleConfig(); }
  }

  function toggleOutlineView(): void {
    if (outlineVisible) {
      setSidebarView('nav');
      sidebar = compact ? false : config.preferences.sidebarOpen ?? true;
    } else {
      setSidebarView('outline');
      if (!sidebar) sidebar = true;
    }
  }

  function jumpToHeading(from: number): void {
    if (!topicSessions.editor) return;
    topicSessions.editor.focusAt(from);
    requestAnimationFrame(() => { if (outlineVisible) activeHeadingFrom = computeActiveHeading(); });
  }

  function computeActiveHeading(): number | null {
    if (!topicSessions.editor || !topicSessions.active || screen !== 'project') return null;
    const view = topicSessions.editor.view;
    const scroller = view.scrollDOM;
    const positions = topicSessions.editor.model.headings.map(heading => ({ from: heading.from, top: view.lineBlockAt(heading.from).top }));
    const listed = new Set(outlineItems.filter(entry => entry.visible).map(entry => entry.from));
    return activeOutlineFrom(positions, scroller.scrollTop, listed, scroller.scrollHeight - scroller.clientHeight);
  }

  let suppressFocusPress: number | null = null;

  function suppressDismissFocus(event: MouseEvent): void {
    if (suppressFocusPress === null || performance.now() - suppressFocusPress > 500) return;
    suppressFocusPress = null;
    event.preventDefault();
    event.stopPropagation();
  }

  function dismissDialog(event: PointerEvent): void {
    if (!dialog || updateInstalling || topicSessions.topicActionBusy || importBusy || backupBusy) return;
    dialog = null;
    if (mobile) { event.preventDefault(); event.stopPropagation(); suppressFocusPress = performance.now(); }
  }

  function dismissPopovers(event: MouseEvent): void {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    let dismissed = false;
    if (projectSearchOpen && !target.closest('[data-project-search]')) { closeProjectSearch(); dismissed = true; }
    if (topicIndex.searchOpen && !target.closest('[data-global-search]')) { topicIndex.closeSearch(); dismissed = true; }
    if (menuOpen && !target.closest('[data-more-menu]')) { menuOpen = false; dismissed = true; }
    if (topicMenu && !target.closest('[data-project-menu]')) { topicMenu = null; dismissed = true; }
    if (crumbMenu && !target.closest('[data-crumb-menu]')) { crumbMenu = null; dismissed = true; }
    if (dismissed && mobile) { event.preventDefault(); event.stopPropagation(); suppressFocusPress = performance.now(); }
  }

  function keydown(event: KeyboardEvent): void {
    if (canvasSession) return;
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    if (updateInstalling || topicSessions.topicActionBusy || importBusy || backupBusy) { event.preventDefault(); return; }
    if (event.isComposing || event.target instanceof Element && event.target.closest('.fm-task-comments')) return;
    if (event.key === 'Escape') { closeTopicMenu(); dialog = null; topicIndex.closeSearch(); closeProjectSearch(); menuOpen = false; crumbMenu = null; topicIndex.clearPrompt(); return; }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 'n' && !event.shiftKey && !event.altKey) {
      if (dialog || screen !== 'project' || !topicSessions.active || !topicSessions.editor || topicSessions.editor.view.composing) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select')) return;
      event.preventDefault();
      if (event.repeat || !topicSessions.writable) return;
      topicSessions.editor.insertTask(); menuOpen = false;
    }
    if (event.key.toLowerCase() === 's') { event.preventDefault(); void topicSessions.save(); }
    if (event.key.toLowerCase() === 'p') { event.preventDefault(); openProjectSearch(); }
    if (event.key.toLowerCase() === 'f' && event.shiftKey) { event.preventDefault(); closeProjectSearch(); topicIndex.searchOpen = true; topicIndex.schedule(); void tick().then(() => document.getElementById('global-search')?.focus()); }
  }

  onMount(() => {
    document.documentElement.classList.toggle('mobile-platform', mobile);
    const resizeNavigation = () => {
      if (native || mobile) return;
      compact = narrowWindow.matches;
      sidebar = compact ? false : config.preferences.sidebarOpen ?? true;
    };
    narrowWindow.addEventListener('change', resizeNavigation);
    const motionPreference = window.matchMedia('(prefers-reduced-motion: reduce)');
    const updateMotionPreference = () => { reducedMotion = motionPreference.matches; };
    updateMotionPreference(); motionPreference.addEventListener('change', updateMotionPreference);
    const colorPreference = window.matchMedia('(prefers-color-scheme: dark)');
    const updateSystemTheme = () => { systemDark = colorPreference.matches; };
    updateSystemTheme(); colorPreference.addEventListener('change', updateSystemTheme);
    let unlistenClose = () => {};
    let unlistenBack = () => {};
    let unlistenRestore = () => {};
    let unlistenAgentRegistration = () => {};
    const revealDesktopWindow = async () => {
      if (disposed || !onready) return;
      await tick();
      if (initialMaterialReady) await initialMaterialReady;
      await tick();
      windowMaterial.showBackdropVeil('hold');
      await Promise.race([
        new Promise<void>(resolve => requestAnimationFrame(() => requestAnimationFrame(() => resolve()))),
        new Promise<void>(resolve => setTimeout(resolve, 48)),
      ]);
      if (!disposed) {
        onready();
        windowMaterial.showBackdropVeil('fade');
      }
    };
    const initialize = async () => {
      try {
        files = native ? mobile ? new (await import('./lib/files/android')).AndroidFilePort() : new (await import('./lib/files/tauri')).TauriFilePort() : new BrowserFilePort();
        topics = createTopicPort(native);
        topicsDir = await resolveTopicsDirectory(native);
        const loaded = validateAppConfig(await files.loadConfig());
        if (disposed) return;
        if (loaded) {
          config = { ...loaded, preferences: { ...defaultPreferences, ...loaded.preferences }, projectViews: loaded.projectViews ?? {} };
        } else {
          config.preferences.locale = 'system';
          setLocalePreference('system');
        }
        void probeMissingLegacySources();
        sidebar = compact ? false : config.preferences.sidebarOpen ?? true;
        sidebarView = config.preferences.sidebarView ?? 'nav';
        if (native) await workspaceServices.restoreConnections();
        const listed = workspaceServices.signedOut || workspaceServices.currentLibrary ? [] : await topics.list();
        if (disposed) return;
        topicSessions.setTopicSummaries(listed);
        configReady = true; ready = true;
        if (native && !config.onboarding) {
          config.onboarding = { collapsed: !!loaded || listed.length > 0, completed: [], dismissed: false };
          scheduleConfig();
        }
        checkGuideSetup();
        const scope = workspaceServices.currentLibrary?.prefix ?? LOCAL_CONNECTION_ID;
        const resumeId = config.lastTopicByScope?.[scope] ?? config.activeTopicId ?? undefined;
        const initialTopic = topicSessions.availableTopics.find(item => item.id === resumeId) ?? topicSessions.availableTopics[0];
        try {
          if (initialTopic) await topicSessions.openTopic(initialTopic);
          else if (!(workspaceServices.signedOut && workspaceServices.isRemoteService)) await topicSessions.openBlankDraft();
        } finally {
          if (!disposed) booted = true;
        }
        await revealDesktopWindow();
        if (native && !disposed) {
          if (workspaceServices.currentLibrary && workspaceServices.selectedConnection) topicSessions.resumeRemoteTopic(workspaceServices.selectedConnection, resumeId);
          else if (workspaceServices.signedOut && workspaceServices.isRemoteService) void workspaceServices.probeSignedOutService(workspaceServices.currentService, true);
          void fetchProfile().then(profile => {
            if (!disposed && profile.kind === 'user') workspaceServices.setLocalProfile(profile);
          }).catch(error => notify(errorMessage(error)));
        }
        if (android) {
          const { onBackButtonPress, exit } = await import('@tauri-apps/api/app');
          const back = await onBackButtonPress(() => {
            if (document.querySelector('dialog[open][data-block-back]')) return;
            if (backupBusy || backupController?.writebackBlocked) return;
            if (canvasSession) { void canvasPanel?.close(); return; }
            if (settingsDialog) {
              const overlay = Array.from(document.querySelectorAll<HTMLDialogElement>('.preferences-modal dialog[open]')).at(-1);
              if (overlay) {
                if (overlay.dispatchEvent(new Event('cancel', { cancelable: true }))) overlay.close();
                return;
              }
              const back = document.querySelector<HTMLButtonElement>('.preferences-modal [data-settings-back]');
              if (back) { back.click(); return; }
            }
            if (dialog) { if (!topicSessions.topicActionBusy) dialog = null; return; }
            if (topicIndex.searchOpen) { topicIndex.closeSearch(); return; }
            if (sidebar) { sidebar = false; return; }
            void (async () => {
              topicSessions.captureUI();
              const saved = await topicSessions.flushAll();
              if (backupController?.writebackBlocked) return;
              await workspaceServices.waitVaultSettled();
              if (saved.every(Boolean) && await persistConfig() && !backupBusy && !backupController?.writebackBlocked) await exit(0);
              else notifyUnsaved();
            })();
          });
          unlistenBack = () => { void back.unregister(); };
        }
        if (desktop) {
          const [{ getCurrentWindow }, { listen }] = await Promise.all([
            import('@tauri-apps/api/window'),
            import('@tauri-apps/api/event'),
          ]);
          if (disposed) return;
          const restored = await listen('taskrail:window-restored', () => {
            if (!disposed) windowMaterial.showBackdropVeil('fade');
          });
          if (disposed) restored();
          else unlistenRestore = restored;
          void listen<{ serviceId: string; agentId: string; name: string }>('agent-registered', ({ payload }) => {
            if (disposed) return;
            const { serviceId, agentId, name } = payload;
            workspaceServices.noteRegisteredAgent(serviceId, agentId);
            completeStep('agent');
            notify($t('已自动注册 Agent「{name}」。', { name }));
          }).then(registered => {
            if (disposed) registered();
            else unlistenAgentRegistration = registered;
          }).catch(error => { if (!disposed) notify(errorMessage(error)); });
          unlistenClose = await getCurrentWindow().onCloseRequested(async event => {
            event.preventDefault();
            if (updateInstalling || canvasClosing || backupBusy || backupController?.writebackBlocked) return;
            canvasClosing = true;
            try {
              await tick();
              if (canvasPanel && !await canvasPanel.flush()) return;
              if (backupController?.writebackBlocked) return;
              topicSessions.captureUI();
              await captureWindowPlacement();
              const saved = await topicSessions.flushAll();
              const configured = await persistConfig();
              await workspaceServices.waitOperations();
              await workspaceServices.waitVaultSettled();
              if (updateInstalling || backupBusy || backupController?.writebackBlocked) return;
              if (saved.every(Boolean) && configured) await getCurrentWindow().destroy();
              else notifyUnsaved();
            } finally { canvasClosing = false; }
          });
        }
        if (native) {
          const port = android ? new (await import('./lib/updater/android')).AndroidUpdatePort() : new (await import('./lib/updater/tauri')).TauriUpdatePort();
          if (disposed) return;
          updater = new UpdateCoordinator({
            port, autoDownload: config.preferences.autoDownloadUpdates ?? true,
            beforeInstall: prepareUpdateInstall, afterInstallFailure: () => { updateInstalling = false; },
            afterInstallHandoff: () => { updateInstalling = false; },
            onStatus: status => {
              updateStatus = status;
              if (status.kind === 'ready') notify($t("Taskrail {version} 已下载，可在更新面板安装。", { version: status.version ?? packageInfo.version }));
            },
          });
          if ((loaded || listed.length) && (config.preferences.autoCheckUpdates ?? true)) void updater.check();
        }
      } catch (error) {
        fatal = errorMessage(error);
        if (!disposed) {
          ready = true;
          booted = true;
          void revealDesktopWindow();
        }
      }
    };
    void initialize();
    const beforeUnload = () => {
      if (backupBusy || backupController?.writebackBlocked) return;
      void (async () => {
        if (canvasPanel && !await canvasPanel.flush()) return;
        if (backupBusy || backupController?.writebackBlocked) return;
        topicSessions.captureUI(); void persistConfig(); void topicSessions.flushAll();
      })();
    };
    const focus = () => {
      if (backupBusy || backupController?.writebackBlocked) return;
      if (native && topicSessions.active?.saver.isPersisted) void workspaceServices.checkRole(topicSessions.active.topic.id).catch(error => notify(errorMessage(error)));
      topicSessions.checkExternalAll();
    };
    const visibility = () => { if (document.hidden) beforeUnload(); };
    const online = () => {
      if (!backupBusy && !backupController?.writebackBlocked) {
        if (showServiceUnreachable) void workspaceServices.retryRemoteService();
        else if (workspaceServices.currentLibrary) workspaceServices.replay(workspaceServices.currentLibrary);
      }
    };
    localClient.onMissingImages = warnMissingImages;
    window.addEventListener('online', online);
    document.addEventListener('visibilitychange', visibility);
    const viewport = () => { if (mobile) document.documentElement.style.setProperty('--mobile-height', `${window.visualViewport?.height ?? window.innerHeight}px`); };
    viewport(); window.visualViewport?.addEventListener('resize', viewport);
    window.addEventListener('beforeunload', beforeUnload); window.addEventListener('focus', focus);
    return () => {
      narrowWindow.removeEventListener('change', resizeNavigation);
      motionPreference.removeEventListener('change', updateMotionPreference);
      colorPreference.removeEventListener('change', updateSystemTheme);
      delete localClient.onMissingImages;
      window.removeEventListener('online', online);
      document.removeEventListener('visibilitychange', visibility); window.visualViewport?.removeEventListener('resize', viewport);
      topicSessions.stopLive();
      workspaceServices.pauseCurrent();
      rows?.destroy();
      topicSessions.bumpOpenGeneration();
      topicIndex.cancel();
      disposed = true; unlistenClose(); unlistenBack(); unlistenRestore(); unlistenAgentRegistration(); windowMaterial.dispose(); window.removeEventListener('beforeunload', beforeUnload); window.removeEventListener('focus', focus);
      clearTimeout(configTimer);
      updater?.dispose();
      topicSessions.dispose();
      if (topics && 'close' in topics && typeof topics.close === 'function') { void (topics as { close: () => Promise<void> }).close(); }
    };
  });
</script>

<svelte:window onkeydown={keydown} onpointerdowncapture={event => { suppressFocusPress = null; dismissPopovers(event); }} onmousedowncapture={suppressDismissFocus} onclick={dismissPopovers} />

<div class="app-shell" bind:this={appShell} class:booted class:sidebar-hidden={!sidebar || cardMode} class:card-mode={cardMode} class:card-transitioning={cardTransitioning} class:desktop-window={desktop} class:mobile-app={compact} inert={updateInstalling || canvasClosing || cardTransitioning || topicSessions.topicActionBusy || backupBusy || !!canvasSession}>

  {#if compact && sidebar}<button class="drawer-scrim" aria-label={$t("关闭主题导航")} onclick={() => sidebar = false}></button>{/if}
  {#if sidebar && !cardMode}
    <div class="sidebar-slot">
    <aside class="sidebar" aria-label={outlineVisible ? $t("大纲目录") : $t("主题导航")} inert={!sidebar || cardMode} transition:fly={{ x: -16, duration: reducedMotion || cardTransitioning ? 0 : 180, easing: cubicOut }}>
      <div class="brand" data-tauri-drag-region={desktop ? true : undefined}><img src={appIcon} width="32" height="32" alt="" draggable={false} /><span>Taskrail</span><button class="icon-button sidebar-close" onclick={closeSidebar} aria-label={$t("收起主题导航")}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 4-6 6 6 6"/></svg></button></div>
      {#if outlineVisible}
        {#key topicSessions.previewMode}
          <nav class="outline-list" aria-label={$t("大纲目录")}>
            {#each outlineItems as entry (entry.from)}
              <button class="outline-item" class:outline-active={entry.from === activeHeadingFrom} disabled={!entry.visible} style:--depth={entry.level - 1} title={entry.text} onclick={() => jumpToHeading(entry.from)}>{entry.text}</button>
            {:else}
              <p class="outline-empty">{$t("暂无标题")}</p>
            {/each}
          </nav>
        {/key}
      {:else}
      <button class:nav-active={screen === 'all'} class="nav-item all-nav" aria-current={screen === 'all' ? 'page' : undefined} onclick={() => showList('all')}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3" y="3" width="14" height="14" rx="2"/><path d="M6 7h8M6 10h8M6 13h5"/></svg> {$t("全部待办")}</button>
      <button class="nav-item assignment-nav" class:nav-active={screen === 'assignments'}
        aria-current={screen === 'assignments' ? 'page' : undefined} onclick={() => showList('assignments')}>
        <ProjectIcon icon="lucide:list-checks" />{$t('委托列表')}
      </button>
      <div class="sidebar-section"><span>{$locale === 'en' ? 'Topics' : '主题'}</span><div class="project-actions">
        <div class="project-search" data-project-search>
          <button class="icon-button" aria-label={$t("查找主题")} title={$t("查找主题 (Ctrl P)")} aria-expanded={projectSearchOpen} aria-controls="project-search-panel" onclick={() => projectSearchOpen ? closeProjectSearch() : openProjectSearch()}><svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m12 12 5 5" stroke="currentColor" stroke-width="1.7"/></svg></button>
        </div>
        <button class="icon-button" aria-label={$t("新建主题")} title={$t("新建主题")} onclick={() => void topicSessions.openBlankDraft()}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 3v14M3 10h14"/></svg></button>
      </div></div>
      {#if projectSearchOpen}<div id="project-search-panel" class="project-search-panel" data-project-search><input id="project-filter" class="project-filter" aria-label={$t("快速查找主题")} placeholder={$t("查找主题…")} bind:value={projectFilter} /></div>{/if}
      <nav class="project-list">
        {#each visibleTopics as topic (topic.id)}
          <button animate:flip={{ duration: topicSessions.sortByUpdate && !reducedMotion ? 200 : 0, easing: cubicOut }}
            class="nav-item" data-topic-id={topic.id} class:nav-active={screen === 'project' && topicSessions.active?.topic.id === topic.id}
            class:project-dragging={draggedTopicId === topic.id}
            class:project-drop-before={topicDropTarget?.id === topic.id && !topicDropTarget.after}
            class:project-drop-after={topicDropTarget?.id === topic.id && topicDropTarget.after}
            draggable={!topicSessions.sortByUpdate} ondragstart={event => startTopicDrag(event, topic.id)}
            ondragover={event => previewTopicDrop(event, topic.id)} ondrop={event => dropTopic(event, topic.id)}
            ondragleave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) topicDropTarget = null; }}
            ondragend={() => { draggedTopicId = null; topicDropTarget = null; }}
            oncontextmenu={event => showTopicMenu(event, topic)}
            onkeydown={event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); showTopicMenu(event as unknown as MouseEvent, topic); } }}
            onclick={() => void topicSessions.openTopic(topic)} title={workspaceServices.topicTitle(topic)}><ProjectIcon icon={topic.icon}/><span class="project-name">{topic.name}</span>{#if pinnedTopicIds.has(topic.id)}<svg class="topic-pin-mark" width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 3.5 16.5 7.5 13 11l.5 3.5-4.5-4.5-5 5 5-5-4.5-4.5L8 7z"/></svg>{/if}</button>
        {/each}
      </nav>
      {#if guide && !guide.dismissed && !guideFinished}
        <OnboardingChecklist {steps} progress={guide} onOpen={openGuideStep}
          onChange={change => { updateGuide(change); if (change.collapsed === false) checkGuideSetup(); }} />
      {/if}
      <div class="sidebar-bottom">
        {#if native && activeConnection && workspaceServices.vaultLoaded}
          <button class="profile-button" aria-label={$t('个人资料')} title={workspaceServices.serviceLabel(activeConnection)} onclick={() => openDialog('profile')}>
            <AccountAvatar name={activeConnection.profile.name} avatar={activeConnection.profile.avatar} size="sm" />
          </button>
        {/if}
        {#if panelAccount}
          <button class="notification-button" class:unread={hasUnread} aria-label={$t('通知')}
            title={$t(hasUnread ? '有未读通知' : '通知')} onclick={() => openDialog('inbox')}><ProjectIcon icon="lucide:bell" /></button>
        {/if}
        <button class="icon-button" aria-label={$t("设置")} onclick={() => openDialog('settings')}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m8 2-.5 2-1.5.9-2-.6-2 3.4 1.5 1.4v1.8L2 12.3l2 3.4 2-.6 1.5.9.5 2h4l.5-2 1.5-.9 2 .6 2-3.4-1.5-1.4V9.1L18 7.7l-2-3.4-2 .6-1.5-.9-.5-2Z"/><circle cx="10" cy="10" r="3"/></svg></button></div>
      {/if}
    </aside>
    </div>
  {/if}

  <main class="main-pane">
    {#if cardMode}
      <div class="card-drag-region" data-tauri-drag-region={desktop ? true : undefined} aria-hidden="true"></div>
    {/if}
    {#if !cardMode}
    <header class="topbar" data-tauri-drag-region={desktop ? true : undefined}>
      <div class="breadcrumb" data-tauri-drag-region={desktop ? true : undefined}>{#if !sidebar}<button class="icon-button" aria-label={$t("展开主题导航")} onclick={expandSidebar}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6h10M5 10h10M5 14h10"/></svg></button>{/if}<span class="crumb-label">{$t("工作空间")}</span><span class="crumb-divider" aria-hidden="true">›</span>{#if screen === 'project' && showServiceUnreachable}<strong>{workspaceServices.currentService.label}</strong>{:else if screen === 'project' && topicSessions.activeTopic}<button class="crumb-project" data-crumb-menu aria-label={$t("切换主题")} title={$t("切换主题")} aria-expanded={!!crumbMenu} onclick={showCrumbMenu}><span>{topicSessions.activeTopic.name}</span><svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg></button>{:else}<strong>{screen === 'all' ? $t('全部待办') : screen === 'assignments' ? $t('委托列表') : $t('欢迎')}</strong>{/if}{#if screen === 'project' && topicSessions.hasUnsavedChanges && !showServiceUnreachable}<span class="unsaved-mark" role="status" aria-label={$t("未保存")} title={$t("未保存")}>*</span>{/if}</div>
      <div class="top-actions"><button class="search-button" data-global-search aria-expanded={topicIndex.searchOpen} onclick={() => { topicIndex.searchOpen = !topicIndex.searchOpen; topicIndex.schedule(); void tick().then(() => document.getElementById('global-search')?.focus()); }}><svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m12 12 5 5" stroke="currentColor" stroke-width="1.7"/></svg>{$t("搜索")}<span class="key-hint">Ctrl ⇧ F</span></button><button class="icon-button" data-more-menu aria-label={$t("更多操作")} aria-expanded={menuOpen} onclick={() => menuOpen = !menuOpen}><svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></svg></button>{#if desktop}<WindowControls onerror={notify} />{/if}</div>
      {#if menuOpen}
        {@const currentTopic = screen === 'project' && topicSessions.activePersisted ? topicSessions.activeTopic : null}
        {@const showNavigationActions = !sidebar || outlineVisible}
        <div class="dropdown" data-more-menu role="menu">
          {#if screen === 'project' && topicSessions.active && topicSessions.writable && !showServiceUnreachable}
            {#if topicSessions.activePersisted}
              <button role="menuitem" onclick={() => { menuOpen = false; void topicSessions.save(); }}>{$t("保存")} <kbd>Ctrl S</kbd></button>
            {/if}
            <button role="menuitem" onclick={() => { topicSessions.editor?.insertTask(); menuOpen = false; }}>{$t("新增任务")} <kbd>Ctrl N</kbd></button>
            <button role="menuitem" disabled={topicSessions.mode !== 'todo'} onclick={() => { topicSessions.editor?.insertCanvas(); menuOpen = false; }}>{$t('插入画布')}</button>
            <hr/>
          {/if}
          {#if currentTopic}
            {#if topicSessions.writable}
              <button role="menuitem" onclick={() => openDialog('rename', currentTopic)}>{$t("重命名主题")}</button>
              <button role="menuitem" onclick={() => openIconPicker(currentTopic)}>{$t("设置主题图标")}</button>
            {/if}
            {#if !currentTopic.archived}
              <button role="menuitem" onclick={() => toggleTopicPin(currentTopic)}>{$t(pinnedTopicIds.has(currentTopic.id) ? "取消置顶" : "置顶主题")}</button>
              <button role="menuitem" onclick={() => toggleTopicAggregation(currentTopic)}>{$t(topicSessions.excludedProjectIds.has(currentTopic.id) ? "加入全部待办" : "退出全部待办")}</button>
            {/if}
            {#if topicSessions.writable && canConfigure}
              <button role="menuitem" onclick={() => openDialog('assignment-settings')}>{$t('委托设置')}</button>
            {/if}
            {@render serviceActions(currentTopic)}
          {/if}
          {#if showNavigationActions}
            <button role="menuitem" onclick={() => void topicSessions.openBlankDraft()}>{$t("新建主题")}</button>
          {/if}
          <button role="menuitem" onclick={() => openDialog('archived-topics')}>{$t("查看归档主题")}</button>
          <hr/>
          <button role="menuitem" onclick={() => openDialog('import')}>{$t("导入文档")}</button>
          {#if currentTopic}
            <button role="menuitem" onclick={() => exportMarkdown()}>{$t("导出 Markdown")}</button>
            <button role="menuitem" disabled={bundleBusy} onclick={exportCanvasBundle}>{$t('导出完整文档')}</button>
          {/if}
          <hr/>
          {#if showNavigationActions}
            <button role="menuitem" onclick={() => openDialog('settings')}>{$t("设置")}</button>
          {/if}
          {#if !mobile}
            <button role="menuitem" onclick={() => openDialog('help')}>{$t("快捷键")}</button>
          {/if}
          <button role="menuitem" onclick={() => openDialog('updates')}>{$t("检查更新")}</button>
          {#if currentTopic && workspaceServices.owner(currentTopic.id)}
            <hr/>
            {@render removeAction(currentTopic)}
          {/if}
        </div>
      {/if}
    </header>
    {/if}

    {#if topicIndex.searchOpen}
      <SearchPanel index={topicIndex} onLocate={topicSessions.locate} />
    {/if}

    {#if screen === 'project' && !cardMode && !showServiceUnreachable && !workspaceServices.signedOut}
      <div class="viewbar"><div class="tabs" aria-label={$t("文档视图")}>{#each [['todo',$t("正文"),topicSessions.counts.todo],['archive',$t("归档"),topicSessions.counts.archive]] as tab}<button class:tab-active={topicSessions.previewMode === tab[0]} onclick={() => topicSessions.setMode(tab[0] as ViewMode)}>{tab[1]}{#if tab[2] !== null}<span>{tab[2]}</span>{/if}</button>{/each}</div></div>
    {/if}

    {#if showLegacyBanner}<div class="conflict-banner legacy-banner" role="status">{$t("发现旧版项目或灵感文档，可批量导入为主题（原文件保持不动）。")}<button onclick={() => openDialog('import')}>{$t("导入旧版文档")}</button><button onclick={() => { config.legacyMigrationDismissed = true; scheduleConfig(); }}>{$t("暂不提示")}</button></div>{/if}
    {#if fatal}<div class="error-banner" role="alert">{fatal}</div>{/if}
    {#if configError}<div class="error-banner"><button onclick={() => persistConfig()}>{$t("重试配置保存")}</button></div>{/if}
    {#if topicSessions.active?.recoveryWarning}<div class="error-banner" role="alert">{topicSessions.active.recoveryWarning}{$t("。当前显示完好的主题内容。")}</div>{/if}
    {#if topicSessions.conflict || topicSessions.saveStatus?.kind === 'conflict'}<div class="conflict-banner" role="status">{$t("该主题存在更新版本，你的编辑已保留。")}<button onclick={() => openDialog('conflict')}>{$t("比较并处理")}</button></div>{/if}
    {#if !topicSessions.conflict && topicSessions.saveStatus?.kind === 'error'}
      <Toast message={$t('保存失败：{error}', { error: topicSessions.saveStatus.message })} />
      <div class="error-banner">
        <button onclick={topicSessions.save}>{$t("重试保存")}</button>
        <button onclick={() => exportMarkdown()}>{$t("另存副本")}</button>
      </div>
    {/if}

    {#if showServiceUnreachable}
      <ServiceUnreachable
        label={workspaceServices.currentService.label}
        url={workspaceServices.currentService.url}
        retrying={workspaceServices.retryingRemote}
        onRetry={() => void workspaceServices.retryRemoteService()}
        onOpenSettings={openServiceSettings}
      />
    {:else if workspaceServices.signedOut && screen === 'project'}
      <section class="workspace-list"><button class="primary" onclick={() => openDialog('profile')}>{$t('登录')}</button></section>
    {/if}
    <div class="editor-region" class:offscreen={screen !== 'project' || !topicSessions.active || !!fatal || showServiceUnreachable} bind:this={editorHost}></div>
    {#if !showServiceUnreachable && screen === 'all'}
      <AggregateView index={topicIndex} topics={topicSessions.aggregatedTopics} {native} editable={workspaceServices.editable}
        resolveRemoteResource={topicSessions.resolveResource} onToggleTask={topicSessions.toggleAggregateTask} onLocate={topicSessions.locate} />
    {:else if !showServiceUnreachable && screen === 'assignments'}
      <section class="workspace-list assignments" aria-labelledby="assignment-heading">
        <header class="assignment-heading">
          <h1 id="assignment-heading">{$t('委托列表')}</h1>
        </header>
        {#if panelAccount}
          {#key panelAccount}
            {@const account = panelAccount}
            <AssignmentList session={account} version={activityVersion}
              navigate={target => navigateTask(account, target)}
              label={(topic, task) => assignmentLabel(account, topic, task)} />
          {/key}
        {:else}
          <p class="all-clear">{$t('暂无可用服务')}</p>
        {/if}
      </section>
    {/if}
    {#if mobile && topicSessions.active && topicSessions.writable && screen === 'project' && !showServiceUnreachable}
      <div class="mobile-edit-tools" role="toolbar" aria-label="编辑操作">
        {#each [['task','新增任务'],['outdent','减少缩进'],['indent','增加缩进'],['up','上移'],['down','下移'],['undo','撤销'],['redo','重做']] as action}
          <button aria-label={action[1]} title={action[1]} onpointerdown={event => event.preventDefault()} onclick={() => topicSessions.editor?.mobileCommand(action[0] as 'task' | 'indent' | 'outdent' | 'up' | 'down' | 'undo' | 'redo')}>
            <svg width="22" height="22" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
              {#if action[0] === 'task'}<rect x="3" y="4" width="10" height="10" rx="2"/><path d="m5.5 9 2 2 3.5-4M17 14v7m-3.5-3.5h7M3 20h6"/>
              {:else if action[0] === 'indent'}<path d="M3 4h18M11 9h10m-10 6h10M3 20h18m-18-12 4 4-4 4"/>
              {:else if action[0] === 'outdent'}<path d="M3 4h18M11 9h10m-10 6h10M3 20h18M7 8l-4 4 4 4"/>
              {:else if action[0] === 'up'}<path d="M5 4h14m-7 16V8m-5 5 5-5 5 5"/>
              {:else if action[0] === 'down'}<path d="M5 20h14M12 4v12m-5-5 5 5 5-5"/>
              {:else if action[0] === 'undo'}<path d="m8 5-5 5 5 5M3 10h11a6 6 0 0 1 0 12" transform="translate(0 -2)"/>
              {:else}<path d="m16 5 5 5-5 5m5-5H10a6 6 0 0 0 0 12" transform="translate(0 -2)"/>{/if}
            </svg>
          </button>
        {/each}
      </div>
    {/if}
    {#if !mobile || screen === 'project'}
      <div class="statusbar-dock">
        <footer class="statusbar" data-tauri-drag-region={desktop && cardMode ? true : undefined}>
          <div class="statusbar-actions">
            {#if screen === 'project'}
              <button class="source-button" class:source-active={topicSessions.mode === 'source'} aria-label={topicSessions.mode === 'source' ? $t("返回预览") : $t("查看源码")} title={topicSessions.mode === 'source' ? $t("返回预览") : $t("查看源码")} aria-pressed={topicSessions.mode === 'source'} disabled={!topicSessions.active || showServiceUnreachable} onclick={topicSessions.toggleSource}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 5-4 5 4 5m8-10 4 5-4 5M12 3 8 17"/></svg></button>
              <button class="outline-button" class:outline-active={outlineVisible} aria-label={outlineVisible ? $t("返回导航") : $t("大纲目录")} title={outlineVisible ? $t("返回导航") : $t("大纲目录")} aria-pressed={outlineVisible} disabled={!topicSessions.active || showServiceUnreachable} onclick={toggleOutlineView}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01M8 5.5h8.5M8 10h8.5M8 14.5h8.5"/></svg></button>
            {/if}
            {#if !mobile}<button class="card-button" aria-label={cardMode ? $t("退出卡片模式") : $t("进入卡片模式")} title={cardMode ? $t("退出卡片模式") : $t("进入卡片模式")} aria-pressed={cardMode} disabled={cardTransitioning} onclick={toggleCardMode}><svg width="17" height="19" viewBox="0 0 20 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="2.5" width="13" height="19" rx="2"/><path d="M7 7h6M7 11h6M7 15h3"/></svg></button>{/if}
          </div>
          {#if screen === 'project' && topicSessions.activeTopic && offline && !showServiceUnreachable}
            <span role="status">{$t(topicSessions.activeTopic.revision < 0 ? '已保存到本机，等待同步' : '离线')}</span>
          {/if}
          {#if desktop && updateNotice}
            <button onclick={() => openDialog('updates')}>{updateNotice}{updateDownloadSize}</button>
          {/if}
          {#if mobile}
            {#if !showServiceUnreachable}<span>{$t('{count} 字', { count: topicSessions.characterCount })}</span>{/if}
          {:else}
            <button aria-label={$t("快捷键")} onclick={() => openDialog('help')}>{#if screen === 'project' && topicSessions.active && !showServiceUnreachable}{$t('{count} 字', { count: topicSessions.characterCount })}{:else}{$t("快捷键")}{/if}</button>
          {/if}
        </footer>
      </div>
    {/if}
  </main>
</div>

{#if canvasSession && topicSessions.active}
  <CanvasPanel bind:this={canvasPanel} session={canvasSession} documentPath={topicSessions.active.resourcePath} assets={topicSessions.assetsFor(topicSessions.active.topic.id)} theme={resolvedThemeMode} {desktop} documentSaved={topicSessions.saveStatus?.kind === 'saved'} onClose={closeCanvas} onSave={async () => { topicSessions.captureUI(); return await topicSessions.active?.saver.flush() ?? false; }} onDownload={(blob, name) => downloadCanvasFile(blob, name, { native, android })} onError={notify}/>
{/if}

{#snippet serviceActions(topic: TopicSummary)}
  {#if workspaceServices.owner(topic.id) && native && workspaceServices.connectionFor(topic.id)}
    <button role="menuitem" onclick={() => openDialog('share', topic)}>{$t('共享成员')}</button>
    {#if workspaceServices.canMigrate(topic.id)}<button role="menuitem" onclick={() => openDialog('migrate', topic)}>{$t('迁移主题')}</button>{/if}
  {/if}
{/snippet}

{#snippet removeAction(topic: TopicSummary)}
  <button role="menuitem" onclick={() => openDialog('remove', topic)}>{$t("删除主题")}</button>
{/snippet}

{#if topicMenu}
  {@const topic = topicMenu.topic}
  <div class="dropdown project-context-menu" data-project-menu role="menu" tabindex="-1" aria-label={$t("主题操作")} style:left={`${topicMenu.x}px`} style:top={`${topicMenu.y}px`}
    onkeydown={event => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }
      if (event.key === 'Tab') topicMenu = null;
    }}>
    <button role="menuitem" onclick={() => { toggleTopicPin(topic); }}>{$t(pinnedTopicIds.has(topic.id) ? "取消置顶" : "置顶主题")}</button>
    {#if workspaceServices.editable(topic.id)}
    <button role="menuitem" onclick={() => { openDialog('rename', topic); }}>{$t("重命名主题")}</button>
    <button role="menuitem" onclick={() => { openIconPicker(topic); }}>{$t("设置主题图标")}</button>
    {/if}
    <button role="menuitem" onclick={() => { toggleTopicAggregation(topic); }}>{$t(topicSessions.excludedProjectIds.has(topic.id) ? "加入全部待办" : "退出全部待办")}</button>
    {@render serviceActions(topic)}
    {#if workspaceServices.owner(topic.id)}
      <button role="menuitem" onclick={() => void topicSessions.retireTopic(topic, true)}>{$t("归档主题")}</button>
      {@render removeAction(topic)}
    {/if}
  </div>
{/if}

{#if crumbMenu}
  <div class="dropdown crumb-menu" data-crumb-menu role="menu" tabindex="-1" aria-label={$t("切换主题")} style:left={`${crumbMenu.x}px`} style:top={`${crumbMenu.y}px`}
    onkeydown={event => {
      if (['ArrowDown', 'ArrowUp', 'Home', 'End'].includes(event.key)) {
        event.preventDefault();
        const buttons = [...event.currentTarget.querySelectorAll<HTMLButtonElement>('button')];
        const index = buttons.indexOf(document.activeElement as HTMLButtonElement);
        buttons[event.key === 'Home' ? 0 : event.key === 'End' ? buttons.length - 1 : (index + (event.key === 'ArrowUp' ? -1 : 1) + buttons.length) % buttons.length]?.focus();
      }
      if (event.key === 'Tab') crumbMenu = null;
    }}>
    {#each topicSessions.availableTopics as topic (topic.id)}
      <button role="menuitem" class:crumb-current={topicSessions.active?.topic.id === topic.id} onclick={() => { const target = topic; crumbMenu = null; void topicSessions.openTopic(target); }}><span>{topic.name}</span></button>
    {/each}
    <button role="menuitem" onclick={() => { crumbMenu = null; void topicSessions.openBlankDraft(); }}><span>{$t("新建主题")}</span></button>
  </div>
{/if}

{#if toast}
  {#key toast}
    <Toast message={toast.message} close={() => toast = null} inert={updateInstalling || topicSessions.topicActionBusy || backupBusy}
      undo={toast.undoable ? () => {
        if (!updateInstalling && !topicSessions.topicActionBusy && !backupBusy) { topicSessions.editor?.undo(); toast = null; }
      } : undefined} />
  {/key}
{/if}

{#if dialog}
  <div class="modal-backdrop" role="presentation">
    <div class="modal" class:inbox-modal={dialog === 'inbox'} class:settings-modal={settingsDialog || dialog === 'share'} class:preferences-modal={settingsDialog} class:wide={dialog === 'conflict' || dialog === 'recovery'} role="dialog" aria-modal="true" aria-labelledby={dialog === 'share' ? 'tr-share-heading' : 'dialog-title'} tabindex="-1"
      use:modalFocus use:dismissOnOutsidePress={dismissDialog}>
      <button class="modal-close icon-button" aria-label={$t("关闭对话框")} disabled={updateInstalling || topicSessions.topicActionBusy || importBusy || backupBusy} onclick={() => dialog = null}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button>
      {#if dialog === 'import'}
        <ImportDialog bind:config getImportStorage={() => ({ files, topics, topicsDir })} {canvasAssets} assetsFor={topicSessions.assetsFor} {native} {android}
          localLibrary={workspaceServices.currentService.id === LOCAL_CONNECTION_ID ? workspaceServices.currentLibrary : undefined}
          {availableLegacySources} {unimportedLegacySources} bind:busy={importBusy}
          onRemoveLegacySource={removeLegacySource} onTopicImported={doc => topicSessions.upsertTopicSummary(toSummary(doc))}
          onBatchImported={finishBatchImport} onClose={() => dialog = null} {notify}/>
      {:else if dialog === 'rename'}
        <h2 id="dialog-title">{$t("重命名主题")}</h2><label>{$t("主题名称")}<input bind:value={topicNameInput} onkeydown={event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void topicSessions.renameTopic(renameTarget, topicNameInput.trim()); } }}/></label><button class="primary" disabled={topicSessions.topicActionBusy || !topicNameInput.trim()} onclick={() => void topicSessions.renameTopic(renameTarget, topicNameInput.trim())}>{$t("保存名称")}</button>
      {:else if dialog === 'icon'}
        <ProjectIconPicker projectName={iconTarget?.name ?? ''} icon={iconTarget?.icon} {mobile} onSelect={icon => void topicSessions.saveTopicIcon(iconTarget, icon)} onReset={() => void topicSessions.saveTopicIcon(iconTarget, null)}/>
      {:else if dialog === 'remove'}
        <h2 id="dialog-title">{$t('删除「{name}」主题？', { name: removeTarget?.name ?? '' })}</h2><p>{removeTarget && workspaceServices.connectionFor(removeTarget.id)?.remote ? $t('将从远端服务永久删除该主题及其编辑记录。') : $t("将从本机主题库永久删除该主题及其编辑记录。")}</p><div class="modal-actions"><button onclick={() => dialog = null}>{$t("取消")}</button><button class="primary" disabled={topicSessions.topicActionBusy} onclick={() => void removeTopic()}>{$t("删除主题")}</button></div>
      {:else if dialog === 'archived-topics'}
        <h2 id="dialog-title">{$t("归档主题列表")}</h2><p class="muted">{$t("恢复后，主题会重新显示在左侧列表中。")}</p>
        <div class="archived-project-list">
          {#each topicSessions.archivedTopics as topic (topic.id)}
            <div class="archived-project-row">
              <button title={workspaceServices.topicTitle(topic)} onclick={() => { dialog = null; void topicSessions.openTopic(topic, undefined, undefined, { allowArchived: true }); }}>{topic.name}</button>
              {#if workspaceServices.owner(topic.id)}<button aria-label={$t("恢复主题：{name}", { name: topic.name })} onclick={() => void topicSessions.restoreTopic(topic)}>{$t("恢复")}</button>{/if}
            </div>
          {:else}<p class="muted">{$t("暂无归档主题")}</p>{/each}
        </div>
      {:else if dialog === 'inbox'}
        <h2 id="dialog-title">{$t('通知')}</h2>
        {#if panelAccount}
          {#key panelAccount}
            {@const account = panelAccount}
            {@const navigate = (target: Destination) => navigateTask(account, target)}
            {@const label = (topic: string, task: string) => assignmentLabel(account, topic, task)}
            <AssignmentInbox session={account} version={activityVersion} {navigate} {label} />
          {/key}
        {/if}
      {:else if dialog === 'assignment-settings' && rows && canConfigure}
        <h2 id="dialog-title">{$t('委托设置')}</h2>
        {#key rows}<AssignmentSettings discussion={rows.discussion} onSaved={rows.refresh} />{/key}
      {:else if dialog === 'force-end' && forceEnd}
        <h2 id="dialog-title">{$t('强制结束')}</h2>
        <p>{$t('Agent 尚未确认停止。强制结束后将解锁待办，后续交付无法生效。')}</p>
        <div class="modal-actions">
          <button onclick={() => dialog = null}>{$t('取消')}</button>
          <button class="primary" onclick={() => { dialog = null; forceEnd?.(); forceEnd = null; }}>{$t('强制结束')}</button>
        </div>
      {:else if dialog === 'share' && serviceTarget && shareConnection && workspaceServices.owner(serviceTarget.id)}
        <SharePanel topicId={shareId} topicName={serviceTarget.name} remote={shareConnection.remote}
          topicServiceKey={serviceScopeKey(shareConnection.remote, shareConnection.profile.id)}
          expectedServiceKey={shareConnection.id} currentProfile={shareConnection.profile} serviceLabel={workspaceServices.serviceLabel(shareConnection)}
          onMembersChange={() => { if (serviceTarget?.id === topicSessions.active?.topic.id) void rows?.refresh(); }} />
      {:else if dialog === 'migrate' && serviceTarget}
        <h2 id="dialog-title">{$t('迁移主题')}</h2>
        <p>{$t('将「{name}」的正文与归档复制到目标服务。原主题、评论和委托记录保留在原处。', { name: serviceTarget.name })}</p>
        <label>{$t('目标服务')}
          <select bind:value={destination} disabled={topicSessions.topicActionBusy}>
            <option value="" disabled>{$t('选择目标服务')}</option>
            {#each destinations as item (item.id)}<option value={item.id}>{workspaceServices.serviceLabel(item)}</option>{/each}
          </select>
        </label>
        <div class="modal-actions">
          <button disabled={topicSessions.topicActionBusy} onclick={() => dialog = null}>{$t('取消')}</button>
          <button class="primary" disabled={topicSessions.topicActionBusy || !destination} onclick={() => topicSessions.migrateTopic(serviceTarget, destinations.find(item => item.id === destination))}>{$t('迁移主题')}</button>
        </div>
      {:else if settingsDialog}
        {#snippet archivePanel()}
          {#if panelAccount}
            {@const library = workspaceServices.currentLibrary}
            {#key panelAccount}
              <ArchiveSettings client={panelAccount} disabled={backupBusy || workspaceServices.isOffline(panelAccount.serviceId)}
                beforeClear={ids => topicSessions.prepareArchiveCleanup(library, ids)}
                onCleared={ids => topicSessions.refreshClearedTopics(library, ids)} />
            {/key}
          {/if}
        {/snippet}
        <SettingsPanel bind:this={settingsPanel} startPage={dialog === 'profile' ? 'account' : dialog === 'updates' ? 'updates' : settingsTarget} onInstalled={completeStep}
          archivePanel={native && panelAccount ? archivePanel : undefined}
          restoreGuide={guide?.dismissed && !guideFinished ? restoreGuide : undefined}
          showServices={native && workspaceServices.vaultLoaded} showAgents={native && !!workspaceServices.selectedConnection}
          bind:preferences={config.preferences} {themes} {selectedTheme} material={selectedWindowMaterial} {desktop} {configReady}
          importBusy={themeImportBusy} exportBusy={themeExportBusy} canRemoveTheme={config.customThemes?.some(theme => theme.id === selectedTheme.id) ?? false}
          onImport={importTheme} onExport={exportThemeTemplate} onRemove={removeTheme}
          updateSummary={updateNotice || packageInfo.version}
          {showCliTools} backups={backupController} {backupBusy}>
          {#snippet servicePanel(page: 'account' | 'services')}
            <ServicePanel {page} {desktop} connections={workspaceServices.connections} localProfile={workspaceServices.localProfile}
              directory={workspaceServices.directory} initialInvite={workspaceServices.initialInvite} activeConnectionId={workspaceServices.activeAccountId}
              onUseService={workspaceServices.useService} onRenameService={workspaceServices.renameService} onRemoveService={workspaceServices.removeService}
              beforeLeave={workspaceServices.beforeLeave} onRefresh={workspaceServices.refreshService}
              onUseConnection={workspaceServices.useConnection}
              onConnectionsChange={workspaceServices.changeConnections}
              onSessionsRevoked={workspaceServices.removeRevokedSessions}
              agentRegistrationEnabled={workspaceServices.agentRegistration?.serviceId === workspaceServices.selectedConnection?.id ? workspaceServices.agentRegistration?.enabled : undefined}
              onSetAgentRegistration={desktop ? workspaceServices.setAgentRegistration : undefined}
              onProfileUpdated={({ connectionId, profile }) => { if (connectionId === LOCAL_CONNECTION_ID) workspaceServices.setLocalProfile(profile); }} />
          {/snippet}
          {#snippet agentPanel()}
            {#if workspaceServices.selectedConnection}
              {#key workspaceServices.selectedConnection}
                <AgentPanel remote={workspaceServices.selectedConnection.remote} serviceKey={workspaceServices.selectedConnection.id}
                  registeredAgentId={workspaceServices.registeredAgentId(workspaceServices.selectedConnection.id)}
                  onAgentsChange={agents => {
                    if (agents.some(agent => agent.hasValidCredential)) completeStep('agent');
                    if (workspaceServices.selectedConnection?.id === activeConnection?.id) void rows?.refresh();
                  }} />
              {/key}
            {/if}
          {/snippet}
          {#snippet updatePanel()}
            <UpdatePanel supported={native} {mobile} currentVersion={packageInfo.version} status={updateStatus}
              autoCheck={config.preferences.autoCheckUpdates ?? true} autoDownload={config.preferences.autoDownloadUpdates ?? true}
              onCheck={checkUpdates} onDownload={() => { void updater?.download(); }}
              onInstall={() => { void updater?.install(); }} onRetry={() => updateStatus.retry === 'check' ? checkUpdates() : updater?.retry()} onPreferences={updatePreferences}
              onOpenLink={url => void topicSessions.openDocumentLink(url)}/>
          {/snippet}
        </SettingsPanel>
      {:else if dialog === 'help'}
        <h2 id="dialog-title">{$t("快捷键")}</h2>
        <dl class="shortcuts">
          <dt>Ctrl N</dt><dd>{$t("新增任务")}</dd>
          <dt>{delegationShortcutLabel()}</dt><dd>{$t("将当前待办委托给默认 Agent")}</dd>
          <dt>Enter</dt><dd>{$t("继续任务；空任务退出列表")}</dd>
          <dt>Shift Enter</dt><dd>{$t("在任务正文中换行")}</dd>
          <dt>Tab / Shift Tab</dt><dd>{$t("整项缩进 / 反缩进")}</dd>
          <dt>Ctrl Z / Ctrl Shift Z</dt><dd>{$t("撤销 / 重做当前主题的编辑")}</dd>
          <dt>Ctrl S</dt><dd>{$t("立即保存")}</dd>
          <dt>Ctrl P</dt><dd>{$t("快速查找主题")}</dd>
          <dt>Ctrl Shift F</dt><dd>{$t("跨主题搜索")}</dd>
        </dl>
      {:else if dialog === 'conflict'}
        <TopicDiffDialog eyebrow={$t("外部修改")} title={$t("选择要保留的内容")}
          description={$t("可先另存副本，再选择版本；也可以关闭此窗口，在编辑器中手动合并。")} muted
          left={{ label: $t("当前编辑"), text: topicSessions.conflict?.local.text ?? topicSessions.active?.state.doc.toString() }}
          right={{ label: $t("最新版本"), text: topicSessions.conflict?.external.text ?? topicSessions.active?.status.external?.text }}
          exportAction={{ label: $t("另存当前副本"), onclick: () => exportMarkdown(topicSessions.conflict?.local.text) }}
          secondaryAction={{ label: $t("选用最新版本"), onclick: () => topicSessions.resolveConflict(false) }}
          primaryAction={{ label: $t("保留当前编辑"), disabled: topicSessions.topicActionBusy || !(topicSessions.writable || topicSessions.conflict && topicSessions.activeTopic && canWrite(workspaceServices.roleOf(topicSessions.activeTopic.id))), onclick: () => topicSessions.resolveConflict(true) }}/>
      {:else if dialog === 'recovery'}
        <TopicDiffDialog eyebrow={$t("编辑恢复")} title={$t("发现一份未写入主题库的草稿")}
          description={$t("草稿与当前主题内容均保留。恢复后可继续编辑，也可先另存草稿副本。")}
          left={{ label: $t("恢复草稿"), text: topicSessions.recovery?.text }}
          right={{ label: $t("主题库内容"), text: topicSessions.recovery?.disk.text }}
          exportAction={{ label: $t("另存草稿副本"), onclick: () => exportMarkdown(topicSessions.recovery?.text) }}
          secondaryAction={{ label: $t("暂不恢复"), onclick: () => { dialog = null; } }}
          primaryAction={{ label: $t("恢复草稿继续编辑"), disabled: !topicSessions.writable, onclick: topicSessions.recoverDraft }}/>
      {/if}
    </div>
  </div>
{/if}
