<script lang="ts">
  import { defaultPreferences } from './lib/config-defaults';
  import OnboardingChecklist from './lib/OnboardingChecklist.svelte';
  import { cliReady, guideSteps, skillInstalled, type CliCheck, type GuideProgress, type GuideStep, type SkillCheck } from './lib/onboarding';
  import { dismissOnOutsidePress } from './lib/dialog';
  import { onMount, tick, untrack } from 'svelte';
  import { SvelteMap, SvelteSet } from 'svelte/reactivity';
  import {
    AccountAvatar, AgentPanel, ServicePanel, ServiceUnreachable, SharePanel,
    createLocalConnection, describeService, fetchProfile, fetchTopicRole, LOCAL_CONNECTION_ID, serviceScopeKey, localClient,
    listAgents, type Profile, type Role, type ServiceConnection,
  } from './lib/collaboration';
  import { applyConnectionChange, type ConnectionChange } from './lib/collaboration/connections';
  import { embeddedService, belongsTo, restoreDirectory, sameEndpoint, selectService, type ServiceDirectory, type ServiceEntry } from './lib/collaboration/directory';
  import { ConnectionVault, type RegistrationSetting } from './lib/collaboration/vault';
  import { canWrite, disconnected, ServiceTopics } from './lib/session/service-topics';
  import {
    AssignmentInbox, AssignmentList, AssignmentSettings, clearDiscussionDrafts,
    type AssignmentSession, type Destination, type InboxEntry, type TaskActivity,
  } from './lib/assignments';
  import { bindDiscussion } from './lib/session/topic-discussion';
  import { migrateTopicCopy } from './lib/session/migrate-topic';
  import { applyRemoteDocument, showPresence, subscribeTopic, topicAssets, type OfflineOptions } from './lib/live';
  import { publishSelection, setTopicWritable } from './lib/session/topic-permissions';
  import { topicErrorCode } from './lib/topics/errors';
  import { locale, t, setLocalePreference } from './lib/i18n';
  import { flip } from 'svelte/animate';
  import { fly } from 'svelte/transition';
  import { cubicOut } from 'svelte/easing';
  import { isolateHistory } from '@codemirror/commands';
  import { isWindowsDesktop, platformCapabilities } from './lib/platform';
  import appIcon from '../src-tauri/icons/icon.png';
  import WindowControls from './lib/WindowControls.svelte';
  import UpdatePanel from './lib/UpdatePanel.svelte';
  import Toast from './lib/Toast.svelte';
  import SettingsPanel from './lib/SettingsPanel.svelte';
  import ArchiveSettings from './lib/topics/ArchiveSettings.svelte';
  import ProjectIcon from './lib/ProjectIcon.svelte';
  import ProjectIconPicker from './lib/ProjectIconPicker.svelte';
  import { UpdateCoordinator } from './lib/updater/update-coordinator';
  import type { UpdateStatus } from './lib/updater/contracts';
  import { formatBytes } from './lib/updater/format-bytes';
  import packageInfo from '../package.json';
  import { convertFileSrc, invoke } from '@tauri-apps/api/core';
  import { EditorController, getDocumentModel, getTaskAnchors, type TaskAnchor } from './lib/editor';
  import { renderTaskTitle } from './lib/editor/preview';
  import { canDelegate, delegationShortcutLabel, taskAt } from './lib/editor/task-menu';
  import { sourceVisibleRanges } from './lib/editor/source-scope';
  import { MAX_CANVAS_BUNDLE_BYTES } from './lib/canvas/bundle';
  import { BrowserFilePort } from './lib/browser-files';
  import type { AppConfig, FilePort, ProjectView, RecoveryDraft, ViewMode } from './lib/contracts';
  import { createTopicPort, type TopicDocument, type TopicPort, type TopicSummary } from './lib/topics';
  import { recoveryDraftDiffers, SaveCoordinator, type PersistedSnapshot } from './lib/session/save-coordinator';
  import {
    collectLegacySources,
    type LegacyImportSource,
    createStandaloneTopicState,
    exportTopicZip,
    importMarkdownTopic,
    importZipTopic,
    readNativeImport,
    reorderTopics,
    resolveTopicsDirectory,
    sortTopics,
    togglePinnedTopic,
    toggleTaskInState,
    topicNameFromFilename,
    topicResourcePath,
  } from './lib/session/topic-transfer';
  import { errorMessage } from './lib/errors';
  import type { SearchResult, TaskResult, TopicSession } from './lib/session/types';
  import { foldKey, getHiddenRanges, parseDocument, searchDocument, searchTasks, taskIsArchived, taskToggleChanges } from './lib/markdown';
  import type { DocumentModel, DocumentPartition, DocumentSearchResult, ListItem } from './lib/markdown';
  import { countWords } from './lib/word-count';
  import { activeOutlineFrom, outlineEntries } from './lib/markdown/outline';
  import { resolveDocumentResource } from './lib/resource-paths';
  import { validateAppConfig } from './lib/config-validation';
  import { serializeProjectIcon, type ProjectIcon as IconReference } from './lib/project-icons';
  import { applyTheme, bootThemeKey, builtInThemes, parseTheme } from './lib/themes';
  import { WindowMaterialController, type WindowMaterial } from './lib/window-material';
  import { registerDrawerGestures } from './lib/mobile-navigation';
  import { createCardWindowController } from './lib/card-window';
  import CanvasPanel from './lib/canvas/CanvasPanel.svelte';
  import './lib/canvas/canvas.css';
  import { createCanvasAssetPort, nativeSaveCanvasFile } from './lib/canvas/assets';
  import { scanCanvasBlocks } from './lib/canvas/model';
  import type { CanvasAssetPort, CanvasSession } from './lib/canvas/types';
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
  let importFileInput = $state<HTMLInputElement>();
  let bundleBusy = $state(false);
  const windowMaterial = new WindowMaterialController(document.documentElement, (material, theme, keepTransparentOnBlur) =>
    desktop ? invoke<boolean>('set_window_material', { material, theme: theme === 'system' ? null : theme, keepTransparentOnBlur }) : Promise.resolve(false));

  let files: FilePort;
  let topics: TopicPort;
  const vault = native ? new ConnectionVault() : null;
  let vaultLoaded = $state(false);
  let localProfile = $state.raw<Profile | null>(null);
  let connections = $state.raw<ServiceConnection[]>([]);
  let directory = $state.raw<ServiceDirectory>({ current: LOCAL_CONNECTION_ID, entries: [embeddedService()] });
  let agentRegistration = $state.raw<RegistrationSetting | null>(null);
  let serviceOperations = Promise.resolve();
  let pendingLogoutSave = false;
  let settingsPanel = $state.raw<SettingsPanel>();
  let initialInvite = $state<string>();
  let pendingResume = $state.raw<{ id: string; generation: number }>();
  const registeredAgents = new SvelteMap<string, string>();
  const localConnection = $derived(localProfile ? createLocalConnection(localProfile, $t('本机内嵌')) : null);
  const services = $derived(localConnection ? [localConnection, ...connections] : connections);
  const currentService = $derived(directory.entries.find(item => item.id === directory.current)!);
  const isRemoteService = $derived(currentService.id !== LOCAL_CONNECTION_ID);
  const activeAccountId = $derived(currentService.account ?? '');
  const libraries = new SvelteMap<string, ServiceTopics>();
  const currentLibrary = $derived([...libraries.values()].find(item => item.connectionId === activeAccountId));
  const signedOut = $derived(native && activeAccountId !== LOCAL_CONNECTION_ID && !currentLibrary);
  const selectedConnection = $derived(signedOut ? undefined : services.find(item => item.id === activeAccountId));
  let signedOutUnreachable = $state(false);
  let remoteTopicUnavailable = $state.raw<TopicSummary | null>(null);
  let retryingRemote = $state(false);
  let remoteProbeTicket: symbol | undefined;
  const roles = new SvelteMap<string, Role>();
  const refreshes = new Map<string, symbol>();
  let serviceTarget = $state.raw<TopicSummary | null>(null);
  let destination = $state('');
  let resourceTopicId = '';
  let disposed = false;
  let topicsDir = 'topics';
  let editor: EditorController | undefined;
  let resourceDocumentPath = '';
  let editorHost: HTMLDivElement;
  const sessions = new Map<string, TopicSession>();
  const topicLocks = new Map<string, Promise<unknown>>();
  // 会话必须与 Map、保存闭包共享同一对象；深层代理会让保存器读到代理前的旧 EditorState。
  let active = $state.raw<TopicSession | null>(null);
  let topicSummaries = $state<TopicSummary[]>([]);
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
  let switching = false;
  let openGeneration = 0;
  let version = $state(0);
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
      searchOpen = false;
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
  let query = $state('');
  let searchOpen = $state(false);
  let tasksOnly = $state(false);
  let includeArchived = $state(false);
  let results = $state<SearchResult[]>([]);
  let resultLimit = $state(100);
  type AggregateResult = TaskResult & {
    model: DocumentModel; item: ListItem; path: string; taskId: string; locked: boolean;
    sectionChain: { from: number; text: string }[];
    depth: number; ancestorTos: number[];
  };
  let aggregateResults = $state.raw<AggregateResult[]>([]);
  let aggregateLimits = $state<Record<string, number>>({});
  let aggregateGroupPrompt = $state<AggregateResult | null>(null);
  const aggregateBusyTopics = new Set<string>();
  let indexing = $state(false);
  let indexGeneration = 0;
  const indexCache = new Map<string, { text: string; model: DocumentModel }>();
  let searchTimer: ReturnType<typeof setTimeout>;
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
  let topicActionBusy = $state(false);
  let dialog = $state<'import' | 'rename' | 'settings' | 'help' | 'conflict' | 'recovery' | 'remove' | 'archived-topics' | 'updates' | 'icon' | 'profile' | 'share' | 'migrate' | 'assignment-settings' | 'inbox' | 'force-end' | null>(null);
  let topicNameInput = $state('');
  const settingsDialog = $derived(dialog === 'settings' || dialog === 'profile' || dialog === 'updates');
  let systemDark = $state(false);
  let themeImportBusy = $state(false);
  let themeExportBusy = $state(false);

  type PendingImportFile = {
    id: string;
    name: string;
    kind: 'md' | 'zip';
    checked: boolean;
  } & ({ path: string; file?: never } | { file: File; path?: never });
  let selectedLegacyKeys = $state<string[]>([]);
  let missingLegacyKeys = $state.raw<Set<string> | null>(null);
  let pendingImportFiles = $state<PendingImportFile[]>([]);
  let importBusy = $state(false);

  const themes = $derived([...builtInThemes, ...(config.customThemes ?? [])]);
  const selectedTheme = $derived(themes.find(theme => theme.id === config.preferences.themeId) ?? builtInThemes[0]);
  const resolvedThemeMode = $derived(config.preferences.theme === 'system' ? (systemDark ? 'dark' : 'light') : config.preferences.theme);
  const selectedWindowMaterial = $derived((selectedTheme.monochrome ? 'opaque' :
    selectedTheme.appearance?.[resolvedThemeMode]?.['window-material'] ?? 'opaque') as WindowMaterial);
  let recovery = $state<{ topic: TopicSummary; disk: PersistedSnapshot; text: string; anchors?: TaskAnchor[] } | null>(null);

  let pendingEdits = $state.raw<string[]>([]);
  const sortByUpdate = $derived(config.preferences.sortTopicsByUpdate ?? false);
  const orderedTopics = $derived(sortTopics(topicSummaries, config.pinnedTopicIds, config.topicOrder, sortByUpdate, sortByUpdate ? pendingEdits : undefined));
  const availableTopics = $derived(orderedTopics.filter(topic => !topic.archived));
  const archivedTopics = $derived(orderedTopics.filter(topic => topic.archived));
  const pinnedTopicIds = $derived(new Set(config.pinnedTopicIds ?? []));
  const excludedProjectIds = $derived(new Set(config.excludedProjectIds ?? []));
  const aggregatedTopics = $derived(availableTopics.filter(topic => !excludedProjectIds.has(topic.id)));
  const visibleTopics = $derived(availableTopics.filter(topic => topic.name.toLocaleLowerCase().includes(projectFilter.toLocaleLowerCase())));
  const unimportedLegacySources = $derived(collectLegacySources(config, $t('灵感')).filter(source => !source.imported));
  const availableLegacySources = $derived.by(() => {
    const missing = missingLegacyKeys;
    return missing ? unimportedLegacySources.filter(source => !missing.has(source.key)) : [];
  });
  const selectedImportCount = $derived(
    selectedLegacyKeys.filter(key => unimportedLegacySources.some(source => source.key === key)).length
    + pendingImportFiles.filter(file => file.checked).length,
  );
  const activeTopic = $derived.by(() => { void version; return active?.topic ?? null; });
  const writable = $derived(!!activeTopic && editable(activeTopic.id));
  const activeConnection = $derived(activeTopic ? connectionFor(activeTopic.id) : selectedConnection);
  const activePersisted = $derived.by(() => { void version; return !!active && (active.saver.isPersisted || active.saver.hasLocalChanges); });
  const mode = $derived.by(() => { void version; return active?.ui.mode ?? 'todo'; });
  const previewMode = $derived.by(() => { void version; return mode === 'source' ? active?.ui.sourceView ?? 'todo' : mode; });
  const saveStatus = $derived.by(() => { void version; return active?.status; });
  const hasUnsavedChanges = $derived.by(() => { void version; return active?.saver.hasLocalChanges ?? false; });
  const pageText = $derived.by(() => {
    void version;
    if (!active) return '';
    const state = active.state;
    const model = getDocumentModel(state);
    const canvases = scanCanvasBlocks(model.text, model.tree).map(block => ({ from: block.from, to: block.to }));
    const hidden = mode === 'source' ? complementRanges(sourceVisibleRanges(state), model.text.length) : getHiddenRanges(model, previewMode);
    return textOutsideRanges(model.text, [...hidden, ...canvases]);
  });

  const offlineServices = new SvelteSet<string>();
  const remoteOffline = $derived(
    native && isRemoteService && (signedOut ? signedOutUnreachable : !!currentLibrary && offlineServices.has(currentLibrary.prefix)),
  );
  const hasCachedActiveTopic = $derived(
    !remoteTopicUnavailable && !!active && (active.saver.isPersisted || active.saver.hasLocalChanges),
  );
  const showServiceUnreachable = $derived(
    remoteOffline && (
      signedOut
      || (screen === 'project' && !hasCachedActiveTopic)
      || screen === 'assignments'
      || (screen === 'all' && aggregatedTopics.length === 0)
    ),
  );
  const showLegacyBanner = $derived(booted && !signedOut && !fatal && !showServiceUnreachable && !config.legacyMigrationDismissed && availableLegacySources.length > 0);
  const conflicts = new SvelteMap<string, { local: TopicDocument; external: TopicDocument }>();
  const conflict = $derived(activeTopic && conflicts.get(activeTopic.id));
  const liveSession = $derived.by(() => {
    void version;
    return native && screen === 'project' && active?.saver.isPersisted ? active : null;
  });
  let live: ReturnType<typeof subscribeTopic> | undefined;

  const accounts = new Map<string, AssignmentSession>();
  const unread = new SvelteSet<string>();
  let activityVersion = $state(0);
  let rows = $state.raw<ReturnType<typeof bindDiscussion> | null>(null);
  let forceEnd = $state.raw<(() => void) | null>(null);
  const panelAccount = $derived(selectedConnection && accountFor(selectedConnection));
  const hasUnread = $derived(!!panelAccount && unread.has(panelAccount.serviceId));
  const offline = $derived(!!activeTopic && (activeTopic.revision < 0 ||
    offlineServices.has(libraryFor(activeTopic.id)?.prefix ?? '')));
  const canConfigure = $derived(writable && !!rows?.discussion.version && rows.discussion.agents.length > 0
    && !activeTopic?.archived && !offline && !conflict);

  function accountFor(connection: ServiceConnection): AssignmentSession | undefined {
    const library = connection.remote ? [...libraries.values()].find(item => item.connectionId === connection.id) : null;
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
      const library = libraries.get(session.serviceId);
      if (library && currentLibrary === library && accounts.get(library.connectionId) === session) {
        await library.offline.revoke(null, error);
      }
    }
  }

  $effect(() => {
    const session = selectedConnection && accountFor(selectedConnection);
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
    if (screen === 'all' || searchOpen) scheduleIndex();
    const account = activeConnection && accountFor(activeConnection);
    if (account) void checkInbox(account);
  }

  function discussionFailure(id: string, error: unknown): void {
    const code = topicErrorCode(error);
    if (code === 'UNAUTHORIZED' || code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND') {
      const library = libraryFor(id);
      if (library) void library.offline.revoke(library.rawId(id), error).catch(cause => notify(errorMessage(cause)));
      else removeTopics(new Set([id]));
    } else if (code !== 'TOPIC_NETWORK') notify(errorMessage(error));
  }

  $effect(() => {
    const session = liveSession;
    const connection = activeConnection;
    const controller = editor;
    if (!session || !controller || !connection) return;
    const account = accountFor(connection);
    const id = session.topic.id;
    const role = roles.get(id);
    const topic = libraryFor(id)?.rawId(id) ?? id;
    if (!role || !account || offline || conflict) return;
    const current = () => !disposed && active === session && screen === 'project' &&
      sessions.get(id) === session && roles.get(id) === role && accounts.get(connection.id) === account;
    const binding = bindDiscussion({
      account, topic, role, editor: controller, session, current,
      writable: () => editable(id) && !session.topic.archived && !offline && !backupBusy &&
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
    const name = topicSummaries.find(item => item.id === id)?.name ?? '';
    const state = sessions.get(id)?.state;
    const anchor = state && getTaskAnchors(state).find(item => item.id === task);
    if (!anchor || !state) return name;
    const line = state.doc.lineAt(anchor.marker);
    const title = state.sliceDoc(anchor.marker + 3, line.to).trim();
    return title ? name + '  ' + title : name;
  }

  async function navigateTask(account: AssignmentSession, target: Destination): Promise<boolean> {
    const panel = dialog;
    const library = libraries.get(account.serviceId);
    if (account.serviceId !== (currentLibrary?.prefix ?? LOCAL_CONNECTION_ID)) {
      throw new Error($t('请先切换到该主题所属的服务。'));
    }
    const id = library?.virtualId(target.topic) ?? target.topic;
    let generation = openGeneration;
    const current = () => !disposed && generation === openGeneration && dialog === panel &&
      panelAccount === account;
    let topic = topicSummaries.find(item => item.id === id);
    if (!topic) {
      const doc = await (library ?? topics).read(id);
      if (!current()) return false;
      topic = toSummary(doc);
      upsertTopicSummary(topic);
    }
    if (!current()) return false;
    const opening = openTopic(topic, undefined, undefined, { allowArchived: true });
    generation = openGeneration;
    await opening;
    await tick();
    if (!current() || active?.topic.id !== id || !editor || !rows || rows.session !== active) return false;
    const binding = rows;
    if (!binding.ready) await binding.refresh();
    if (!current() || rows !== binding || !binding.ready || !editor) return false;
    const anchor = editor.taskAnchors.find(item => item.id === target.task);
    const item = editor.model.tasks.find(candidate => candidate.from === anchor?.from);
    if (!anchor || !item) {
      if (!panel) notify($t('无法定位原待办。'));
      return false;
    }
    setMode(taskIsArchived(editor.model, item) ? 'archive' : 'todo');
    const position = editor.taskAnchors.find(item => item.id === target.task);
    if (!position) return false;
    dialog = null;
    searchOpen = false;
    editor.focusAt(position.from);
    if (target.commentId) {
      binding.discussion.focusComment(target.task, target.commentId);
      editor.setTaskComments(target.task, true);
    }
    return true;
  }

  function offlineEvents(library: ServiceTopics): Omit<OfflineOptions, 'scope' | 'client' | 'port'> {
    const current = () => !disposed && currentLibrary === library;
    library.client.onMissingImages = (topic, missing) => {
      if (current()) warnMissingImages(library.virtualId(topic), missing);
    };
    return {
      onOffline: offline => {
        if (!current()) return;
        if (offline) offlineServices.add(library.prefix);
        else offlineServices.delete(library.prefix);
      },
      onRevoked: id => {
        if (!current()) return;
        if (id) removeTopics(new Set([library.virtualId(id)]));
        else {
          const connection = connections.find(item => item.id === library.connectionId);
          if (connection) void changeConnections({ type: 'logout', connection });
        }
      },
      onRole: (id, role) => {
        if (current()) applyRole(library.virtualId(id), role);
      },
      onConflict: (local, external) => {
        if (!current()) return;
        const id = library.virtualId(local.id);
        conflicts.set(id, { local, external });
        if (active?.topic.id === id && editor) setTopicWritable(editor.view, false);
      },
      onSaved: doc => {
        if (!current()) return;
        const id = library.virtualId(doc.id);
        const session = sessions.get(id);
        if (session) void session.saver.checkExternal();
        else if (topicSummaries.some(item => item.id === id)) upsertTopicSummary(toSummary(library.scoped(doc)));
      },
    };
  }

  function replay(library: ServiceTopics): void {
    if (library !== currentLibrary) return;
    void library.offline.syncPending().then(results => {
      if (disposed || currentLibrary !== library) return;
      if (results.some(result => result.status === 'rejected')) notify($t('部分草稿尚未同步。'));
      if (results.length) scheduleIndex();
    }).catch(error => {
      if (!disposed && currentLibrary === library) notify(errorMessage(error));
    });
  }

  function watchTopic(session: TopicSession, controller: EditorController) {
    const id = session.topic.id;
    const port = portFor(id);
    const library = port instanceof ServiceTopics ? port : undefined;
    const topic = library?.rawId(id) ?? id;
    const view = controller.view;
    const { saver } = session;
    const revision = () => Number(saver.diskSnapshot.revision);
    const current = () => !disposed && active === session && screen === 'project' && sessions.get(id) === session;
    const busy = () => switching || backupBusy || backupController?.writebackBlocked || view.composing || !!canvasSession;
    showPresence(view, [], revision());
    publishSelection(view, () => live?.publish());
    const subscription = subscribeTopic({
      client: library?.client ?? localClient,
      topic, revision,
      selection: () => current() && !busy() && !saver.hasLocalChanges && !conflicts.has(id) && revision() > 0
        ? view.state.selection.main : null,
      onDocument: async doc => {
        if (!current() || busy() || conflicts.has(id)) return;
        if (saver.hasLocalChanges && !await saver.flush()) return;
        if (current() && !busy() && revision() !== doc.revision) await saver.checkExternal();
      },
      onRole: role => {
        if (!current() || roles.get(id) === role) return;
        applyRole(id, role);
        void library?.offline.noteRole(topic, role).catch(error => { if (current()) notify(errorMessage(error)); });
      },
      onEvent: () => {
        if (!current()) return;
        if (library && (offlineServices.delete(library.prefix) || revision() < 0)) replay(library);
        activityChanged();
        void rows?.refresh();
      },
      onPresence: cursors => { if (current()) showPresence(view, cursors, revision()); },
      onRevoked: error => {
        if (!current()) return;
        if (library) void library.offline.revoke(topic, error).catch(cause => notify(errorMessage(cause)));
        else removeTopics(new Set([id]));
      },
      onError: error => {
        if (!current()) return;
        if (library && topicErrorCode(error) === 'TOPIC_NETWORK') offlineServices.add(library.prefix);
      },
    });
    live = subscription;
    return () => {
      subscription.stop();
      if (live === subscription) live = undefined;
    };
  }

  $effect(() => {
    const session = liveSession;
    const controller = editor;
    if (!session || !controller) return;
    return untrack(() => watchTopic(session, controller));
  });

  function assetsFor(id: string): CanvasAssetPort {
    const port = portFor(id);
    const path = topicResourcePath(topicsDir, id);
    if (!native) return canvasAssets;
    const assets = port instanceof ServiceTopics
      ? topicAssets(port.client, port.rawId(id), path)
      : topicAssets(localClient, id, path);
    const saver = sessions.get(id)?.saver;
    if (!saver || saver.isPersisted) return assets;
    return {
      read: assets.read,
      async put(path, bytes, mime) {
        if (!saver.isPersisted && (!await saver.flush() || !saver.isPersisted)) {
          throw new Error($t('部分草稿尚未同步。'));
        }
        return assets.put(path, bytes, mime);
      },
    };
  }

  function topicScope(id: string): string {
    return id.startsWith('r_') ? id.slice(0, id.lastIndexOf('_') + 1) : LOCAL_CONNECTION_ID;
  }

  function libraryFor(id: string): ServiceTopics | undefined {
    return libraries.get(topicScope(id));
  }

  function inCurrentService(id: string): boolean {
    return !signedOut && topicScope(id) === (currentLibrary?.prefix ?? LOCAL_CONNECTION_ID);
  }

  function portFor(id: string): TopicPort {
    if (!id.startsWith('r_')) return topics;
    const port = libraryFor(id);
    if (!port) throw disconnected();
    return port;
  }

  function connectionFor(id: string) {
    if (!id.startsWith('r_')) return localConnection;
    const key = libraryFor(id)?.connectionId;
    return connections.find(item => item.id === key);
  }

  function owner(id: string): boolean {
    return !native || roles.get(id) === 'owner';
  }

  function editable(id: string): boolean {
    return !native || canWrite(roles.get(id)) && !conflicts.has(id);
  }

  function applyRole(id: string, role: Role): void {
    if (active?.topic.id === id && !canWrite(role) && canvasSession && !canvasSession.readOnly) {
      void canvasPanel?.flush();
      closeCanvas();
    }
    roles.set(id, role);
    if (active?.topic.id === id && editor) {
      setTopicWritable(editor.view, editable(id));
      if (!canWrite(role)) void active.saver.protectChanges().catch(error => notify(errorMessage(error)));
      active.state = editor.state;
    }
  }

  async function checkRole(id: string): Promise<void> {
    if (!native) return;
    const port = portFor(id);
    const remote = connectionFor(id)?.remote;
    if (port instanceof ServiceTopics && !remote) throw disconnected();
    const raw = port instanceof ServiceTopics ? port.rawId(id) : id;
    try {
      const role = await fetchTopicRole(raw, remote);
      if (disposed || portFor(id) !== port) return;
      applyRole(id, role);
    } catch (error) {
      if (!disposed && (!remote || libraryFor(id) === port)) {
        const code = topicErrorCode(error);
        if (code === 'TOPIC_NETWORK' && port instanceof ServiceTopics && roles.has(id)) return;
        if (code === 'TOPIC_FORBIDDEN' || code === 'TOPIC_NOT_FOUND' || code === 'UNAUTHORIZED') {
          if (port instanceof ServiceTopics) await port.offline.revoke(raw, error);
          else removeTopics(new Set([id]));
        }
      }
      throw error;
    }
  }

  function removeTopics(ids: Set<string>): void {
    if (!ids.size) return;
    ++openGeneration;
    ++indexGeneration;
    if (active && ids.has(active.topic.id)) void canvasPanel?.flush();
    captureUI();
    pendingEdits = pendingEdits.filter(id => !ids.has(id));
    for (const id of ids) {
      const session = sessions.get(id);
      if (session) {
        session.saver.dispose();
        void session.saver.protectChanges().catch(error => notify(errorMessage(error)));
        sessions.delete(id);
      }
      indexCache.delete(id);
      roles.delete(id);
      conflicts.delete(id);
      delete aggregateLimits[id];
    }
    if (topicMenu && ids.has(topicMenu.topic.id)) topicMenu = null;
    if (aggregateGroupPrompt && ids.has(aggregateGroupPrompt.projectId)) aggregateGroupPrompt = null;
    if (serviceTarget && ids.has(serviceTarget.id)) {
      if (dialog === 'share' || dialog === 'migrate') dialog = null;
      serviceTarget = null;
    }
    if (recovery && ids.has(recovery.topic.id)) {
      if (dialog === 'recovery') dialog = null;
      recovery = null;
    }
    if (renameTarget && ids.has(renameTarget.id)) renameTarget = null;
    if (removeTarget && ids.has(removeTarget.id)) removeTarget = null;
    if (iconTarget && ids.has(iconTarget.id)) iconTarget = null;
    if (config.activeTopicId && ids.has(config.activeTopicId)) config.activeTopicId = null;
    topicSummaries = topicSummaries.filter(item => !ids.has(item.id));
    aggregateResults = aggregateResults.filter(item => !ids.has(item.projectId));
    results = results.filter(item => !ids.has(item.projectId));
    if (active && ids.has(active.topic.id)) {
      if (dialog === 'conflict') dialog = null;
      canvasSession = null;
      active = null;
      switching = false;
      const previous = screen;
      void openBlankDraft();
      screen = previous;
    }
    scheduleConfig();
    scheduleIndex();
  }

  async function beforeLeave(connection: ServiceConnection): Promise<void> {
    if (activeAccountId === connection.id) await flushBeforeSwitch();
  }

  function adoptConnections(next: ServiceConnection[]): void {
    for (const old of connections) {
      if (next.some(item => item.id === old.id && item.remote?.token === old.remote?.token)) continue;
      refreshes.delete(old.id);
      const account = accounts.get(old.id);
      if (account) {
        clearDiscussionDrafts(account);
        unread.delete(account.serviceId);
        accounts.delete(old.id);
      }
      for (const [prefix, library] of libraries) {
        if (library.connectionId !== old.id) continue;
        libraries.delete(prefix);
        offlineServices.delete(prefix);
        void library.close().catch(error => notify(errorMessage(error)));
      }
    }
    connections = next;
  }

  async function flushBeforeSwitch(): Promise<void> {
    captureUI();
    for (const session of sessions.values()) {
      if (!await session.saver.flush()) {
        await session.saver.protectChanges();
        if (!session.saver.isPersisted) throw new Error($t('请先处理未保存的编辑或恢复草稿。'));
      }
    }
  }

  async function publishDirectory(next: ServiceDirectory, accounts: ServiceConnection[], added?: ServiceConnection, logout = false): Promise<void> {
    const previous = currentLibrary;
    const previousAccount = activeAccountId;
    if (!logout) {
      await persistPendingLogout();
      if (next.entries.find(item => item.id === next.current)?.account !== previousAccount || added) {
        await flushBeforeSwitch();
        await persistConfig();
      }
    }
    try {
      await saveConnections(accounts, next);
    } catch (error) {
      if (!logout) throw error;
      pendingLogoutSave = true;
      agentRegistration = null;
      notify(errorMessage(error));
    }
    const library = added && await ServiceTopics.connect(added, offlineEvents, agentRegistration?.topicScopes?.[added.id]);
    if (disposed) return;
    adoptConnections(accounts);
    if (library) libraries.set(library.prefix, library);
    directory = next;
    if (previous === currentLibrary && previousAccount === activeAccountId) return;
    if (previous) {
      refreshes.delete(previous.connectionId);
      previous.offline.pause();
    }
    projectFilter = '';
    query = '';
    pendingResume = undefined;
    remoteProbeTicket = undefined;
    signedOutUnreachable = false;
    remoteTopicUnavailable = null;
    retryingRemote = false;
    const ids = new Set([...sessions.keys(), ...topicSummaries.map(item => item.id)]);
    if (active) ids.add(active.topic.id);
    const wasOpen = sidebar;
    removeTopics(ids);
    if (signedOut) {
      editor?.destroy();
      editor = undefined;
      screen = 'project';
      if (isRemoteService) void probeSignedOutService(currentService, false);
    } else if (!active && screen === 'project') {
      await openBlankDraft();
    }
    sidebar = wasOpen;
    if (signedOut) return;
    const resumeId = config.lastTopicByScope?.[currentLibrary?.prefix ?? LOCAL_CONNECTION_ID];
    if (currentLibrary && selectedConnection) {
      resumeRemoteTopic(selectedConnection, resumeId);
    } else {
      const generation = openGeneration;
      try {
        const listed = await topics.list();
        if (disposed || currentLibrary || signedOut) return;
        for (const topic of listed) upsertTopicSummary(topic);
        scheduleIndex();
        if (resumeId && generation === openGeneration) pendingResume = { id: resumeId, generation };
      } catch (error) { notify(errorMessage(error)); }
    }
  }

  function queueServiceOperation(action: () => Promise<void>): Promise<void> {
    const result = serviceOperations.then(async () => {
      if (!disposed) await action();
    });
    serviceOperations = result.catch(() => {});
    return result;
  }

  async function saveConnections(next: ServiceConnection[], selection: ServiceDirectory): Promise<void> {
    try {
      const state = await vault?.write(next, selection);
      if (!state || typeof state.serviceId !== 'string' || typeof state.enabled !== 'boolean') throw new Error();
      if (!disposed) agentRegistration = state;
    } catch {
      throw new Error($t('连接未能保存到此设备。'));
    }
    pendingLogoutSave = false;
  }

  async function persistPendingLogout(): Promise<void> {
    if (pendingLogoutSave) await saveConnections(connections, directory);
  }

  function useConnection(connection: ServiceConnection): Promise<void> {
    return queueServiceOperation(async () => {
      if (activeAccountId === connection.id || !belongsTo(connection, currentService)) return;
      if (!services.some(item => item.id === connection.id && item.remote?.token === connection.remote?.token)) return;
      initialInvite = undefined;
      await publishDirectory(selectService(directory, { ...currentService, account: connection.id }), connections);
    });
  }

  function useService(entry: ServiceEntry, invite?: string): Promise<void> {
    return queueServiceOperation(async () => {
      const old = directory.entries.find(item => item.id === entry.id);
      const existing = directory.entries.find(item => sameEndpoint(item, entry));
      if (existing && existing.id !== entry.id && !existing.id.startsWith('legacy:')) {
        throw new Error($t('无法切换服务。'));
      }
      let accounts = connections;
      if (old && !sameEndpoint(old, entry)) {
        accounts = connections.filter(item => !belongsTo(item, old));
      }
      const selected = { ...entry, account: existing?.account };
      await publishDirectory(selectService(directory, selected), accounts);
      initialInvite = invite;
      if (signedOut || invite) settingsPanel?.openAccount();
    });
  }

  function renameService(entry: ServiceEntry, label: string): Promise<void> {
    return queueServiceOperation(async () => {
      const target = directory.entries.find(item => item.id === entry.id && sameEndpoint(item, entry));
      if (!target || target.label === label) return;
      const entries = directory.entries.map(item => item === target ? { ...item, label } : item);
      await publishDirectory({ ...directory, entries }, connections);
    });
  }

  function removeService(entry: ServiceEntry): Promise<void> {
    return queueServiceOperation(async () => {
      if (entry.id === LOCAL_CONNECTION_ID || !directory.entries.some(item => item.id === entry.id && sameEndpoint(item, entry))) return;
      const next = {
        current: directory.current === entry.id ? LOCAL_CONNECTION_ID : directory.current,
        entries: directory.entries.filter(item => item.id !== entry.id),
      };
      await publishDirectory(next, connections.filter(item => !belongsTo(item, entry)));
      initialInvite = undefined;
    });
  }

  function setAgentRegistration(serviceId: string, enabled: boolean): Promise<void> {
    return queueServiceOperation(async () => {
      await persistPendingLogout();
      if (activeAccountId !== serviceId || !selectedConnection) return;
      try {
        const state = await invoke<RegistrationSetting>('set_agent_registration', { serviceId, enabled });
        if (state?.serviceId !== serviceId || state.enabled !== enabled) throw new Error();
        if (!disposed) agentRegistration = state;
      } catch {
        throw new Error($t('无法保存 Agent 自动注册设置。'));
      }
    });
  }

  function changeConnections(change: ConnectionChange): Promise<void> {
    return queueServiceOperation(async () => {
      const next = applyConnectionChange(connections, change);
      if (next === connections) return;
      if (change.type === 'sign-in') {
        if (!belongsTo(change.connection, currentService)) throw disconnected();
        const selected = selectService(directory, { ...currentService, account: change.connection.id });
        await publishDirectory(selected, next, change.connection);
        initialInvite = undefined;
        return;
      }
      const updated = restoreDirectory(directory, next, activeAccountId);
      await publishDirectory(updated, next, undefined, change.type === 'logout');
      if (signedOut && !settingsDialog) openDialog('profile');
    });
  }

  async function removeRevokedSessions(profileId: string): Promise<void> {
    const session = connections.find(item => item.profile.id === profileId && belongsTo(item, currentService));
    if (session) await changeConnections({ type: 'logout', connection: session });
  }

  async function identifyLegacyService(entry: ServiceEntry): Promise<void> {
    const info = await describeService(entry);
    await queueServiceOperation(async () => {
      if (currentService !== entry || directory.entries.some(item => item.id === info.serviceId)) return;
      if (entry.certificate !== info.verifiedCertificate) return;
      const next = selectService(directory, { ...entry, id: info.serviceId });
      await publishDirectory(next, connections);
    });
  }

  async function refreshService(connection: ServiceConnection): Promise<void> {
    const library = currentLibrary;
    if (connection.kind !== 'remote' || disposed || library?.connectionId !== connection.id) return;
    const key = connection.id;
    const ticket = Symbol();
    refreshes.set(key, ticket);
    const current = () => !disposed && library === currentLibrary && refreshes.get(key) === ticket &&
      connections.some(item => item.id === key && item.remote?.token === connection.remote.token);
    try {
      if (connection.sessionExpires * 1000 <= Date.now()) throw disconnected();
      const known = new Set(topicSummaries.filter(item => item.revision !== 0).map(item => item.id));
      const summaries = await library.list();
      if (!current()) return;
      const visible = new Set(summaries.map(item => item.id));
      for (const id of visible) known.delete(id);
      removeTopics(known);
      for (const summary of summaries) {
        const session = sessions.get(summary.id);
        if (!session) upsertTopicSummary(summary);
        else void session.saver.checkExternal();
      }
      if (active && visible.has(active.topic.id)) await checkRole(active.topic.id);
      if (!offlineServices.has(library.prefix)) replay(library);
      scheduleIndex();
      if (current() && currentService.id.startsWith('legacy:') && !offlineServices.has(library.prefix)) {
        void identifyLegacyService(currentService).catch(error => {
          if (current() && topicErrorCode(error) !== 'TOPIC_NETWORK') notify(errorMessage(error));
        });
      }
    } catch (error) {
      if (!current()) return;
      if (topicErrorCode(error) === 'UNAUTHORIZED') {
        await changeConnections({ type: 'logout', connection });
      }
      throw error;
    } finally {
      if (refreshes.get(key) === ticket) refreshes.delete(key);
    }
  }

  async function restoreConnections(): Promise<void> {
    if (!vault) return;
    let list: ServiceConnection[] = [];
    let saved: ServiceDirectory | null = null;
    let topicScopes: Record<string, string> = {};
    try {
      list = await vault.read();
      ({ directory: saved, topicScopes } = await vault.readDirectory());
    } catch {
      if (list.length) throw new Error($t('无法读取当前服务。'));
      if (!disposed) notify($t('无法读取已保存的连接，本次更改仅在当前窗口有效。'));
    }
    if (disposed) return;
    try {
      agentRegistration = await invoke<RegistrationSetting>('read_agent_registration');
    } catch {
      notify(desktop ? $t('无法读取 Agent 自动注册设置。') : $t('无法读取当前服务。'));
    }
    const restored = restoreDirectory(saved, list, agentRegistration?.serviceId ?? LOCAL_CONNECTION_ID);
    connections = list.filter(item => item.kind === 'remote' && item.sessionExpires * 1000 > Date.now());
    directory = restoreDirectory(restored, connections, LOCAL_CONNECTION_ID);
    for (const connection of connections) {
      const library = await ServiceTopics.connect(connection, offlineEvents, topicScopes[connection.id]);
      if (disposed) return;
      if (libraries.has(library.prefix)) throw new Error($t('无法读取当前服务。'));
      libraries.set(library.prefix, library);
    }
    if (connections.length !== list.length) notify($t('请重新登录。'));
    if (agentRegistration && (connections.length !== list.length || (!saved && list.length))) {
      try { await saveConnections(connections, directory); }
      catch (error) { if (!disposed) notify(errorMessage(error)); }
    }
    vaultLoaded = true;
  }

  function resumeRemoteTopic(connection: ServiceConnection, resumeId?: string) {
    const generation = openGeneration;
    void refreshService(connection).then(() => {
      if (!disposed && resumeId && generation === openGeneration) pendingResume = { id: resumeId, generation };
    }).catch(error => { if (!disposed) notify(errorMessage(error)); });
  }

  async function probeSignedOutService(entry: ServiceEntry, openProfileOnReachable: boolean): Promise<boolean> {
    if (!native || entry.id === LOCAL_CONNECTION_ID) return true;
    const ticket = Symbol();
    remoteProbeTicket = ticket;
    const current = () => !disposed && remoteProbeTicket === ticket && currentService.id === entry.id
      && sameEndpoint(currentService, entry) && signedOut;
    try {
      await describeService(entry);
      if (!current()) return false;
      signedOutUnreachable = false;
      if (openProfileOnReachable && !dialog) openDialog('profile');
      return true;
    } catch (error) {
      if (!current()) return false;
      if (topicErrorCode(error) === 'TOPIC_NETWORK') signedOutUnreachable = true;
      return false;
    }
  }

  function openServiceSettings(): void {
    openDialog('settings');
    settingsTarget = 'services';
  }

  async function retryRemoteService(): Promise<void> {
    if (retryingRemote || !native || !isRemoteService) return;
    const entry = currentService;
    const connection = selectedConnection;
    const library = currentLibrary;
    const targetTopic = remoteTopicUnavailable;
    retryingRemote = true;
    try {
      if (signedOut) {
        await probeSignedOutService(entry, true);
        return;
      }
      if (!connection || !library) return;
      await refreshService(connection);
      if (disposed || currentLibrary !== library || offlineServices.has(library.prefix)) return;
      if (targetTopic && topicSummaries.some(item => item.id === targetTopic.id)) {
        remoteTopicUnavailable = null;
        await openTopic(targetTopic);
      } else if (screen === 'project' && !hasCachedActiveTopic) {
        remoteTopicUnavailable = null;
        const resumeId = config.lastTopicByScope?.[library.prefix];
        const candidate = availableTopics.find(item => item.id === resumeId);
        if (candidate) await openTopic(candidate, undefined, undefined, { resume: true });
        else await openBlankDraft();
      } else if (screen === 'all') {
        remoteTopicUnavailable = null;
        void updateIndex();
      } else {
        remoteTopicUnavailable = null;
      }
    } catch (error) {
      if (!disposed && topicErrorCode(error) !== 'TOPIC_NETWORK') notify(errorMessage(error));
    } finally {
      retryingRemote = false;
    }
  }

  $effect(() => {
    const pending = pendingResume;
    if (!pending || dialog) return;
    pendingResume = undefined;
    if (pending.generation !== openGeneration || !resumeAllowed()) return;
    const topic = availableTopics.find(item => item.id === pending.id);
    if (topic) untrack(() => void openTopic(topic, undefined, undefined, { resume: true }));
  });

  function resumeAllowed(): boolean {
    return !!active && !active.saver.isPersisted && !active.saver.hasLocalChanges &&
      !editor?.view.composing && !dialog && !searchOpen && !canvasSession && !menuOpen && !topicMenu && screen === 'project';
  }

  function toSummary(doc: TopicDocument | TopicSummary): TopicSummary {
    const summary: TopicSummary = { id: doc.id, name: doc.name, archived: doc.archived, revision: doc.revision, updateOrder: doc.updateOrder };
    if (doc.icon !== undefined) summary.icon = doc.icon;
    return summary;
  }

  function upsertTopicSummary(summary: TopicSummary): void {
    if (disposed || !inCurrentService(summary.id)) return;
    const index = topicSummaries.findIndex(item => item.id === summary.id);
    if (index >= 0) {
      topicSummaries = topicSummaries.map((item, at) => at === index ? summary : item);
    } else {
      topicSummaries = [...topicSummaries, summary];
    }
    const session = sessions.get(summary.id);
    if (session) session.topic = summary;
    if (active?.topic.id === summary.id) { active.topic = summary; version += 1; }
  }

  function runWithTopicLock<T>(topicId: string, operation: () => Promise<T>): Promise<T> {
    const previous = topicLocks.get(topicId) ?? Promise.resolve();
    const next = previous.catch(() => {}).then(operation);
    const tail = next.then(() => undefined, () => undefined);
    topicLocks.set(topicId, tail);
    void tail.finally(() => { if (topicLocks.get(topicId) === tail) topicLocks.delete(topicId); });
    return next;
  }

  function textOutsideRanges(text: string, ranges: readonly { from: number; to: number }[]): string {
    let result = '';
    let position = 0;
    for (const range of [...ranges].sort((left, right) => left.from - right.from || left.to - right.to)) {
      if (range.to <= position) continue;
      if (range.from > position) result += text.slice(position, range.from);
      position = range.to;
    }
    return result + text.slice(position);
  }

  function complementRanges(ranges: readonly { from: number; to: number }[], length: number): { from: number; to: number }[] {
    const hidden: { from: number; to: number }[] = [];
    let position = 0;
    for (const range of ranges) {
      if (position < range.from) hidden.push({ from: position, to: range.from });
      position = Math.max(position, range.to);
    }
    if (position < length) hidden.push({ from: position, to: length });
    return hidden;
  }

  const characterCount = $derived(countWords(pageText));
  const counts = $derived.by(() => {
    void version;
    if (!active) return { todo: 0, archive: 0 };
    const model = getDocumentModel(active.state);
    const archived = model.tasks.filter(item => taskIsArchived(model, item)).length;
    return { todo: model.tasks.length - archived, archive: archived };
  });
  const outlineVisible = $derived(sidebarView === 'outline' && screen === 'project' && !!active && !showServiceUnreachable);
  const outlineItems = $derived.by(() => {
    void version;
    if (!active || !editor) return [];
    const model = editor.model;
    return outlineEntries(model, previewMode, getHiddenRanges(model, mode));
  });

  $effect(() => {
    if (screen !== 'project' || !active || reducedMotion || selectedTheme.monochrome) return;
    void mode;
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
    void sortByUpdate;
    if (ready) scheduleConfig();
  });
  $effect(() => { void query; void includeArchived; void tasksOnly; if (ready && (searchOpen || screen === 'all')) scheduleIndex(); });
  $effect(() => {
    if (!configReady) return;
    document.documentElement.dataset.canvasPreview = config.preferences.canvasPreview ?? 'compact';
    void tick().then(() => editor?.view.requestMeasure());
    if (ready) scheduleConfig();
  });
  $effect(() => {
    if (!configReady) return;
    const enabled = config.preferences.headingAdd ?? false;
    editor?.setHeadingAddEnabled(enabled);
    if (ready) scheduleConfig();
  });

  $effect(() => {
    if (!active) return;
    const view = editor?.view;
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
    void version;
    void mode;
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
    if (sortByUpdate || !event.dataTransfer) return;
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
    const next = reorderTopics(availableTopics, config.pinnedTopicIds, config.topicOrder, sourceId, target.id, target.after);
    if (!next) return;
    config.pinnedTopicIds = next.pinnedTopicIds;
    config.topicOrder = next.topicOrder;
    scheduleConfig();
  }

  function warnMissingImages(topic: string, missing: string[]): void {
    if (active?.topic.id === topic) {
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
    captureUI(); clearTimeout(configTimer);
    await captureWindowPlacement();
    const saved = await Promise.all([...sessions.values()].map(session => session.saver.flush()));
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

  /** 桌面 WebView 不依赖浏览器下载行为，必须经系统对话框与文件端口保存；取消不写入，失败保留错误反馈。 */
  async function exportThemeTemplate(): Promise<void> {
    if (themeExportBusy) return;
    themeExportBusy = true;
    const template = { ...selectedTheme, id: `custom-${selectedTheme.id}`.slice(0, 64), name: $t("{name}（自制）", { name: selectedTheme.name }).slice(0, 80) };
    try {
      const text = JSON.stringify(template, null, 2);
      if (mobile && native) { await (files as import('./lib/files/android').AndroidFilePort).exportText(text, `${template.id}.json`); return; }
      if (desktop) {
        const { save } = await import('@tauri-apps/plugin-dialog');
        const path = await save({ title: $t("保存主题模板"), defaultPath: `${template.id}.json`, filters: [{ name: $t("JSON 主题"), extensions: ['json'] }] });
        if (!path) return;
        await files.create(path, text);
        notify($t("主题模板已保存"));
        return;
      }
      const url = URL.createObjectURL(new Blob([text], { type: 'application/json;charset=utf-8' }));
      const anchor = document.createElement('a'); anchor.href = url; anchor.download = `${template.id}.json`;
      document.body.append(anchor);
      try { anchor.click(); }
      finally { anchor.remove(); setTimeout(() => URL.revokeObjectURL(url), 1000); }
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
      await Promise.all(topicLocks.values());
      captureUI();
      const saved = await Promise.all([...sessions.values()].map(session => session.saver.flush()));
      return saved.every(Boolean);
    },
    flushConfig: () => { clearTimeout(configTimer); return persistConfig(); },
    freezeAndReload: () => {
      clearTimeout(searchTimer); clearTimeout(configTimer);
      ++openGeneration; ++indexGeneration;
      updater?.dispose();
      for (const session of sessions.values()) session.saver.dispose();
      sessions.clear();
      live?.stop();
      currentLibrary?.offline.pause();
      rows?.destroy();
      editor?.destroy(); editor = undefined; active = null;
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
    captureUI();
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

  function captureUI(): void {
    if (!active || !editor || switching) return;
    active.state = editor.state;
    active.ui = editor.getUIState();
    if (active.saver.isPersisted || active.saver.hasLocalChanges) {
      if (!active.topic.archived) {
        config.lastTopicByScope ??= {};
        config.lastTopicByScope[topicScope(active.topic.id)] = active.topic.id;
      }
      config.projectViews[active.topic.id] = active.topic.id.startsWith('r_')
        ? remoteView(active.ui, getDocumentModel(active.state), getTaskAnchors(active.state), active.topic.revision, false)
        : active.ui;
    }
  }

  function discardUntouchedDraft(): void {
    if (!active || active.saver.isPersisted || active.saver.hasLocalChanges) return;
    active.saver.dispose();
    sessions.delete(active.topic.id);
    roles.delete(active.topic.id);
    active = null;
  }

  function ensureEditor(text: string, mode: ViewMode, taskAnchors: readonly TaskAnchor[], ui: ProjectView, resourcePath: string): void {
    resourceDocumentPath = resourcePath;
    if (!editor) {
      editor = new EditorController(editorHost, {
        text,
        mode,
        taskAnchors,
        onChange: documentChanged,
        onUIChange: editorUIChanged,
        onStatus: message => notify(message, message.includes($t("可撤销"))),
        resolveResource: url => resolveResource(resourceTopicId, resourceDocumentPath, url),
        openLink: openDocumentLink,
        openCanvas,
        resolveCanvasImage: async asset => {
          const path = resourceDocumentPath;
          const bytes = await assetsFor(resourceTopicId).read(path, asset);
          return new Blob([bytes as BlobPart], { type: asset.mimeType });
        },
        headingAddEnabled: config.preferences.headingAdd ?? false,
        nativeSelection: mobile,
      });
    } else {
      editor.restoreState(editor.createState(text, mode, taskAnchors));
    }
    setTopicWritable(editor.view, editable(resourceTopicId));
    editor.setUIState(ui);
  }

  function documentChanged(): void {
    if (backupBusy || backupController?.writebackBlocked) return;
    if (switching || !active || !editor || !editable(active.topic.id)) return;
    active.state = editor.state;
    active.ui = editor.getUIState();
    if (!active.saver.isPersisted && active.saver.hasLocalChanges) {
      sessions.set(active.topic.id, active);
      if (!topicSummaries.some(item => item.id === active!.topic.id)) {
        topicSummaries = [...topicSummaries, active.topic];
      }
      config.activeTopicId = active.topic.id;
    }
    active.saver.changed();
    version += 1;
    scheduleConfig();
    if (searchOpen || screen === 'all') scheduleIndex();
  }

  function openCanvas(session: CanvasSession): void {
    if (canvasSession) return;
    menuOpen = false; searchOpen = false; topicMenu = null; crumbMenu = null;
    canvasSession = session;
  }
  function closeCanvas(): void {
    const previous = canvasSession;
    canvasSession = null;
    void tick().then(() => {
      previous?.close();
      if (active && active.resourcePath === resourceDocumentPath) void active.saver.checkExternal();
    });
  }
  $effect(() => { canvasPanel?.setLocked(updateInstalling || canvasClosing || backupBusy); });

  function editorUIChanged(): void {
    if (switching || !active || !editor) return;
    captureUI(); scheduleConfig();
  }
  function remoteView(ui: ProjectView, model: DocumentModel, anchors: readonly TaskAnchor[], revision: number, restore: boolean): ProjectView {
    if (!ui.folded.length && !ui.expandedCompletedGroups?.length) return ui;
    const ids = new Map(anchors.map(anchor => [anchor.from, anchor.id]));
    const keys = new Map<string, string>();
    for (const item of model.items) {
      const key = foldKey(model, item);
      if (!key) continue;
      const reference = ids.get(item.from) ?? `${revision}:${item.from}`;
      if (restore) keys.set(reference, key);
      else keys.set(key, reference);
    }
    const map = (key: string) => keys.get(key) ?? [];
    return { ...ui, folded: ui.folded.flatMap(map), expandedCompletedGroups: ui.expandedCompletedGroups?.flatMap(map) };
  }

  function freshUI(doc: TopicDocument): ProjectView {
    const ui = config.projectViews[doc.id];
    if (!ui) return { mode: 'todo', cursor: 0, scrollTop: 0, folded: [] };
    if (!doc.id.startsWith('r_') || !ui.folded.length && !ui.expandedCompletedGroups?.length) return ui;
    return remoteView(ui, parseDocument(doc.text), doc.anchors, doc.revision, true);
  }

  function resolveLocationUI(session: TopicSession, targetMode?: ViewMode, position?: number): ProjectView {
    if (!targetMode) return session.ui;
    if (targetMode === 'archive' && position !== undefined) {
      const hidden = getHiddenRanges(getDocumentModel(session.state), 'archive');
      if (hidden.some(range => position >= range.from && position < range.to)) {
        return { ...session.ui, mode: 'source', sourceView: 'archive' };
      }
    }
    return { ...session.ui, mode: targetMode };
  }

  async function openBlankDraft(): Promise<void> {
    if (signedOut) {
      if (!signedOutUnreachable && !settingsDialog) openDialog('profile');
      return;
    }
    if (compact) sidebar = false;
    if (topicActionBusy && active) return;
    ++openGeneration;
    remoteTopicUnavailable = null;
    menuOpen = false; topicMenu = null; crumbMenu = null; searchOpen = false; toast = null; fatal = ''; screen = 'project';
    if (active && !active.saver.isPersisted && !active.saver.hasLocalChanges) {
      await tick();
      if (!showServiceUnreachable) editor?.view.focus();
      return;
    }
    const generation = openGeneration;
    captureUI();
    discardUntouchedDraft();
    const rawId = crypto.randomUUID();
    const id = currentLibrary?.virtualId(rawId) ?? rawId;
    const resourcePath = topicResourcePath(topicsDir, id);
    const ui: ProjectView = { mode: 'todo', cursor: 0, scrollTop: 0, folded: [] };
    const summary: TopicSummary = { id, name: $t('未命名主题'), archived: false, revision: 0 };
    switching = true;
    roles.set(id, 'owner');
    resourceTopicId = id;
    ensureEditor('', 'todo', [], ui, resourcePath);
    if (generation !== openGeneration) { switching = false; return; }
    const current: TopicSession = {
      topic: summary,
      resourcePath,
      state: editor!.state,
      ui,
      status: { kind: 'saved', message: $t("所有更改已保存") },
      saver: undefined as unknown as SaveCoordinator,
    };
    current.saver = createTopicSaver(current, { path: resourcePath, text: '', anchors: [], revision: '0' }, false, false);
    active = current;
    switching = false;
    version += 1;
    await tick();
    if (generation === openGeneration && !showServiceUnreachable) editor?.view.focus();
  }

  function createTopicSaver(
    current: TopicSession,
    snapshot: PersistedSnapshot,
    persisted: boolean,
    preserveRecovery: boolean,
  ): SaveCoordinator {
    return new SaveCoordinator({
      topic: {
        topics: portFor(current.topic.id),
        id: current.topic.id,
        name: () => current.topic.name,
        icon: () => current.topic.icon,
        recoveryPath: current.resourcePath,
        recovery: files,
        persisted,
        onCreated: doc => {
          upsertTopicSummary(toSummary(doc));
          if (!doc.archived && active?.topic.id === doc.id) {
            config.activeTopicId = doc.id;
            scheduleConfig();
          }
          version += 1;
        },
        onSaved: doc => {
          const anchors = current.saver.diskSnapshot.anchors ?? [];
          if (rows?.session === current && (anchors.length !== doc.anchors.length ||
            anchors.some((anchor, index) => anchor.id !== doc.anchors[index].id || anchor.parentId !== doc.anchors[index].parentId))) {
            void rows.refresh();
          }
          upsertTopicSummary(toSummary(doc));
          indexCache.delete(doc.id);
          version += 1;
        },
        onUpdated: updated => {
          upsertTopicSummary(updated);
          version += 1;
        },
      },
      snapshot,
      getSnapshot: () => {
        const state = current.state;
        return { text: state.doc.toString(), anchors: getTaskAnchors(state) };
      },
      preserveRecovery,
      canReload: () => !backupBusy && !backupController?.writebackBlocked
        && (active?.topic.id !== current.topic.id || !editor?.view.composing && !canvasSession),
      reload: (text, reason, anchors) => {
        if (!editor || disposed) return false;
        if (active === current) {
          switching = true;
          try {
            if (native && anchors && reason === 'external') {
              if (!applyRemoteDocument(editor.view, { text, anchors }, () => !canvasSession)) return false;
            } else editor.setText(text, true, anchors);
            setTopicWritable(editor.view, editable(current.topic.id));
            if (rows?.session === current) rows.rebind();
            current.state = editor.state;
          } finally {
            switching = false;
          }
          if (rows?.session === current) void rows.refresh();
          else if (reason === 'external' && editable(current.topic.id) && !current.saver.hasProtectedRecovery) editor.normalizeArchive();
        } else {
          current.state = editor.createState(text, current.ui.mode, anchors);
        }
        indexCache.delete(current.topic.id);
        version += 1;
        scheduleIndex();
        return true;
      },
      onStatus: status => {
        current.status = status;
        version += 1;
        const id = current.topic.id;
        if (sessions.get(id) !== current) return;
        if (status.kind === 'dirty') {
          if (pendingEdits[0] !== id) pendingEdits = [id, ...pendingEdits.filter(item => item !== id)];
        } else if (status.kind !== 'saving' && pendingEdits.includes(id)) {
          pendingEdits = pendingEdits.filter(item => item !== id);
        }
      },
    });
  }

  async function openTopic(topic: TopicSummary, position?: number, targetMode?: ViewMode, options?: { allowArchived?: boolean; resume?: boolean }): Promise<void> {
    if (signedOut) return;
    if (compact && !options?.resume) sidebar = false;
    if (!inCurrentService(topic.id) || (topic.archived && !options?.allowArchived) || topicActionBusy) return;
    if (backupBusy || backupController?.writebackBlocked) return;
    const generation = ++openGeneration;
    captureUI();
    remoteTopicUnavailable = null;
    screen = 'project'; fatal = ''; menuOpen = false; toast = null;
    try {
      const session = await runWithTopicLock(topic.id, async () => {
        if (generation !== openGeneration) return null;
        const existing = sessions.get(topic.id);
        if (native && (!libraryFor(topic.id) || existing)) await checkRole(topic.id);
        if (generation !== openGeneration) return null;
        if (existing) {
          if (native) await existing.saver.checkExternal();
          return existing;
        }
        const doc = await portFor(topic.id).read(topic.id);
        if (generation !== openGeneration) return null;
        upsertTopicSummary(toSummary(doc));
        return buildSession(doc, generation, options?.resume);
      });
      if (!session) return;
      if (generation !== openGeneration) { switching = false; return; }
      discardUntouchedDraft();
      switching = true; active = session;
      if (!session.topic.archived) {
        config.activeTopicId = session.topic.id;
      }
      resourceTopicId = topic.id;
      resourceDocumentPath = session.resourcePath;
      editor!.restoreState(session.state, resolveLocationUI(session, targetMode, position));
      setTopicWritable(editor!.view, editable(topic.id));
      if (rows?.session === session) rows.rebind();
      switching = false;
      version += 1; scheduleConfig();
      if (position !== undefined) {
        searchOpen = false;
        await tick();
        if (generation !== openGeneration) return;
        editor!.focusAt(position);
      }
      // 手机端切换主题不主动聚焦编辑器：软键盘会在切换瞬间弹出，遮住刚打开的正文。
      else if (!mobile) editor!.view.focus();
      if (generation !== openGeneration) return;
      if (editable(topic.id) && !session.saver.hasProtectedRecovery) editor!.normalizeArchive();
      captureUI(); version += 1;
    } catch (error) {
      if (generation !== openGeneration) return;
      switching = false;
      if (isRemoteService && topicErrorCode(error) === 'TOPIC_NETWORK') {
        remoteTopicUnavailable = topic;
        return;
      }
      fatal = errorMessage(error);
    }
  }

  async function buildSession(doc: TopicDocument, generation: number, resume = false): Promise<TopicSession | null> {
    const resourcePath = topicResourcePath(topicsDir, doc.id);
    let draft: RecoveryDraft | null = null;
    let recoveryWarning = '';
    try { draft = await files.loadRecovery(resourcePath); }
    catch (error) { recoveryWarning = $t("恢复草稿无法读取：{error}", { error: errorMessage(error) }); }
    if (generation !== openGeneration || backupBusy || backupController?.writebackBlocked) return null;
    if (resume && !resumeAllowed()) return null;
    captureUI();
    discardUntouchedDraft();
    const ui = freshUI(doc);
    switching = true;
    resourceTopicId = doc.id;
    ensureEditor(doc.text, ui.mode, doc.anchors, ui, resourcePath);
    const baseline: PersistedSnapshot = {
      path: resourcePath,
      text: doc.text,
      anchors: doc.anchors,
      revision: String(doc.revision),
    };
    const draftDiffers = recoveryDraftDiffers(draft, baseline);
    const current: TopicSession = {
      topic: toSummary(doc),
      resourcePath,
      state: editor!.state,
      ui,
      recoveryWarning,
      status: { kind: 'saved', message: $t("所有更改已保存") },
      saver: undefined as unknown as SaveCoordinator,
    };
    current.saver = createTopicSaver(current, baseline, true, !!recoveryWarning || draftDiffers);
    sessions.set(doc.id, current);
    if (draft && draftDiffers) {
      recovery = { topic: current.topic, disk: baseline, text: draft.text, anchors: draft.anchors };
      dialog = 'recovery';
    }
    return current;
  }

  async function updateTopicMetadata(
    topicId: string,
    patch: { name: string; icon?: string | null; archived: boolean },
  ): Promise<TopicSummary> {
    if (!editable(topicId)) throw disconnected();
    const session = sessions.get(topicId);
    if (session) {
      return session.saver.updateMetadata(patch);
    }
    return runWithTopicLock(topicId, async () => {
      const liveSession = sessions.get(topicId);
      if (liveSession) return liveSession.saver.updateMetadata(patch);
      const current = topicSummaries.find(item => item.id === topicId);
      const expectedRevision = current?.revision ?? (await portFor(topicId).read(topicId)).revision;
      const updated = await portFor(topicId).update({
        id: topicId,
        expectedRevision,
        name: patch.name,
        icon: patch.icon ?? null,
        archived: patch.archived,
      });
      upsertTopicSummary(updated);
      return updated;
    });
  }

  function setMode(next: ViewMode): void {
    if (!active || !editor) return;
    editor.setMode(next, writable && !active.saver.hasProtectedRecovery); captureUI(); version += 1; scheduleConfig();
  }
  function toggleSource(): void {
    if (!active || !editor) return;
    editor.toggleSource(writable && !active.saver.hasProtectedRecovery);
    captureUI(); version += 1; scheduleConfig();
  }
  function showList(next: 'all' | 'assignments'): void {
    ++openGeneration;
    if (compact) sidebar = false;
    captureUI();
    discardUntouchedDraft();
    screen = next;
    query = ''; searchOpen = false; toast = null; aggregateGroupPrompt = null;
    if (next === 'all') void updateIndex();
  }

  /** Svelte 只管理挂载点；内容由正文共享渲染器生成，更新时整体替换只读 DOM。 */
  function resolveResource(id: string, path: string, url: string): string {
    if (id.startsWith('r_')) return /^(https?:|data:|#)/i.test(url) ? url : '';
    return native ? resolveDocumentResource(path, url, convertFileSrc) : url;
  }

  function taskTitle(node: HTMLElement, result: AggregateResult): { update: (next: AggregateResult) => void } {
    const update = (next: AggregateResult): void => {
      node.replaceChildren(renderTaskTitle(next.model, next.item, {
        resolveResource: url => next.projectId.startsWith('r_') ? resolveResource(next.projectId, next.path, url) : resolveDocumentResource(next.path, url, path => native ? convertFileSrc(path) : path),
      }));
    };
    update(result);
    return { update };
  }

  interface AggregateGuide { level: number; continues: boolean; drop: boolean }
  function aggregateGuides(rows: AggregateResult[], index: number): AggregateGuide[] {
    const result = rows[index];
    const chain = result.sectionChain;
    const continuesBelow = (within: number): boolean => rows.some((row, at) => at > index && row.from < within);
    const continuesHeading = (from: number): boolean => rows.some((row, at) => at > index && row.sectionChain.some(heading => heading.from === from));
    const guides: AggregateGuide[] = chain.map((heading, level) => ({ level, continues: continuesHeading(heading.from), drop: false }));
    const base = Math.max(chain.length, 1);
    for (let level = 1; level <= result.depth; level++) guides.push({ level: base + level - 1, continues: continuesBelow(result.ancestorTos[level - 1]), drop: false });
    if (continuesBelow(result.item.to)) guides.push({ level: base + result.depth, continues: true, drop: true });
    return guides;
  }
  function aggregateHeadings(rows: AggregateResult[], index: number): (AggregateResult['sectionChain'][number] & { depth: number })[] {
    const chain = rows[index].sectionChain;
    const previous = index > 0 ? rows[index - 1].sectionChain : [];
    let shared = 0;
    while (shared < chain.length && shared < previous.length && chain[shared].from === previous[shared].from) shared++;
    return chain.slice(shared).map((heading, offset) => ({ ...heading, depth: shared + offset }));
  }
  function aggregateDepth(result: AggregateResult): number {
    return Math.max(result.sectionChain.length - 1, 0) + result.depth;
  }

  async function lockedTasks(id: string, anchors: readonly TaskAnchor[]): Promise<Set<string>> {
    const locked = new Set<string>();
    if (!native || !anchors.length || !editable(id)) return locked;
    const port = portFor(id);
    const library = port instanceof ServiceTopics ? port : undefined;
    const client = library?.client ?? localClient;
    try {
      const activity = await client.rpc<TaskActivity[]>('task_activity', { topic: library?.rawId(id) ?? id });
      const roots = new Set(activity.filter(item => item.assignment && item.assignment.state !== 'pending').map(item => item.task));
      const parents = new Map(anchors.map(anchor => [anchor.id, anchor.parentId]));
      for (const anchor of anchors) {
        if (!roots.has(anchor.id) && !(anchor.parentId && roots.has(anchor.parentId))) continue;
        roots.add(anchor.id);
        let task: string | null | undefined = anchor.id;
        while (task && !locked.has(task)) {
          locked.add(task);
          task = parents.get(task);
        }
      }
      return locked;
    } catch (error) {
      if (library && libraryFor(id) !== library) return new Set(anchors.map(anchor => anchor.id));
      discussionFailure(id, error);
      return new Set(anchors.map(anchor => anchor.id));
    }
  }

  async function toggleAggregateTask(result: AggregateResult, group = false): Promise<void> {
    const topicId = result.projectId;
    if (result.locked || !editable(topicId) || backupBusy || backupController?.writebackBlocked || aggregateBusyTopics.has(topicId)) return;
    aggregateBusyTopics.add(topicId);
    aggregateGroupPrompt = null;
    try {
      let completed = false;
      await runWithTopicLock(topicId, async () => {
        const port = portFor(topicId);
        if (native) await checkRole(topicId);
        if (!editable(topicId) || portFor(topicId) !== port) return;
        const session = sessions.get(topicId);
        if (session) {
          if (session.status.kind === 'conflict' || session.saver.hasProtectedRecovery) {
            notify($t('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
            return;
          }
          const locked = await lockedTasks(topicId, getTaskAnchors(session.state));
          if (locked.has(result.taskId) || !editable(topicId) || sessions.get(topicId) !== session) return;
          const model = getDocumentModel(session.state);
          const anchor = getTaskAnchors(session.state).find(candidate => candidate.id === result.taskId);
          const item = model.items.find(candidate => candidate.from === anchor?.from);
          if (!item?.task || item.task.checked) return;
          try {
            if (active?.topic.id === topicId && editor && session.ui.mode !== 'source') {
              const changes = taskToggleChanges(model, item.from, group);
              editor.view.dispatch({ changes, annotations: isolateHistory.of('full'), userEvent: 'input.complete' });
            } else {
              const toggled = toggleTaskInState(session.state, item.from, group);
              session.state = toggled.state;
              if (active?.topic.id === topicId && editor) {
                switching = true;
                try { editor.restoreState(session.state, session.ui); }
                finally { switching = false; }
              }
              session.saver.changed();
            }
            completed = await session.saver.flush();
            if (!completed) notify(session.status.message);
            indexCache.delete(topicId);
          } catch (error) {
            if (error instanceof Error && error.message.includes('TASK_GROUP_REQUIRED')) {
              aggregateGroupPrompt = result;
              return;
            }
            throw error;
          }
          return;
        }

        const resourcePath = topicResourcePath(topicsDir, topicId);
        const doc = await port.read(topicId);
        const draft = await files.loadRecovery(resourcePath);
        if (recoveryDraftDiffers(draft, { text: doc.text, anchors: doc.anchors })) {
          notify($t('该主题存在未恢复草稿，请先打开主题处理。'));
          return;
        }
        if (doc.archived || (await lockedTasks(topicId, doc.anchors)).has(result.taskId) || !editable(topicId)) return;
        const anchor = doc.anchors.find(candidate => candidate.id === result.taskId);
        if (!anchor) return;
        const standalone = createStandaloneTopicState(doc.text, doc.anchors);
        const item = getDocumentModel(standalone).items.find(candidate => candidate.from === anchor.from);
        if (!item?.task || item.task.checked) return;
        try {
          const toggled = toggleTaskInState(standalone, item.from, group);
          const saved = await port.save({
            id: doc.id,
            expectedRevision: doc.revision,
            operationId: crypto.randomUUID(),
            text: toggled.text,
            anchors: toggled.anchors,
          });
          upsertTopicSummary(toSummary(saved));
          indexCache.delete(topicId);
          completed = true;
        } catch (error) {
          if (error instanceof Error && error.message.includes('TASK_GROUP_REQUIRED')) {
            aggregateGroupPrompt = result;
            return;
          }
          throw error;
        }
      });
      if (!aggregateGroupPrompt) await updateIndex();
      if (completed) {
        version += 1;
      }
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      aggregateBusyTopics.delete(topicId);
    }
  }

  function scheduleIndex(): void { clearTimeout(searchTimer); searchTimer = setTimeout(() => { void updateIndex(); }, 350); }
  function modelForTopic(topicId: string, text: string): DocumentModel {
    const session = sessions.get(topicId);
    if (session) return getDocumentModel(session.state);
    const previous = indexCache.get(topicId);
    if (previous?.text === text) return previous.model;
    const model = parseDocument(text); indexCache.set(topicId, { text, model }); return model;
  }
  function toSearchResult(topicId: string, topicName: string, hit: DocumentSearchResult, topicArchived: boolean): SearchResult {
    const snippet = (hit.kind === 'task' || hit.kind === 'list') && hit.excerpt !== hit.title ? hit.excerpt : '';
    return {
      projectId: topicId,
      projectName: topicName,
      kind: hit.kind,
      from: hit.from,
      title: hit.title,
      snippet,
      section: hit.heading,
      partition: hit.partition,
      checked: Boolean(hit.checked),
      topicArchived,
    };
  }
  function searchKindLabel(result: SearchResult): string {
    if (result.kind === 'task') return result.checked ? $t("已完成") : $t("待办");
    if (result.kind === 'topic') return $t("主题名");
    if (result.kind === 'heading') return $t("标题");
    if (result.kind === 'list') return $t("列表");
    return $t("段落");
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
      if (!excluded) aggregateResults = aggregateResults.filter(item => item.projectId !== topic.id);
      void updateIndex();
    }
  }

  function toggleTopicPin(topic: TopicSummary): void {
    config.pinnedTopicIds = togglePinnedTopic(config.pinnedTopicIds, topic.id);
    topicMenu = null;
    menuOpen = false;
    scheduleConfig();
  }

  async function updateIndex(): Promise<void> {
    const generation = ++indexGeneration;
    const runSearch = searchOpen && query.trim().length > 0;
    const runAggregate = screen === 'all';
    if (!runSearch && !runAggregate) {
      if (searchOpen && !query.trim()) { results = []; resultLimit = 100; }
      indexing = false;
      return;
    }
    indexing = true;
    const found: SearchResult[] = [];
    const allFound: AggregateResult[] = [];
    const candidates = runSearch && includeArchived ? orderedTopics : availableTopics;
    for (const topic of candidates) {
      if (generation !== indexGeneration) return;
      const needsSearch = runSearch && (includeArchived || !topic.archived);
      const needsAggregate = runAggregate && !topic.archived && !excludedProjectIds.has(topic.id);
      if (!needsSearch && !needsAggregate) continue;
      try {
        if (needsAggregate && !roles.has(topic.id) && !libraryFor(topic.id)) await checkRole(topic.id);
        if (generation !== indexGeneration) return;
        const state = sessions.get(topic.id)?.state;
        const snapshot = state
          ? { text: state.doc.toString(), anchors: getTaskAnchors(state) }
          : await portFor(topic.id).read(topic.id);
        if (generation !== indexGeneration) return;
        const model = modelForTopic(topic.id, snapshot.text);
        if (needsSearch) {
          for (const hit of searchDocument(model, query, { topicName: topic.name, tasksOnly, includeArchived, topicArchived: Boolean(topic.archived) })) {
            found.push(toSearchResult(topic.id, topic.name, hit, Boolean(topic.archived)));
          }
        }
        if (needsAggregate) {
          const locked = await lockedTasks(topic.id, snapshot.anchors);
          if (generation !== indexGeneration) return;
          const ids = new Map(snapshot.anchors.map(anchor => [anchor.from, anchor.id]));
          const chain: DocumentModel['headings'] = [];
          let headingIndex = -1;
          const resourcePath = topicResourcePath(topicsDir, topic.id);
          for (const result of searchTasks(model, '', false)) {
            while (headingIndex + 1 < model.headings.length && model.headings[headingIndex + 1].from < result.from) {
              const heading = model.headings[++headingIndex];
              while (chain.length && chain.at(-1)!.level >= heading.level) chain.pop();
              if (heading.level > 1) chain.push(heading);
            }
            const taskId = ids.get(result.from);
            if (!taskId) continue;
            allFound.push({
              taskId,
              locked: locked.has(taskId),
              projectId: topic.id,
              projectName: topic.name,
              from: result.from,
              title: result.title,
              section: chain.at(-1)?.text ?? '',
              checked: false,
              model,
              item: result.item,
              path: resourcePath,
              depth: result.depth,
              ancestorTos: result.ancestorTos,
              sectionChain: chain.map(({ from, text }) => ({ from, text })),
            });
          }
        }
      } catch { }
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (generation === indexGeneration) {
      if (runSearch) { results = found; resultLimit = 100; }
      else if (searchOpen && !query.trim()) { results = []; resultLimit = 100; }
      if (runAggregate) aggregateResults = allFound;
      indexing = false;
    }
  }

  async function locate(result: SearchResult | TaskResult): Promise<void> {
    const partition: DocumentPartition = 'partition' in result ? result.partition : (result.checked ? 'archive' : 'todo');
    const topic = topicSummaries.find(item => item.id === result.projectId);
    if (topic) {
      await openTopic(topic, result.from, partition, { allowArchived: 'topicArchived' in result ? result.topicArchived : false });
    }
  }

  const destinations = $derived(services.filter(item => item.id !== (serviceTarget && connectionFor(serviceTarget.id)?.id)
    && (item.kind === 'local' || [...libraries.values()].some(library => library.connectionId === item.id))));
  const shareConnection = $derived(serviceTarget ? connectionFor(serviceTarget.id) : null);
  const shareId = $derived(serviceTarget && shareConnection
    ? libraryFor(serviceTarget.id)?.rawId(serviceTarget.id) ?? serviceTarget.id : '');

  function serviceLabel(item: ServiceConnection): string {
    const label = directory.entries.find(entry => belongsTo(item, entry))?.label ?? item.label;
    return `${label} (${item.profile.name})`;
  }

  async function prepareArchiveCleanup(library: ServiceTopics | undefined, selected: string[]): Promise<void> {
    for (const topic of selected) {
      const id = library ? library.virtualId(topic) : topic;
      const session = sessions.get(id);
      if (conflicts.has(id) || session?.saver.hasProtectedRecovery || (session && !await session.saver.flush())) {
        throw new Error($t('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
      }
      if (library && await library.offline.draft(topic)) throw new Error($t('部分草稿尚未同步。'));
      if (!session) {
        const draft = await files.loadRecovery(topicResourcePath(topicsDir, id));
        if (draft && recoveryDraftDiffers(draft, await portFor(id).read(id))) {
          throw new Error($t('该主题存在未恢复草稿，请先打开主题处理。'));
        }
      }
    }
    if (disposed || signedOut || currentLibrary !== library || backupBusy || backupController?.writebackBlocked) throw disconnected();
  }

  async function refreshClearedTopics(library: ServiceTopics | undefined, selected: string[]): Promise<void> {
    if (disposed || signedOut || currentLibrary !== library) return;
    const ids = new Set(selected.map(topic => library ? library.virtualId(topic) : topic));
    for (const id of ids) {
      indexCache.delete(id);
      await sessions.get(id)?.saver.checkExternal();
    }
    if ([...ids].some(id => !sessions.has(id))) {
      for (const summary of await (library ?? topics).list()) {
        if (ids.has(summary.id) && !sessions.has(summary.id)) upsertTopicSummary(summary);
      }
    }
    scheduleIndex();
  }

  function topicTitle(topic: TopicSummary): string {
    const connection = connectionFor(topic.id);
    return connection?.remote ? topic.name + '\n' + serviceLabel(connection) : topic.name;
  }

  function canMigrate(id: string): boolean {
    if (!owner(id) || !connectionFor(id)) return false;
    return id.startsWith('r_') ? !!localConnection || libraries.size > 1 : libraries.size > 0;
  }

  async function migrateTopic(): Promise<void> {
    const source = serviceTarget;
    const target = destinations.find(item => item.id === destination);
    if (!source || !target || !owner(source.id) || topicActionBusy || backupBusy || backupController?.writebackBlocked) return;
    const library = [...libraries.values()].find(item => item.connectionId === target.id);
    if (target.remote && !library) return;
    topicActionBusy = true;
    captureUI();
    try {
      await runWithTopicLock(source.id, async () => {
        const port = portFor(source.id);
        const session = sessions.get(source.id);
        if (session && (session.saver.hasProtectedRecovery || !await session.saver.flush())) {
          throw new Error($t('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
        }
        const doc = await port.read(source.id);
        const draft = await files.loadRecovery(topicResourcePath(topicsDir, source.id));
        if (recoveryDraftDiffers(draft, doc)) throw new Error($t('该主题存在未恢复草稿，请先打开主题处理。'));
        if (conflicts.has(source.id) || doc.revision < 0) throw new Error($t('部分草稿尚未同步。'));
        await checkRole(source.id);
        if (portFor(source.id) !== port || !owner(source.id) || disposed || backupController?.writebackBlocked) throw disconnected();
        const raw = crypto.randomUUID();
        const id = library ? library.virtualId(raw) : raw;
        const assets = topicAssets(library?.client ?? localClient, raw, topicResourcePath(topicsDir, id));
        return migrateTopicCopy(doc, assetsFor(doc.id), library ?? topics, assets, topicsDir, id);
      });
      if (disposed) return;
      dialog = null;
      notify($t('已复制到 {service}。', { service: serviceLabel(target) }));
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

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
    if (!guide || guide.collapsed || guide.dismissed) return;
    if (!availableTopics.length && !guide.completed.includes('agent')) {
      void listAgents().then(agents => {
        if (agents.some(agent => agent.hasValidCredential)) completeStep('agent');
      }).catch(() => {});
    }
    if (!desktop) return;
    if (showCliTools && !guide.completed.includes('cli')) {
      void invoke<CliCheck>('cli_status').then(status => {
        if (cliReady(status)) completeStep('cli');
      }).catch(() => {});
    }
    if (!guide.completed.includes('skill')) {
      void invoke<SkillCheck>('agent_skill', { request: { action: 'list' } }).then(result => {
        if (skillInstalled(result)) completeStep('skill');
      }).catch(() => {});
    }
  }

  $effect(() => {
    if (rows?.discussion.hasConnectedAgent) untrack(() => completeStep('agent'));
  });

  function openAgentSettings() {
    if (!activeConnection && !selectedConnection) {
      notify($t('请先连接服务。'));
      return;
    }
    openDialog('settings');
    settingsTarget = 'agents';
  }

  async function openGuideStep(id: GuideStep) {
    if (compact) sidebar = false;
    searchOpen = false;
    if (id === 'cli' || id === 'skill') {
      openDialog('settings');
      settingsTarget = id;
      return;
    }
    if (id === 'agent') return openAgentSettings();
    if (screen !== 'project') {
      const topic = activeTopic ?? availableTopics[0];
      if (topic) await openTopic(topic);
      else await openBlankDraft();
    }
    const session = active;
    const controller = editor;
    if (!session || !controller || dialog || switching) return;
    if (mode !== 'todo') setMode('todo');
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
    if (session !== active || screen !== 'project' || dialog) return;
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
    if (signedOut && next === 'import') next = 'profile';
    settingsTarget = 'appearance';
    if (mobile && next === 'help') return;
    menuOpen = false; topicMenu = null; dialog = next;
    if (next === 'share' || next === 'migrate') {
      serviceTarget = target ?? null;
      destination = '';
    }
    if (next === 'archived-topics' && native) {
      for (const topic of archivedTopics) void checkRole(topic.id).catch(error => notify(errorMessage(error)));
    }
    initialInvite = undefined;
    if (next === 'remove') removeTarget = target ?? active?.topic ?? null;
    if (next === 'rename') {
      renameTarget = target ?? active?.topic ?? null;
      topicNameInput = renameTarget?.name ?? '';
    }
    if (next === 'import') {
      selectedLegacyKeys = availableLegacySources.map(source => source.key);
      pendingImportFiles = [];
    }
  }

  function modalFocus(node: HTMLElement) {
    const previous = document.activeElement as HTMLElement | null;
    const focusable = () => [...node.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not([type="hidden"]):not([type="file"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')]
      .filter(element => {
        if (element.closest('[hidden], [inert]') || getComputedStyle(element).display === 'none') return false;
        const closed = element.closest('details:not([open])');
        return !closed || element === closed.querySelector(':scope > summary');
      });
    (focusable().find(element => element.matches('[data-autofocus]')) ?? focusable().find(element => element.matches('[role="combobox"], input, select, textarea')) ?? focusable()[0] ?? node).focus();
    const trap = (event: KeyboardEvent) => {
      if (event.key !== 'Tab' || event.target instanceof Element && event.target.closest('dialog[open]')) return;
      const elements = focusable(); const first = elements[0]; const last = elements.at(-1);
      if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
      if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
    };
    node.addEventListener('keydown', trap);
    return { destroy() { node.removeEventListener('keydown', trap); previous?.focus(); } };
  }

  async function renameTopic(): Promise<void> {
    const target = renameTarget;
    const nextName = topicNameInput.trim();
    if (!target || !nextName || topicActionBusy) return;
    topicActionBusy = true;
    try {
      await updateTopicMetadata(target.id, { name: nextName, icon: target.icon ?? null, archived: target.archived });
      dialog = null; renameTarget = null; version += 1; scheduleIndex();
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  function openIconPicker(topic: TopicSummary): void {
    iconTarget = topic;
    openDialog('icon');
  }

  async function saveTopicIcon(icon: IconReference | null): Promise<void> {
    const target = iconTarget;
    if (!target || topicActionBusy) return;
    topicActionBusy = true;
    try {
      const value = icon ? serializeProjectIcon(icon) : null;
      await updateTopicMetadata(target.id, { name: target.name, icon: value, archived: target.archived });
      iconTarget = null; dialog = null; version += 1;
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  async function retireTopic(topic: TopicSummary, archive: boolean): Promise<void> {
    if (!owner(topic.id) || topicActionBusy || !topicSummaries.some(item => item.id === topic.id)) return;
    topicMenu = null; topicActionBusy = true;
    captureUI();
    try {
      const session = sessions.get(topic.id);
      if (session && !await session.saver.flush()) {
        const message = $t("仍有未保存内容，请先处理保存失败或冲突，再归档或删除主题。");
        notify(message);
        return;
      }
      if (archive) {
        await updateTopicMetadata(topic.id, { name: topic.name, icon: topic.icon ?? null, archived: true });
      } else {
        const expectedRevision = session
          ? Number(session.saver.diskSnapshot.revision)
          : (topicSummaries.find(item => item.id === topic.id)?.revision ?? topic.revision);
        await runWithTopicLock(topic.id, async () => {
          await portFor(topic.id).remove(topic.id, expectedRevision);
          await files.clearRecovery(topicResourcePath(topicsDir, topic.id)).catch(() => {});
        });
      }
      ++openGeneration;
      session?.saver.dispose(); sessions.delete(topic.id);
      pendingEdits = pendingEdits.filter(id => id !== topic.id);
      indexCache.delete(topic.id);
      if (!archive) {
        topicSummaries = topicSummaries.filter(item => item.id !== topic.id);
        delete config.projectViews[topic.id];
        if (config.excludedProjectIds?.includes(topic.id)) {
          const remaining = config.excludedProjectIds.filter(id => id !== topic.id);
          config.excludedProjectIds = remaining.length ? remaining : undefined;
        }
        if (config.pinnedTopicIds?.includes(topic.id)) {
          const remaining = config.pinnedTopicIds.filter(id => id !== topic.id);
          config.pinnedTopicIds = remaining.length ? remaining : undefined;
        }
        if (config.topicOrder?.includes(topic.id)) {
          const remaining = config.topicOrder.filter(id => id !== topic.id);
          config.topicOrder = remaining.length ? remaining : undefined;
        }
      }
      const replaceActive = active?.topic.id === topic.id;
      if (replaceActive) {
        active = null;
        if (config.activeTopicId === topic.id) config.activeTopicId = null;
      }
      dialog = null; removeTarget = null;
      ++indexGeneration;
      results = results.filter(item => item.projectId !== topic.id);
      aggregateResults = aggregateResults.filter(item => item.projectId !== topic.id);
      topicActionBusy = false;
      const next = availableTopics[0];
      if (replaceActive && screen === 'project') {
        if (next) await openTopic(next);
        else await openBlankDraft();
      }
      await persistConfig();
      scheduleIndex();
    } catch (error) {
      notify(errorMessage(error));
    } finally { topicActionBusy = false; }
  }

  async function removeTopic(): Promise<void> {
    if (removeTarget) await retireTopic(removeTarget, false);
  }

  async function restoreTopic(topic: TopicSummary): Promise<void> {
    if (!owner(topic.id) || topicActionBusy) return;
    topicActionBusy = true;
    try {
      const updated = await updateTopicMetadata(topic.id, { name: topic.name, icon: topic.icon ?? null, archived: false });
      scheduleIndex();
      if (!active || (!active.saver.isPersisted && !active.saver.hasLocalChanges)) {
        topicActionBusy = false;
        dialog = null;
        await openTopic(updated);
      }
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  function showTopicMenu(event: MouseEvent, topic: TopicSummary): void {
    event.preventDefault();
    if (topicActionBusy) return;
    if (native) void checkRole(topic.id).catch(error => notify(errorMessage(error)));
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
    if (saveStatus?.kind === 'error') {
      notify($t('保存失败：{error}', { error: saveStatus.message }));
      return;
    }
    notify(configError || $t('仍有正文或配置未保存，请处理保存失败后关闭。'));
  }

  async function save(): Promise<void> {
    if (canvasPanel && !await canvasPanel.flush()) return;
    if (active && (active.saver.isPersisted || active.saver.hasLocalChanges)) {
      captureUI();
      await active.saver.flush();
    }
  }

  /** 系统对话框确定输出路径后才写入；浏览器预览使用下载，不把附件挤入 localStorage。 */
  async function downloadCanvasFile(blob: Blob, name: string): Promise<void> {
    const extension = blob.type === 'image/png' ? 'png' : 'zip';
    const basename = name.replace(/\.(?:png|zip)$/i, '').replace(/[<>:"/\\|?*\u0000-\u001f]/g, '_').slice(0, 110) || 'canvas';
    const safeName = `${basename}.${extension}`;
    if (native) {
      const { save } = await import('@tauri-apps/plugin-dialog');
      const path = await save({ defaultPath: safeName, filters: [{ name: extension.toUpperCase(), extensions: [extension] }] });
      if (!path) return;
      const bytes = new Uint8Array(await blob.arrayBuffer());
      if (android) { const { writeFile } = await import('@tauri-apps/plugin-fs'); await writeFile(path, bytes); }
      else await nativeSaveCanvasFile(path, bytes);
      return;
    }
    const url = URL.createObjectURL(blob);
    const link = document.createElement('a'); link.href = url; link.download = safeName; link.click();
    setTimeout(() => URL.revokeObjectURL(url), 1000);
  }

  async function exportCanvasBundle(): Promise<void> {
    if (!active || bundleBusy) return;
    bundleBusy = true; menuOpen = false;
    try {
      captureUI();
      const current = active;
      const bytes = await exportTopicZip({
        text: current.state.doc.toString(),
        topicId: current.topic.id,
        topicsDir,
        canvasAssets: assetsFor(current.topic.id),
      });
      await downloadCanvasFile(new Blob([bytes as BlobPart], { type: 'application/zip' }), `${current.topic.name}.zip`);
    } catch (error) { notify(errorMessage(error)); }
    finally { bundleBusy = false; }
  }

  async function exportMarkdown(text = active?.state.doc.toString() ?? '', name = `${active?.topic.name ?? $t("未命名主题")}.md`): Promise<void> {
    menuOpen = false;
    if (mobile && native) {
      try { if (await (files as import('./lib/files/android').AndroidFilePort).exportText(text, name)) notify($t('副本已保存')); } catch (error) { notify(errorMessage(error)); }
      return;
    }
    if (desktop) {
      try { const path = await files.chooseFile(true); if (path) { await files.create(path, text); notify($t("副本已保存")); } }
      catch (error) { notify(errorMessage(error)); }
      return;
    }
    const url = URL.createObjectURL(new Blob([text], { type: 'text/markdown;charset=utf-8' }));
    const anchor = document.createElement('a'); anchor.href = url; anchor.download = name; anchor.click(); URL.revokeObjectURL(url);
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

  function toggleLegacySelection(key: string): void {
    if (selectedLegacyKeys.includes(key)) selectedLegacyKeys = selectedLegacyKeys.filter(item => item !== key);
    else selectedLegacyKeys = [...selectedLegacyKeys, key];
  }

  function removeLegacySource(source: LegacyImportSource): void {
    if (source.kind === 'inspiration') {
      delete config.inspiration;
    } else {
      const id = source.legacyId;
      config.projects = config.projects.filter(project => project.id !== id);
      if (config.activeProjectId === id) config.activeProjectId = null;
      if (!topicSummaries.some(topic => topic.id === id)) {
        delete config.projectViews[id];
        config.excludedProjectIds = config.excludedProjectIds?.filter(item => item !== id);
      }
    }
    selectedLegacyKeys = selectedLegacyKeys.filter(key => key !== source.key);
    void persistConfig();
  }

  function toggleAllLegacy(): void {
    if (selectedLegacyKeys.length === unimportedLegacySources.length) selectedLegacyKeys = [];
    else selectedLegacyKeys = unimportedLegacySources.map(source => source.key);
  }

  async function pickImportFiles(): Promise<void> {
    if (!native) {
      importFileInput?.click();
      return;
    }
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const selected = await open({
        multiple: true,
        directory: false,
        filters: [{ name: 'Markdown, ZIP', extensions: ['md', 'markdown', 'txt', 'zip'] }],
      });
      if (!selected) return;
      const paths = Array.isArray(selected) ? selected : [selected];
      const added: PendingImportFile[] = [];
      for (const path of paths) {
        if (typeof path !== 'string') continue;
        const kind: 'md' | 'zip' = /\.zip$/i.test(path) ? 'zip' : 'md';
        added.push({
          id: crypto.randomUUID(),
          name: topicNameFromFilename(path, $t('未命名主题')),
          kind,
          path,
          checked: true,
        });
      }
      pendingImportFiles = [...pendingImportFiles, ...added];
    } catch (error) {
      notify(errorMessage(error));
    }
  }

  function onImportFileInputChange(event: Event): void {
    const input = event.currentTarget as HTMLInputElement;
    const chosen = [...(input.files ?? [])];
    if (!chosen.length) return;
    const added: PendingImportFile[] = chosen.map(file => ({
      id: crypto.randomUUID(),
      name: topicNameFromFilename(file.name, $t('未命名主题')),
      kind: /\.zip$/i.test(file.name) ? 'zip' : 'md',
      file,
      checked: true,
    }));
    pendingImportFiles = [...pendingImportFiles, ...added];
    input.value = '';
  }

  async function runBatchImport(): Promise<void> {
    if (importBusy || selectedImportCount === 0) return;
    importBusy = true;
    const importedTopics: TopicDocument[] = [];
    const failedMessages: string[] = [];
    const newlyImportedLegacyKeys = new Set(config.importedLegacyKeys ?? []);
    const excludedNext = new Set(config.excludedProjectIds ?? []);
    const succeededFileIds = new Set<string>();
    const localLibrary = currentService.id === LOCAL_CONNECTION_ID ? currentLibrary : undefined;
    const destination = {
      topics: localLibrary ?? topics, canvasAssets, topicsDir, assetsFor: native ? assetsFor : undefined,
      newTopicId: localLibrary ? () => localLibrary.virtualId(crypto.randomUUID()) : undefined,
    };

    try {
      for (const source of unimportedLegacySources) {
        if (!selectedLegacyKeys.includes(source.key)) continue;
        try {
          const doc = await importMarkdownTopic({
            ...destination,
            files,
            name: source.name,
            sourcePath: source.path,
            icon: source.icon,
            archived: source.archived,
          });
          upsertTopicSummary(toSummary(doc));
          importedTopics.push(doc);
          newlyImportedLegacyKeys.add(source.key);
          if (source.excluded) excludedNext.add(doc.id);
          const view = source.kind === 'inspiration' ? config.inspiration?.view : config.projectViews[source.legacyId];
          if (view) config.projectViews[doc.id] = $state.snapshot(view);
        } catch (error) {
          failedMessages.push(`${source.name}：${errorMessage(error)}`);
        }
      }

      for (const item of pendingImportFiles) {
        if (!item.checked) continue;
        try {
          if (item.file && item.kind === 'zip' && item.file.size > MAX_CANVAS_BUNDLE_BYTES) {
            throw new Error($t('完整文档包不能超过 128 MiB。'));
          }
          const source = item.file
            ? item.kind === 'zip'
              ? { bytes: new Uint8Array(await item.file.arrayBuffer()) }
              : { rawText: await item.file.text() }
            : await readNativeImport(item.path, android, item.kind === 'zip');
          const options = { ...destination, name: item.name };
          const doc = 'bytes' in source
            ? await importZipTopic({ ...options, bytes: source.bytes })
            : await importMarkdownTopic({ ...options, files, ...source });
          upsertTopicSummary(toSummary(doc));
          importedTopics.push(doc);
          succeededFileIds.add(item.id);
        } catch (error) {
          failedMessages.push(`${item.name}：${errorMessage(error)}`);
        }
      }

      if (newlyImportedLegacyKeys.size) config.importedLegacyKeys = [...newlyImportedLegacyKeys];
      config.excludedProjectIds = excludedNext.size ? [...excludedNext] : undefined;
      pendingImportFiles = pendingImportFiles.filter(item => !succeededFileIds.has(item.id));
      selectedLegacyKeys = selectedLegacyKeys.filter(key => !newlyImportedLegacyKeys.has(key));
      await persistConfig();
      scheduleIndex();

      const firstOpenable = importedTopics.find(doc => !doc.archived);
      if (importedTopics.length && currentLibrary && !localLibrary) {
        notify($t('已导入本机内嵌服务。'));
      } else if (firstOpenable) {
        await openTopic(toSummary(firstOpenable));
      }

      if (failedMessages.length === 0) {
        dialog = null;
      } else {
        notify($t('导入完成（成功 {ok}，失败 {failed}）：{errors}', {
          ok: importedTopics.length,
          failed: failedMessages.length,
          errors: failedMessages.join('；'),
        }));
      }
    } finally {
      importBusy = false;
    }
  }

  async function resolveConflict(keepLocal: boolean): Promise<void> {
    if (topicActionBusy || !active || canvasSession || editor?.view.composing) return;
    if (conflict) {
      const session = active;
      const id = session.topic.id;
      const library = libraryFor(id);
      if (!library || keepLocal && !canWrite(roles.get(id))) return;
      topicActionBusy = true;
      try {
        const resolved = await library.offline.resolve(library.rawId(id), conflict.external.revision, keepLocal ? 'local' : 'remote');
        if (active !== session || libraryFor(id) !== library || disposed) return;
        conflicts.delete(id);
        const summary = toSummary(library.scoped(resolved));
        await session.saver.acceptExternal({
          path: session.resourcePath, text: resolved.text, anchors: resolved.anchors, revision: String(resolved.revision), summary,
        });
        upsertTopicSummary(summary);
        dialog = null;
      } catch (error) { notify(errorMessage(error)); }
      finally { topicActionBusy = false; }
      return;
    }
    const external = active.status.external;
    if (!external) return;
    try {
      if (keepLocal) await active.saver.keepLocal(external);
      else await active.saver.acceptExternal(external);
      dialog = null;
    } catch (error) { notify(errorMessage(error)); }
  }

  async function recoverDraft(): Promise<void> {
    if (!recovery || !active || !editor || !writable) return;
    if (recovery.topic.id !== active.topic.id) { notify($t("请先切换到草稿所属主题再恢复。")); return; }
    editor.setText(recovery.text, false, recovery.anchors);
    active.state = editor.state;
    active.saver.changed(); dialog = null; recovery = null; version += 1;
    editor.normalizeArchive();
  }

  async function openDocumentLink(url: string): Promise<void> {
    try {
      if (url.startsWith('#') && editor) {
        const slug = decodeURIComponent(url.slice(1)).toLocaleLowerCase();
        const heading = editor.model.headings.find(item => item.text.toLocaleLowerCase().replace(/\s+/g, '-') === slug);
        if (heading) editor.focusAt(heading.from);
        else notify($t("未找到链接对应的章节"));
        return;
      }
      if (native) {
        const remote = resourceTopicId.startsWith('r_');
        const platform = await import('./lib/files/tauri');
        if (/^(https?:|mailto:)/i.test(url) || url.startsWith('//')) { await platform.openExternalLink(url.startsWith('//') ? `https:${url}` : url); return; }
        if (remote) return;
        const path = resolveDocumentResource(resourceDocumentPath, url, path => path);
        await platform.openLocalDocument(path);
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (error) { notify(errorMessage(error)); }
  }

  function closeProjectSearch(): void {
    projectSearchOpen = false;
    projectFilter = '';
  }

  function openProjectSearch(): void {
    setSidebarView('nav');
    expandSidebar();
    projectSearchOpen = true;
    searchOpen = false;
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
      blocked: () => !booted || !!dialog || !!canvasSession || menuOpen || searchOpen || !!crumbMenu || updateInstalling || topicActionBusy || backupBusy,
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
    if (!editor) return;
    editor.focusAt(from);
    requestAnimationFrame(() => { if (outlineVisible) activeHeadingFrom = computeActiveHeading(); });
  }

  function computeActiveHeading(): number | null {
    if (!editor || !active || screen !== 'project') return null;
    const view = editor.view;
    const scroller = view.scrollDOM;
    const positions = editor.model.headings.map(heading => ({ from: heading.from, top: view.lineBlockAt(heading.from).top }));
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
    if (!dialog || updateInstalling || topicActionBusy || importBusy || backupBusy) return;
    dialog = null;
    if (mobile) { event.preventDefault(); event.stopPropagation(); suppressFocusPress = performance.now(); }
  }

  function dismissPopovers(event: MouseEvent): void {
    if (event.button !== 0) return;
    const target = event.target;
    if (!(target instanceof Element)) return;
    let dismissed = false;
    if (projectSearchOpen && !target.closest('[data-project-search]')) { closeProjectSearch(); dismissed = true; }
    if (searchOpen && !target.closest('[data-global-search]')) { searchOpen = false; dismissed = true; }
    if (menuOpen && !target.closest('[data-more-menu]')) { menuOpen = false; dismissed = true; }
    if (topicMenu && !target.closest('[data-project-menu]')) { topicMenu = null; dismissed = true; }
    if (crumbMenu && !target.closest('[data-crumb-menu]')) { crumbMenu = null; dismissed = true; }
    if (dismissed && mobile) { event.preventDefault(); event.stopPropagation(); suppressFocusPress = performance.now(); }
  }

  function keydown(event: KeyboardEvent): void {
    if (canvasSession) return;
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    if (updateInstalling || topicActionBusy || importBusy || backupBusy) { event.preventDefault(); return; }
    if (event.isComposing || event.target instanceof Element && event.target.closest('.fm-task-comments')) return;
    if (event.key === 'Escape') { closeTopicMenu(); dialog = null; searchOpen = false; closeProjectSearch(); menuOpen = false; crumbMenu = null; aggregateGroupPrompt = null; return; }
    if (!(event.ctrlKey || event.metaKey)) return;
    if (event.key.toLowerCase() === 'n' && !event.shiftKey && !event.altKey) {
      if (dialog || screen !== 'project' || !active || !editor || editor.view.composing) return;
      if (event.target instanceof Element && event.target.closest('input, textarea, select')) return;
      event.preventDefault();
      if (event.repeat || !writable) return;
      editor.insertTask(); menuOpen = false;
    }
    if (event.key.toLowerCase() === 's') { event.preventDefault(); void save(); }
    if (event.key.toLowerCase() === 'p') { event.preventDefault(); openProjectSearch(); }
    if (event.key.toLowerCase() === 'f' && event.shiftKey) { event.preventDefault(); closeProjectSearch(); searchOpen = true; scheduleIndex(); void tick().then(() => document.getElementById('global-search')?.focus()); }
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
        if (native) await restoreConnections();
        const listed = signedOut || currentLibrary ? [] : await topics.list();
        if (disposed) return;
        topicSummaries = listed;
        configReady = true; ready = true;
        if (native && !config.onboarding) {
          config.onboarding = { collapsed: !!loaded || listed.length > 0, completed: [], dismissed: false };
          scheduleConfig();
        }
        checkGuideSetup();
        const scope = currentLibrary?.prefix ?? LOCAL_CONNECTION_ID;
        const resumeId = config.lastTopicByScope?.[scope] ?? config.activeTopicId ?? undefined;
        const initialTopic = availableTopics.find(item => item.id === resumeId) ?? availableTopics[0];
        try {
          if (initialTopic) await openTopic(initialTopic);
          else if (!(signedOut && isRemoteService)) await openBlankDraft();
        } finally {
          if (!disposed) booted = true;
        }
        await revealDesktopWindow();
        if (native && !disposed) {
          if (currentLibrary && selectedConnection) resumeRemoteTopic(selectedConnection, resumeId);
          else if (signedOut && isRemoteService) void probeSignedOutService(currentService, true);
          void fetchProfile().then(profile => {
            if (!disposed && profile.kind === 'user') localProfile = profile;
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
            if (dialog) { if (!topicActionBusy) dialog = null; return; }
            if (searchOpen) { searchOpen = false; return; }
            if (sidebar) { sidebar = false; return; }
            void (async () => {
              captureUI();
              const saved = await Promise.all([...sessions.values()].map(session => session.saver.flush()));
              if (backupController?.writebackBlocked) return;
              await vault?.settled();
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
            registeredAgents.set(serviceId, agentId);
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
              captureUI();
              await captureWindowPlacement();
              const saved = await Promise.all([...sessions.values()].map(session => session.saver.flush()));
              const configured = await persistConfig();
              await serviceOperations;
              await vault?.settled();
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
        captureUI(); void persistConfig(); for (const session of sessions.values()) void session.saver.flush();
      })();
    };
    const focus = () => {
      if (backupBusy || backupController?.writebackBlocked) return;
      if (native && active?.saver.isPersisted) void checkRole(active.topic.id).catch(error => notify(errorMessage(error)));
      for (const session of sessions.values()) void session.saver.checkExternal();
    };
    const visibility = () => { if (document.hidden) beforeUnload(); };
    const online = () => {
      if (!backupBusy && !backupController?.writebackBlocked) {
        if (showServiceUnreachable) void retryRemoteService();
        else if (currentLibrary) replay(currentLibrary);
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
      live?.stop();
      currentLibrary?.offline.pause();
      rows?.destroy();
      ++openGeneration; ++indexGeneration;
      disposed = true; unlistenClose(); unlistenBack(); unlistenRestore(); unlistenAgentRegistration(); windowMaterial.dispose(); window.removeEventListener('beforeunload', beforeUnload); window.removeEventListener('focus', focus);
      clearTimeout(searchTimer); clearTimeout(configTimer);
      updater?.dispose();
      discardUntouchedDraft();
      for (const session of sessions.values()) { session.saver.dispose(); }
      editor?.destroy();
      if (topics && 'close' in topics && typeof topics.close === 'function') { void (topics as { close: () => Promise<void> }).close(); }
    };
  });
</script>

<svelte:window onkeydown={keydown} onpointerdowncapture={event => { suppressFocusPress = null; dismissPopovers(event); }} onmousedowncapture={suppressDismissFocus} onclick={dismissPopovers} />

<input class="canvas-bundle-input" type="file" multiple accept=".md,.markdown,.txt,.zip,application/zip" bind:this={importFileInput} onchange={onImportFileInputChange} tabindex="-1" aria-hidden="true"/>
<div class="app-shell" bind:this={appShell} class:booted class:sidebar-hidden={!sidebar || cardMode} class:card-mode={cardMode} class:card-transitioning={cardTransitioning} class:desktop-window={desktop} class:mobile-app={compact} inert={updateInstalling || canvasClosing || cardTransitioning || topicActionBusy || backupBusy || !!canvasSession}>

  {#if compact && sidebar}<button class="drawer-scrim" aria-label={$t("关闭主题导航")} onclick={() => sidebar = false}></button>{/if}
  {#if sidebar && !cardMode}
    <div class="sidebar-slot">
    <aside class="sidebar" aria-label={outlineVisible ? $t("大纲目录") : $t("主题导航")} inert={!sidebar || cardMode} transition:fly={{ x: -16, duration: reducedMotion || cardTransitioning ? 0 : 180, easing: cubicOut }}>
      <div class="brand" data-tauri-drag-region={desktop ? true : undefined}><img src={appIcon} width="32" height="32" alt="" draggable={false} /><span>Taskrail</span><button class="icon-button sidebar-close" onclick={closeSidebar} aria-label={$t("收起主题导航")}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m13 4-6 6 6 6"/></svg></button></div>
      {#if outlineVisible}
        {#key previewMode}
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
        <button class="icon-button" aria-label={$t("新建主题")} title={$t("新建主题")} onclick={() => void openBlankDraft()}><svg width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" aria-hidden="true"><path d="M10 3v14M3 10h14"/></svg></button>
      </div></div>
      {#if projectSearchOpen}<div id="project-search-panel" class="project-search-panel" data-project-search><input id="project-filter" class="project-filter" aria-label={$t("快速查找主题")} placeholder={$t("查找主题…")} bind:value={projectFilter} /></div>{/if}
      <nav class="project-list">
        {#each visibleTopics as topic (topic.id)}
          <button animate:flip={{ duration: sortByUpdate && !reducedMotion ? 200 : 0, easing: cubicOut }}
            class="nav-item" data-topic-id={topic.id} class:nav-active={screen === 'project' && active?.topic.id === topic.id}
            class:project-dragging={draggedTopicId === topic.id}
            class:project-drop-before={topicDropTarget?.id === topic.id && !topicDropTarget.after}
            class:project-drop-after={topicDropTarget?.id === topic.id && topicDropTarget.after}
            draggable={!sortByUpdate} ondragstart={event => startTopicDrag(event, topic.id)}
            ondragover={event => previewTopicDrop(event, topic.id)} ondrop={event => dropTopic(event, topic.id)}
            ondragleave={event => { if (!(event.relatedTarget instanceof Node) || !event.currentTarget.contains(event.relatedTarget)) topicDropTarget = null; }}
            ondragend={() => { draggedTopicId = null; topicDropTarget = null; }}
            oncontextmenu={event => showTopicMenu(event, topic)}
            onkeydown={event => { if (event.key === "ContextMenu" || (event.shiftKey && event.key === "F10")) { event.preventDefault(); showTopicMenu(event as unknown as MouseEvent, topic); } }}
            onclick={() => void openTopic(topic)} title={topicTitle(topic)}><ProjectIcon icon={topic.icon}/><span class="project-name">{topic.name}</span>{#if pinnedTopicIds.has(topic.id)}<svg class="topic-pin-mark" width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12.5 3.5 16.5 7.5 13 11l.5 3.5-4.5-4.5-5 5 5-5-4.5-4.5L8 7z"/></svg>{/if}</button>
        {/each}
      </nav>
      {#if guide && !guide.dismissed && !guideFinished}
        <OnboardingChecklist {steps} progress={guide} onOpen={openGuideStep}
          onChange={change => { updateGuide(change); if (change.collapsed === false) checkGuideSetup(); }} />
      {/if}
      <div class="sidebar-bottom">
        {#if native && activeConnection && vaultLoaded}
          <button class="profile-button" aria-label={$t('个人资料')} title={serviceLabel(activeConnection)} onclick={() => openDialog('profile')}>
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
      <div class="breadcrumb" data-tauri-drag-region={desktop ? true : undefined}>{#if !sidebar}<button class="icon-button" aria-label={$t("展开主题导航")} onclick={expandSidebar}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 6h10M5 10h10M5 14h10"/></svg></button>{/if}<span class="crumb-label">{$t("工作空间")}</span><span class="crumb-divider" aria-hidden="true">›</span>{#if screen === 'project' && showServiceUnreachable}<strong>{currentService.label}</strong>{:else if screen === 'project' && activeTopic}<button class="crumb-project" data-crumb-menu aria-label={$t("切换主题")} title={$t("切换主题")} aria-expanded={!!crumbMenu} onclick={showCrumbMenu}><span>{activeTopic.name}</span><svg width="12" height="12" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 8 4 4 4-4"/></svg></button>{:else}<strong>{screen === 'all' ? $t('全部待办') : screen === 'assignments' ? $t('委托列表') : $t('欢迎')}</strong>{/if}{#if screen === 'project' && hasUnsavedChanges && !showServiceUnreachable}<span class="unsaved-mark" role="status" aria-label={$t("未保存")} title={$t("未保存")}>*</span>{/if}</div>
      <div class="top-actions"><button class="search-button" data-global-search aria-expanded={searchOpen} onclick={() => { searchOpen = !searchOpen; scheduleIndex(); void tick().then(() => document.getElementById('global-search')?.focus()); }}><svg width="16" height="16" viewBox="0 0 20 20" aria-hidden="true"><circle cx="8" cy="8" r="5.5" fill="none" stroke="currentColor" stroke-width="1.7"/><path d="m12 12 5 5" stroke="currentColor" stroke-width="1.7"/></svg>{$t("搜索")}<span class="key-hint">Ctrl ⇧ F</span></button><button class="icon-button" data-more-menu aria-label={$t("更多操作")} aria-expanded={menuOpen} onclick={() => menuOpen = !menuOpen}><svg width="18" height="18" viewBox="0 0 20 20" fill="currentColor" aria-hidden="true"><circle cx="4" cy="10" r="1.5"/><circle cx="10" cy="10" r="1.5"/><circle cx="16" cy="10" r="1.5"/></svg></button>{#if desktop}<WindowControls onerror={notify} />{/if}</div>
      {#if menuOpen}
        {@const currentTopic = screen === 'project' && activePersisted ? activeTopic : null}
        {@const showNavigationActions = !sidebar || outlineVisible}
        <div class="dropdown" data-more-menu role="menu">
          {#if screen === 'project' && active && writable && !showServiceUnreachable}
            {#if activePersisted}
              <button role="menuitem" onclick={() => { menuOpen = false; void save(); }}>{$t("保存")} <kbd>Ctrl S</kbd></button>
            {/if}
            <button role="menuitem" onclick={() => { editor?.insertTask(); menuOpen = false; }}>{$t("新增任务")} <kbd>Ctrl N</kbd></button>
            <button role="menuitem" disabled={mode !== 'todo'} onclick={() => { editor?.insertCanvas(); menuOpen = false; }}>{$t('插入画布')}</button>
            <hr/>
          {/if}
          {#if currentTopic}
            {#if writable}
              <button role="menuitem" onclick={() => openDialog('rename', currentTopic)}>{$t("重命名主题")}</button>
              <button role="menuitem" onclick={() => openIconPicker(currentTopic)}>{$t("设置主题图标")}</button>
            {/if}
            {#if !currentTopic.archived}
              <button role="menuitem" onclick={() => toggleTopicPin(currentTopic)}>{$t(pinnedTopicIds.has(currentTopic.id) ? "取消置顶" : "置顶主题")}</button>
              <button role="menuitem" onclick={() => toggleTopicAggregation(currentTopic)}>{$t(excludedProjectIds.has(currentTopic.id) ? "加入全部待办" : "退出全部待办")}</button>
            {/if}
            {#if writable && canConfigure}
              <button role="menuitem" onclick={() => openDialog('assignment-settings')}>{$t('委托设置')}</button>
            {/if}
            {@render serviceActions(currentTopic)}
          {/if}
          {#if showNavigationActions}
            <button role="menuitem" onclick={() => void openBlankDraft()}>{$t("新建主题")}</button>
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
          {#if currentTopic && owner(currentTopic.id)}
            <hr/>
            {@render removeAction(currentTopic)}
          {/if}
        </div>
      {/if}
    </header>
    {/if}

    {#if searchOpen}
      <section class="search-panel" data-global-search aria-label={$t("跨主题搜索")}>
        <div class="search-row"><input id="global-search" aria-label={$t("搜索所有主题")} placeholder={$t("搜索任务和正文…")} bind:value={query} /><button class="icon-button" aria-label={$t("关闭搜索")} onclick={() => searchOpen = false}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button></div>
        <div class="search-filters"><label class="check-label"><input type="checkbox" bind:checked={tasksOnly}/> {$t("只搜待办")}</label><label class="check-label"><input type="checkbox" bind:checked={includeArchived}/> {$t("包含归档")}</label></div>
        {#if query.trim()}
          <div class="search-results">{#each results.slice(0, resultLimit) as result}<button class="search-result" onclick={() => locate(result)}><span class="search-result-head"><span class="search-kind">{searchKindLabel(result)}</span><span class="search-title">{result.title}</span></span>{#if result.snippet}<span class="search-excerpt">{result.snippet}</span>{/if}<small class="search-meta"><span>{result.projectName}</span>{#if result.section}<span>{result.section}</span>{/if}{#if result.topicArchived || result.partition === 'archive'}<span>{$t("已归档")}</span>{/if}</small></button>{:else}<p class="muted">{indexing ? $t("正在搜索…") : $t(tasksOnly ? "没有匹配的任务" : "没有匹配的内容")}</p>{/each}{#if resultLimit < results.length}<button class="load-more" onclick={() => resultLimit += 100}>{$t('显示更多（还有 {count} 条）', { count: results.length - resultLimit })}</button>{/if}</div>
        {/if}
      </section>
    {/if}

    {#if screen === 'project' && !cardMode && !showServiceUnreachable && !signedOut}
      <div class="viewbar"><div class="tabs" aria-label={$t("文档视图")}>{#each [['todo',$t("正文"),counts.todo],['archive',$t("归档"),counts.archive]] as tab}<button class:tab-active={previewMode === tab[0]} onclick={() => setMode(tab[0] as ViewMode)}>{tab[1]}{#if tab[2] !== null}<span>{tab[2]}</span>{/if}</button>{/each}</div></div>
    {/if}

    {#if showLegacyBanner}<div class="conflict-banner legacy-banner" role="status">{$t("发现旧版项目或灵感文档，可批量导入为主题（原文件保持不动）。")}<button onclick={() => openDialog('import')}>{$t("导入旧版文档")}</button><button onclick={() => { config.legacyMigrationDismissed = true; scheduleConfig(); }}>{$t("暂不提示")}</button></div>{/if}
    {#if fatal}<div class="error-banner" role="alert">{fatal}</div>{/if}
    {#if configError}<div class="error-banner"><button onclick={() => persistConfig()}>{$t("重试配置保存")}</button></div>{/if}
    {#if active?.recoveryWarning}<div class="error-banner" role="alert">{active.recoveryWarning}{$t("。当前显示完好的主题内容。")}</div>{/if}
    {#if conflict || saveStatus?.kind === 'conflict'}<div class="conflict-banner" role="status">{$t("该主题存在更新版本，你的编辑已保留。")}<button onclick={() => openDialog('conflict')}>{$t("比较并处理")}</button></div>{/if}
    {#if !conflict && saveStatus?.kind === 'error'}
      <Toast message={$t('保存失败：{error}', { error: saveStatus.message })} />
      <div class="error-banner">
        <button onclick={save}>{$t("重试保存")}</button>
        <button onclick={() => exportMarkdown()}>{$t("另存副本")}</button>
      </div>
    {/if}

    {#if showServiceUnreachable}
      <ServiceUnreachable
        label={currentService.label}
        url={currentService.url}
        retrying={retryingRemote}
        onRetry={() => void retryRemoteService()}
        onOpenSettings={openServiceSettings}
      />
    {:else if signedOut && screen === 'project'}
      <section class="workspace-list"><button class="primary" onclick={() => openDialog('profile')}>{$t('登录')}</button></section>
    {/if}
    <div class="editor-region" class:offscreen={screen !== 'project' || !active || !!fatal || showServiceUnreachable} bind:this={editorHost}></div>
    {#if !showServiceUnreachable && screen === 'all'}
      <section class="workspace-list aggregate"><h1>{$t("全部待办")}<span>{aggregateResults.length}</span></h1>
        {#each aggregatedTopics as topic}
          {@const topicResults = aggregateResults.filter(result => result.projectId === topic.id)}
          {@const limit = aggregateLimits[topic.id] ?? 100}
          {@const visibleResults = topicResults.slice(0, limit)}
          {#if topicResults.length}
            <section class="aggregate-group">
              <h2>{topic.name}<span>{topicResults.length}</span></h2>
              {#each visibleResults as result, index}
                {@const headings = aggregateHeadings(visibleResults, index)}
                {#each headings as heading}
                  <h3 class="aggregate-section-heading" style:--depth={heading.depth}><span>{heading.text}</span></h3>
                {/each}
                <div class="aggregate-task" class:aggregate-section-task={result.sectionChain.length > 0} class:aggregate-nested={result.depth > 0} style:--depth={aggregateDepth(result)}>
                  {#each aggregateGuides(visibleResults, index) as guide}<i class="task-guide" class:task-guide-end={!guide.continues} class:task-guide-drop={guide.drop} style:--level={guide.level} aria-hidden="true"></i>{/each}
                  <button type="button" class="aggregate-checkbox" disabled={result.locked || !editable(result.projectId)} role="checkbox" aria-checked="false" aria-label={$t("完成任务：{title}", { title: result.title })} onclick={() => void toggleAggregateTask(result)}></button>
                  <button type="button" class="aggregate-jump" aria-label={result.title} onclick={() => void locate(result)}><span class="aggregate-content"><span class="aggregate-title" use:taskTitle={result}></span></span><svg class="result-arrow" width="16" height="16" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M5 15 15 5M5 5h10v10"/></svg></button>
                </div>
                {#if aggregateGroupPrompt && aggregateGroupPrompt.projectId === result.projectId && aggregateGroupPrompt.taskId === result.taskId}
                  <div class="aggregate-group-prompt" role="status" style:--depth={aggregateDepth(result)}>
                    <span>{$t('还有未完成子任务')}</span>
                    <button type="button" class="aggregate-group-confirm" onclick={() => void toggleAggregateTask(result, true)}>{$t('完成整组')}</button>
                    <button type="button" onclick={() => aggregateGroupPrompt = null}>{$t('取消')}</button>
                  </div>
                {/if}
              {/each}
              {#if topicResults.length > limit}<button class="load-more" onclick={() => aggregateLimits[topic.id] = limit + 100}>{$t('显示更多（还有 {count} 条）', { count: topicResults.length - limit })}</button>{/if}
            </section>
          {/if}
        {/each}
        {#if !aggregateResults.length}<p class="all-clear">{indexing ? $t("正在读取主题…") : $t("暂时没有待办。给自己留一点空闲。")}</p>{/if}
      </section>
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
    {#if mobile && active && writable && screen === 'project' && !showServiceUnreachable}
      <div class="mobile-edit-tools" role="toolbar" aria-label="编辑操作">
        {#each [['task','新增任务'],['outdent','减少缩进'],['indent','增加缩进'],['up','上移'],['down','下移'],['undo','撤销'],['redo','重做']] as action}
          <button aria-label={action[1]} title={action[1]} onpointerdown={event => event.preventDefault()} onclick={() => editor?.mobileCommand(action[0] as 'task' | 'indent' | 'outdent' | 'up' | 'down' | 'undo' | 'redo')}>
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
              <button class="source-button" class:source-active={mode === 'source'} aria-label={mode === 'source' ? $t("返回预览") : $t("查看源码")} title={mode === 'source' ? $t("返回预览") : $t("查看源码")} aria-pressed={mode === 'source'} disabled={!active || showServiceUnreachable} onclick={toggleSource}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m6 5-4 5 4 5m8-10 4 5-4 5M12 3 8 17"/></svg></button>
              <button class="outline-button" class:outline-active={outlineVisible} aria-label={outlineVisible ? $t("返回导航") : $t("大纲目录")} title={outlineVisible ? $t("返回导航") : $t("大纲目录")} aria-pressed={outlineVisible} disabled={!active || showServiceUnreachable} onclick={toggleOutlineView}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3.5 5.5h.01M3.5 10h.01M3.5 14.5h.01M8 5.5h8.5M8 10h8.5M8 14.5h8.5"/></svg></button>
            {/if}
            {#if !mobile}<button class="card-button" aria-label={cardMode ? $t("退出卡片模式") : $t("进入卡片模式")} title={cardMode ? $t("退出卡片模式") : $t("进入卡片模式")} aria-pressed={cardMode} disabled={cardTransitioning} onclick={toggleCardMode}><svg width="17" height="19" viewBox="0 0 20 24" fill="none" stroke="currentColor" stroke-width="1.5" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><rect x="3.5" y="2.5" width="13" height="19" rx="2"/><path d="M7 7h6M7 11h6M7 15h3"/></svg></button>{/if}
          </div>
          {#if screen === 'project' && activeTopic && offline && !showServiceUnreachable}
            <span role="status">{$t(activeTopic.revision < 0 ? '已保存到本机，等待同步' : '离线')}</span>
          {/if}
          {#if desktop && updateNotice}
            <button onclick={() => openDialog('updates')}>{updateNotice}{updateDownloadSize}</button>
          {/if}
          {#if mobile}
            {#if !showServiceUnreachable}<span>{$t('{count} 字', { count: characterCount })}</span>{/if}
          {:else}
            <button aria-label={$t("快捷键")} onclick={() => openDialog('help')}>{#if screen === 'project' && active && !showServiceUnreachable}{$t('{count} 字', { count: characterCount })}{:else}{$t("快捷键")}{/if}</button>
          {/if}
        </footer>
      </div>
    {/if}
  </main>
</div>

{#if canvasSession && active}
  <CanvasPanel bind:this={canvasPanel} session={canvasSession} documentPath={active.resourcePath} assets={assetsFor(active.topic.id)} theme={resolvedThemeMode} {desktop} documentSaved={saveStatus?.kind === 'saved'} onClose={closeCanvas} onSave={async () => { captureUI(); return await active?.saver.flush() ?? false; }} onDownload={downloadCanvasFile} onError={notify}/>
{/if}

{#snippet serviceActions(topic: TopicSummary)}
  {#if owner(topic.id) && native && connectionFor(topic.id)}
    <button role="menuitem" onclick={() => openDialog('share', topic)}>{$t('共享成员')}</button>
    {#if canMigrate(topic.id)}<button role="menuitem" onclick={() => openDialog('migrate', topic)}>{$t('迁移主题')}</button>{/if}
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
    {#if editable(topic.id)}
    <button role="menuitem" onclick={() => { openDialog('rename', topic); }}>{$t("重命名主题")}</button>
    <button role="menuitem" onclick={() => { openIconPicker(topic); }}>{$t("设置主题图标")}</button>
    {/if}
    <button role="menuitem" onclick={() => { toggleTopicAggregation(topic); }}>{$t(excludedProjectIds.has(topic.id) ? "加入全部待办" : "退出全部待办")}</button>
    {@render serviceActions(topic)}
    {#if owner(topic.id)}
      <button role="menuitem" onclick={() => void retireTopic(topic, true)}>{$t("归档主题")}</button>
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
    {#each availableTopics as topic (topic.id)}
      <button role="menuitem" class:crumb-current={active?.topic.id === topic.id} onclick={() => { const target = topic; crumbMenu = null; void openTopic(target); }}><span>{topic.name}</span></button>
    {/each}
    <button role="menuitem" onclick={() => { crumbMenu = null; void openBlankDraft(); }}><span>{$t("新建主题")}</span></button>
  </div>
{/if}

{#if toast}
  {#key toast}
    <Toast message={toast.message} close={() => toast = null} inert={updateInstalling || topicActionBusy || backupBusy}
      undo={toast.undoable ? () => {
        if (!updateInstalling && !topicActionBusy && !backupBusy) { editor?.undo(); toast = null; }
      } : undefined} />
  {/key}
{/if}

{#if dialog}
  <div class="modal-backdrop" role="presentation">
    <div class="modal" class:inbox-modal={dialog === 'inbox'} class:settings-modal={settingsDialog || dialog === 'share'} class:preferences-modal={settingsDialog} class:wide={dialog === 'conflict' || dialog === 'recovery'} role="dialog" aria-modal="true" aria-labelledby={dialog === 'share' ? 'tr-share-heading' : 'dialog-title'} tabindex="-1"
      use:modalFocus use:dismissOnOutsidePress={dismissDialog}>
      <button class="modal-close icon-button" aria-label={$t("关闭对话框")} disabled={updateInstalling || topicActionBusy || importBusy || backupBusy} onclick={() => dialog = null}><svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg></button>
      {#if dialog === 'import'}
        <h2 id="dialog-title">{$t("导入文档")}</h2>
        {#if unimportedLegacySources.length > 0}
          <section class="import-section">
            <div class="import-section-head">
              <h3>{$t("旧版来源")}</h3>
              <button type="button" disabled={importBusy} onclick={toggleAllLegacy}>{$t(selectedLegacyKeys.length === unimportedLegacySources.length ? "取消全选" : "全选")}</button>
            </div>
            <div class="import-list">
              {#each unimportedLegacySources as source, index (source.key)}
                <div class="import-item">
                  <input id="legacy-source-{index}" type="checkbox" disabled={importBusy} checked={selectedLegacyKeys.includes(source.key)} onchange={() => toggleLegacySelection(source.key)}/>
                  <label class="import-item-body" for="legacy-source-{index}">
                    <span class="import-item-head">
                      <strong>{source.name}</strong>
                      {#if source.archived}<span class="import-item-tag">{$t("已归档")}</span>{/if}
                    </span>
                    <span class="import-item-path" title={source.path}>{source.path}</span>
                  </label>
                  <button type="button" class="import-item-remove" disabled={importBusy} aria-label={$t("删除旧版来源 {name}", { name: source.name })} title={$t("仅删除来源记录，保留原文件")} onclick={() => removeLegacySource(source)}>{$t("删除")}</button>
                </div>
              {/each}
            </div>
          </section>
        {/if}
        <section class="import-section">
          <div class="import-section-head">
            <h3>{$t("选择文件")}</h3>
          </div>
          <div class="file-buttons">
            <button type="button" disabled={importBusy} onclick={() => void pickImportFiles()}>{$t("选择 Markdown 或 ZIP 文件")}</button>
          </div>
          {#if pendingImportFiles.length > 0}
            <div class="import-list">
              {#each pendingImportFiles as item (item.id)}
                <div class="import-item">
                  <input type="checkbox" disabled={importBusy} bind:checked={item.checked} aria-label={item.name}/>
                  <span class="import-item-body">
                    <span class="import-item-head">
                      <strong>{item.name}</strong>
                      {#if !android || /\.(md|markdown|txt|zip)$/i.test(item.path ?? '')}
                        <span class="import-item-tag">{item.kind === 'zip' ? 'ZIP' : 'MD'}</span>
                      {/if}
                    </span>
                    {#if item.path}<span class="import-item-path" title={item.path}>{item.path}</span>{/if}
                  </span>
                  <button type="button" class="import-item-remove" disabled={importBusy} onclick={() => pendingImportFiles = pendingImportFiles.filter(candidate => candidate.id !== item.id)}>{$t("移除")}</button>
                </div>
              {/each}
            </div>
          {/if}
        </section>
        <div class="modal-actions">
          <button type="button" disabled={importBusy} onclick={() => dialog = null}>{$t("取消")}</button>
          <button type="button" class="primary" disabled={importBusy || selectedImportCount === 0} onclick={() => void runBatchImport()}>{$t("导入所选（{count}）", { count: selectedImportCount })}</button>
        </div>
      {:else if dialog === 'rename'}
        <h2 id="dialog-title">{$t("重命名主题")}</h2><label>{$t("主题名称")}<input bind:value={topicNameInput} onkeydown={event => { if (event.key === 'Enter' && !event.isComposing) { event.preventDefault(); void renameTopic(); } }}/></label><button class="primary" disabled={topicActionBusy || !topicNameInput.trim()} onclick={() => void renameTopic()}>{$t("保存名称")}</button>
      {:else if dialog === 'icon'}
        <ProjectIconPicker projectName={iconTarget?.name ?? ''} icon={iconTarget?.icon} {mobile} onSelect={icon => void saveTopicIcon(icon)} onReset={() => void saveTopicIcon(null)}/>
      {:else if dialog === 'remove'}
        <h2 id="dialog-title">{$t('删除「{name}」主题？', { name: removeTarget?.name ?? '' })}</h2><p>{removeTarget && connectionFor(removeTarget.id)?.remote ? $t('将从远端服务永久删除该主题及其编辑记录。') : $t("将从本机主题库永久删除该主题及其编辑记录。")}</p><div class="modal-actions"><button onclick={() => dialog = null}>{$t("取消")}</button><button class="primary" disabled={topicActionBusy} onclick={() => void removeTopic()}>{$t("删除主题")}</button></div>
      {:else if dialog === 'archived-topics'}
        <h2 id="dialog-title">{$t("归档主题列表")}</h2><p class="muted">{$t("恢复后，主题会重新显示在左侧列表中。")}</p>
        <div class="archived-project-list">
          {#each archivedTopics as topic (topic.id)}
            <div class="archived-project-row">
              <button title={topicTitle(topic)} onclick={() => { dialog = null; void openTopic(topic, undefined, undefined, { allowArchived: true }); }}>{topic.name}</button>
              {#if owner(topic.id)}<button aria-label={$t("恢复主题：{name}", { name: topic.name })} onclick={() => void restoreTopic(topic)}>{$t("恢复")}</button>{/if}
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
      {:else if dialog === 'share' && serviceTarget && shareConnection && owner(serviceTarget.id)}
        <SharePanel topicId={shareId} topicName={serviceTarget.name} remote={shareConnection.remote}
          topicServiceKey={serviceScopeKey(shareConnection.remote, shareConnection.profile.id)}
          expectedServiceKey={shareConnection.id} currentProfile={shareConnection.profile} serviceLabel={serviceLabel(shareConnection)}
          onMembersChange={() => { if (serviceTarget?.id === active?.topic.id) void rows?.refresh(); }} />
      {:else if dialog === 'migrate' && serviceTarget}
        <h2 id="dialog-title">{$t('迁移主题')}</h2>
        <p>{$t('将「{name}」的正文与归档复制到目标服务。原主题、评论和委托记录保留在原处。', { name: serviceTarget.name })}</p>
        <label>{$t('目标服务')}
          <select bind:value={destination} disabled={topicActionBusy}>
            <option value="" disabled>{$t('选择目标服务')}</option>
            {#each destinations as item (item.id)}<option value={item.id}>{serviceLabel(item)}</option>{/each}
          </select>
        </label>
        <div class="modal-actions">
          <button disabled={topicActionBusy} onclick={() => dialog = null}>{$t('取消')}</button>
          <button class="primary" disabled={topicActionBusy || !destination} onclick={migrateTopic}>{$t('迁移主题')}</button>
        </div>
      {:else if settingsDialog}
        {#snippet archivePanel()}
          {#if panelAccount}
            {@const library = currentLibrary}
            {#key panelAccount}
              <ArchiveSettings client={panelAccount} disabled={backupBusy || offlineServices.has(panelAccount.serviceId)}
                beforeClear={ids => prepareArchiveCleanup(library, ids)}
                onCleared={ids => refreshClearedTopics(library, ids)} />
            {/key}
          {/if}
        {/snippet}
        <SettingsPanel bind:this={settingsPanel} startPage={dialog === 'profile' ? 'account' : dialog === 'updates' ? 'updates' : settingsTarget} onInstalled={completeStep}
          archivePanel={native && panelAccount ? archivePanel : undefined}
          restoreGuide={guide?.dismissed && !guideFinished ? restoreGuide : undefined}
          showServices={native && vaultLoaded} showAgents={native && !!selectedConnection}
          bind:preferences={config.preferences} {themes} {selectedTheme} material={selectedWindowMaterial} {desktop} {configReady}
          importBusy={themeImportBusy} exportBusy={themeExportBusy} canRemoveTheme={config.customThemes?.some(theme => theme.id === selectedTheme.id) ?? false}
          onImport={importTheme} onExport={exportThemeTemplate} onRemove={removeTheme}
          updateSummary={updateNotice || packageInfo.version}
          {showCliTools} backups={backupController} {backupBusy}>
          {#snippet servicePanel(page: 'account' | 'services')}
            <ServicePanel {page} {desktop} {connections} {localProfile}
              {directory} {initialInvite} activeConnectionId={activeAccountId}
              onUseService={useService} onRenameService={renameService} onRemoveService={removeService}
              {beforeLeave} onRefresh={refreshService}
              onUseConnection={useConnection}
              onConnectionsChange={changeConnections}
              onSessionsRevoked={removeRevokedSessions}
              agentRegistrationEnabled={agentRegistration?.serviceId === selectedConnection?.id ? agentRegistration?.enabled : undefined}
              onSetAgentRegistration={desktop ? setAgentRegistration : undefined}
              onProfileUpdated={({ connectionId, profile }) => { if (connectionId === LOCAL_CONNECTION_ID) localProfile = profile; }} />
          {/snippet}
          {#snippet agentPanel()}
            {#if selectedConnection}
              {#key selectedConnection}
                <AgentPanel remote={selectedConnection.remote} serviceKey={selectedConnection.id}
                  registeredAgentId={registeredAgents.get(selectedConnection.id)}
                  onAgentsChange={agents => {
                    if (agents.some(agent => agent.hasValidCredential)) completeStep('agent');
                    if (selectedConnection?.id === activeConnection?.id) void rows?.refresh();
                  }} />
              {/key}
            {/if}
          {/snippet}
          {#snippet updatePanel()}
            <UpdatePanel supported={native} {mobile} currentVersion={packageInfo.version} status={updateStatus}
              autoCheck={config.preferences.autoCheckUpdates ?? true} autoDownload={config.preferences.autoDownloadUpdates ?? true}
              onCheck={checkUpdates} onDownload={() => { void updater?.download(); }}
              onInstall={() => { void updater?.install(); }} onRetry={() => updateStatus.retry === 'check' ? checkUpdates() : updater?.retry()} onPreferences={updatePreferences}
              onOpenLink={url => void openDocumentLink(url)}/>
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
        <p class="eyebrow">{$t("外部修改")}</p><h2 id="dialog-title">{$t("选择要保留的内容")}</h2><p class="muted">{$t("可先另存副本，再选择版本；也可以关闭此窗口，在编辑器中手动合并。")}</p>
        <div class="compare"><label>{$t("当前编辑")}<textarea readonly value={conflict?.local.text ?? active?.state.doc.toString()}></textarea></label><label>{$t("最新版本")}<textarea readonly value={conflict?.external.text ?? active?.status.external?.text}></textarea></label></div>
        <div class="modal-actions"><button onclick={() => exportMarkdown(conflict?.local.text)}>{$t("另存当前副本")}</button><button onclick={() => resolveConflict(false)}>{$t("选用最新版本")}</button><button class="primary" disabled={topicActionBusy || !(writable || conflict && activeTopic && canWrite(roles.get(activeTopic.id)))} onclick={() => resolveConflict(true)}>{$t("保留当前编辑")}</button></div>
      {:else if dialog === 'recovery'}
        <p class="eyebrow">{$t("编辑恢复")}</p><h2 id="dialog-title">{$t("发现一份未写入主题库的草稿")}</h2><p>{$t("草稿与当前主题内容均保留。恢复后可继续编辑，也可先另存草稿副本。")}</p>
        <div class="compare"><label>{$t("恢复草稿")}<textarea readonly value={recovery?.text}></textarea></label><label>{$t("主题库内容")}<textarea readonly value={recovery?.disk.text}></textarea></label></div>
        <div class="modal-actions"><button onclick={() => exportMarkdown(recovery?.text)}>{$t("另存草稿副本")}</button><button onclick={() => { dialog = null; }}>{$t("暂不恢复")}</button><button class="primary" disabled={!writable} onclick={recoverDraft}>{$t("恢复草稿继续编辑")}</button></div>
      {/if}
    </div>
  </div>
{/if}
