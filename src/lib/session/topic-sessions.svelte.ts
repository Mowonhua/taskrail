import { isolateHistory } from '@codemirror/commands';
import { convertFileSrc } from '@tauri-apps/api/core';
import { tick, untrack } from 'svelte';
import { SvelteMap } from 'svelte/reactivity';
import { scanCanvasBlocks } from '../canvas/model';
import type { CanvasAssetPort, CanvasSession } from '../canvas/types';
import { localClient, type Role } from '../collaboration/client';
import { LOCAL_CONNECTION_ID, type ServiceConnection } from '../collaboration/connections';
import type { AppConfig, FilePort, ProjectView, RecoveryDraft, ViewMode } from '../contracts';
import { EditorController, getDocumentModel, getTaskAnchors, type TaskAnchor } from '../editor';
import { sourceVisibleRanges } from '../editor/source-scope';
import { errorMessage } from '../errors';
import { translate } from '../i18n';
import { applyRemoteDocument, showPresence, subscribeTopic, topicAssets } from '../live';
import {
  foldKey, getHiddenRanges, parseDocument, taskIsArchived, taskToggleChanges, type DocumentModel, type DocumentPartition,
} from '../markdown';
import { serializeProjectIcon, type ProjectIcon as IconReference } from '../project-icons';
import { resolveDocumentResource } from '../resource-paths';
import type { TopicDocument, TopicPort, TopicSummary } from '../topics';
import { topicErrorCode } from '../topics/errors';
import { createWordCounter } from '../word-count';
import { migrateTopicCopy } from './migrate-topic';
import { recoveryDraftDiffers, SaveCoordinator, type PersistedSnapshot } from './save-coordinator';
import { canWrite, disconnected, ServiceTopics } from './service-topics';
import type { TopicIndex } from './topic-index.svelte';
import { publishSelection, setTopicWritable } from './topic-permissions';
import { createStandaloneTopicState, sortTopics, toggleTaskInState, topicResourcePath } from './topic-transfer';
import type { AggregateResult, SearchResult, TaskResult, TopicSession } from './types';
import { topicScope, type WorkspaceServices } from './workspace-services.svelte';

interface TopicSessionsOptions {
  native: boolean;
  mobile: boolean;
  workspaceServices: WorkspaceServices;
  topicIndex: TopicIndex;
  readonly config: AppConfig;
  readonly files: FilePort;
  readonly topics: TopicPort;
  readonly topicsDir: string;
  readonly editorHost: HTMLDivElement;
  readonly compact: boolean;
  readonly disposed: boolean;
  readonly backupBusy: boolean;
  readonly writebackBlocked: boolean;
  readonly showServiceUnreachable: boolean;
  screen: 'project' | 'all' | 'assignments';
  sidebar: boolean;
  canvasAssets: CanvasAssetPort;
  hasCanvas: () => boolean;
  flushCanvas: () => Promise<boolean> | undefined;
  openCanvas: (session: CanvasSession) => void;
  hasOpenDialog: () => boolean;
  isSettingsDialogOpen: () => boolean;
  hasOpenMenu: () => boolean;
  onOpenProfileDialog: () => void;
  onOpenRecovery: () => void;
  onCloseDialog: (action?: 'rename' | 'icon' | 'remove') => void;
  onCloseTopicMenu: () => void;
  onOpenProject: (blank: boolean) => void;
  onTopicsRemoved: (ids: Set<string>, includesActive: boolean) => void;
  onFatal: (message: string) => void;
  onDestroyDiscussion: () => void;
  onActivityChanged: () => void;
  hasDiscussion: (session: TopicSession) => boolean;
  onRebindDiscussion: (session: TopicSession) => void;
  onRefreshDiscussion: (session?: TopicSession) => boolean;
  scheduleConfig: () => void;
  persistConfig: () => Promise<boolean>;
  notify: (message: string, undoable?: boolean) => void;
}

export type TopicSessions = ReturnType<typeof createTopicSessions>;

export function toSummary(doc: TopicDocument | TopicSummary): TopicSummary {
  const summary: TopicSummary = { id: doc.id, name: doc.name, archived: doc.archived, revision: doc.revision, updateOrder: doc.updateOrder };
  if (doc.icon !== undefined) summary.icon = doc.icon;
  return summary;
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

export function createTopicSessions(options: TopicSessionsOptions) {
  const { native, mobile, workspaceServices, topicIndex, canvasAssets, openCanvas, scheduleConfig, persistConfig, notify } = options;
  const sessions = new Map<string, TopicSession>();
  const topicLocks = new Map<string, Promise<unknown>>();
  // 会话必须与 Map、保存闭包共享同一对象；深层代理会让保存器读到代理前的旧 EditorState。
  let active = $state.raw<TopicSession | null>(null);
  let topicSummaries = $state<TopicSummary[]>([]);
  let pendingEdits = $state.raw<string[]>([]);
  const conflicts = new SvelteMap<string, { local: TopicDocument; external: TopicDocument }>();
  let recovery = $state<{ topic: TopicSummary; disk: PersistedSnapshot; text: string; anchors?: TaskAnchor[] } | null>(null);
  let topicActionBusy = $state(false);
  let version = $state(0);
  let pendingResume = $state.raw<{ id: string; generation: number }>();
  let editor: EditorController | undefined;
  let live: ReturnType<typeof subscribeTopic> | undefined;
  let switching = false;
  let openGeneration = 0;
  let resourceTopicId = '';
  let resourceDocumentPath = '';
  const aggregateBusyTopics = new Set<string>();

  const sortByUpdate = $derived(options.config.preferences.sortTopicsByUpdate ?? false);
  const orderedTopics = $derived(sortTopics(topicSummaries, options.config.pinnedTopicIds, options.config.topicOrder, sortByUpdate, sortByUpdate ? pendingEdits : undefined));
  const availableTopics = $derived(orderedTopics.filter(topic => !topic.archived));
  const archivedTopics = $derived(orderedTopics.filter(topic => topic.archived));
  const excludedProjectIds = $derived(new Set(options.config.excludedProjectIds ?? []));
  const aggregatedTopics = $derived(availableTopics.filter(topic => !excludedProjectIds.has(topic.id)));
  const activeTopic = $derived.by(() => { void version; return active?.topic ?? null; });
  const writable = $derived(!!activeTopic && workspaceServices.editable(activeTopic.id));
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

  const hasCachedActiveTopic = $derived(
    !workspaceServices.remoteTopicUnavailable && !!active && (active.saver.isPersisted || active.saver.hasLocalChanges),
  );
  const conflict = $derived(activeTopic && conflicts.get(activeTopic.id));
  const liveSession = $derived.by(() => {
    void version;
    return native && options.screen === 'project' && active?.saver.isPersisted ? active : null;
  });
  const countWords = createWordCounter();
  const characterCount = $derived(countWords(pageText));
  const counts = $derived.by(() => {
    void version;
    if (!active) return { todo: 0, archive: 0 };
    const model = getDocumentModel(active.state);
    const archived = model.tasks.filter(item => taskIsArchived(model, item)).length;
    return { todo: model.tasks.length - archived, archive: archived };
  });

  function setTopicSummaries(list: TopicSummary[]): void {
    topicSummaries = list;
  }

  function bumpOpenGeneration(): void {
    ++openGeneration;
  }

  function getOpenGeneration(): number {
    return openGeneration;
  }

  function getSession(id: string): TopicSession | undefined {
    return sessions.get(id);
  }

  function hasSession(id: string): boolean {
    return sessions.has(id);
  }

  function sessionStateFor(id: string) {
    return sessions.get(id)?.state;
  }

  function hasConflict(id: string): boolean {
    return conflicts.has(id);
  }

  function setPendingResume(id: string, generation: number): void {
    pendingResume = { id, generation };
  }

  function clearPendingResume(): void {
    pendingResume = undefined;
  }

  function waitTopicLocks() {
    return Promise.all(topicLocks.values());
  }

  function flushAll(): Promise<boolean[]> {
    return Promise.all([...sessions.values()].map(session => session.saver.flush()));
  }

  function checkExternalAll(): void {
    for (const session of sessions.values()) void session.saver.checkExternal();
  }

  function checkActiveExternalOnCanvasClose(): void {
    if (active && active.resourcePath === resourceDocumentPath) void active.saver.checkExternal();
  }

  function stopLive(): void {
    live?.stop();
  }

  function destroyEditor(): void {
    editor?.destroy();
    editor = undefined;
  }

  function freezeForReload(): void {
    for (const session of sessions.values()) session.saver.dispose();
    sessions.clear();
    stopLive();
    workspaceServices.pauseCurrent();
    options.onDestroyDiscussion();
    destroyEditor();
    active = null;
  }

  function dispose(): void {
    discardUntouchedDraft();
    for (const session of sessions.values()) session.saver.dispose();
    editor?.destroy();
  }

  function recordConflict(id: string, local: TopicDocument, external: TopicDocument): void {
    conflicts.set(id, { local, external });
    if (active?.topic.id === id && editor) setTopicWritable(editor.view, false);
  }

  function handleExternalSave(id: string, library: ServiceTopics, doc: TopicDocument): void {
    const session = sessions.get(id);
    if (session) void session.saver.checkExternal();
    else if (topicSummaries.some(item => item.id === id)) upsertTopicSummary(toSummary(library.scoped(doc)));
  }

  function refreshSummary(summary: TopicSummary): void {
    const session = sessions.get(summary.id);
    if (!session) upsertTopicSummary(summary);
    else void session.saver.checkExternal();
  }

  function applyRoleChange(id: string, role: Role): void {
    if (active?.topic.id === id && editor) {
      setTopicWritable(editor.view, workspaceServices.editable(id));
      if (!canWrite(role)) void active.saver.protectChanges().catch(error => notify(errorMessage(error)));
      active.state = editor.state;
    }
  }

  function consumePendingResume(): void {
    const pending = pendingResume;
    if (!pending || options.hasOpenDialog()) return;
    pendingResume = undefined;
    if (pending.generation !== openGeneration || !resumeAllowed()) return;
    const topic = availableTopics.find(item => item.id === pending.id);
    if (topic) untrack(() => void openTopic(topic, undefined, undefined, { resume: true }));
  }

  function upsertTopicSummary(summary: TopicSummary): void {
    if (options.disposed || !workspaceServices.inCurrentService(summary.id)) return;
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

  function watchTopic(session: TopicSession, controller: EditorController) {
    const id = session.topic.id;
    const port = workspaceServices.portFor(id);
    const library = port instanceof ServiceTopics ? port : undefined;
    const topic = library?.rawId(id) ?? id;
    const view = controller.view;
    const { saver } = session;
    const revision = () => Number(saver.diskSnapshot.revision);
    const current = () => !options.disposed && active === session && options.screen === 'project' && sessions.get(id) === session;
    const busy = () => switching || options.backupBusy || options.writebackBlocked || view.composing || options.hasCanvas();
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
        if (!current() || workspaceServices.roleOf(id) === role) return;
        workspaceServices.applyRole(id, role);
        void library?.offline.noteRole(topic, role).catch(error => { if (current()) notify(errorMessage(error)); });
      },
      onEvent: () => {
        if (!current()) return;
        if (library && (workspaceServices.clearOffline(library.prefix) || revision() < 0)) workspaceServices.replay(library);
        options.onActivityChanged();
        options.onRefreshDiscussion();
      },
      onPresence: cursors => { if (current()) showPresence(view, cursors, revision()); },
      onRevoked: error => {
        if (!current()) return;
        if (library) void library.offline.revoke(topic, error).catch(cause => notify(errorMessage(cause)));
        else removeTopics(new Set([id]));
      },
      onError: error => {
        if (!current()) return;
        if (library && topicErrorCode(error) === 'TOPIC_NETWORK') workspaceServices.markOffline(library.prefix);
      },
    });
    live = subscription;
    return () => {
      subscription.stop();
      if (live === subscription) live = undefined;
    };
  }

  function assetsFor(id: string): CanvasAssetPort {
    const port = workspaceServices.portFor(id);
    const path = topicResourcePath(options.topicsDir, id);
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
          throw new Error(translate('部分草稿尚未同步。'));
        }
        return assets.put(path, bytes, mime);
      },
    };
  }

  function removeTopics(ids: Set<string>): void {
    if (!ids.size) return;
    ++openGeneration;
    topicIndex.removeTopics(ids);
    if (active && ids.has(active.topic.id)) void options.flushCanvas();
    captureUI();
    pendingEdits = pendingEdits.filter(id => !ids.has(id));
    for (const id of ids) {
      const session = sessions.get(id);
      if (session) {
        session.saver.dispose();
        void session.saver.protectChanges().catch(error => notify(errorMessage(error)));
        sessions.delete(id);
      }
      workspaceServices.deleteRole(id);
      conflicts.delete(id);
    }
    const includesActive = !!active && ids.has(active.topic.id);
    options.onTopicsRemoved(ids, includesActive);
    if (recovery && ids.has(recovery.topic.id)) recovery = null;
    if (options.config.activeTopicId && ids.has(options.config.activeTopicId)) options.config.activeTopicId = null;
    topicSummaries = topicSummaries.filter(item => !ids.has(item.id));
    if (includesActive) {
      active = null;
      switching = false;
      const previous = options.screen;
      void openBlankDraft();
      options.screen = previous;
    }
    scheduleConfig();
    topicIndex.schedule();
  }

  async function flushBeforeSwitch(): Promise<void> {
    captureUI();
    for (const session of sessions.values()) {
      if (!await session.saver.flush()) {
        await session.saver.protectChanges();
        if (!session.saver.isPersisted) throw new Error(translate('请先处理未保存的编辑或恢复草稿。'));
      }
    }
  }

  async function onServiceSwitched(): Promise<void> {
    const ids = new Set([...sessions.keys(), ...topicSummaries.map(item => item.id)]);
    if (active) ids.add(active.topic.id);
    const wasOpen = options.sidebar;
    removeTopics(ids);
    if (workspaceServices.signedOut) {
      destroyEditor();
      options.screen = 'project';
      if (workspaceServices.isRemoteService) void workspaceServices.probeSignedOutService(workspaceServices.currentService, false);
    } else if (!active && options.screen === 'project') {
      await openBlankDraft();
    }
    options.sidebar = wasOpen;
    if (workspaceServices.signedOut) return;
    const resumeId = options.config.lastTopicByScope?.[workspaceServices.currentLibrary?.prefix ?? LOCAL_CONNECTION_ID];
    if (workspaceServices.currentLibrary && workspaceServices.selectedConnection) {
      resumeRemoteTopic(workspaceServices.selectedConnection, resumeId);
    } else {
      const generation = openGeneration;
      try {
        const listed = await options.topics.list();
        if (options.disposed || workspaceServices.currentLibrary || workspaceServices.signedOut) return;
        for (const topic of listed) upsertTopicSummary(topic);
        topicIndex.schedule();
        if (resumeId && generation === openGeneration) setPendingResume(resumeId, generation);
      } catch (error) { notify(errorMessage(error)); }
    }
  }

  function resumeRemoteTopic(connection: ServiceConnection, resumeId?: string) {
    const generation = openGeneration;
    void workspaceServices.refreshService(connection).then(() => {
      if (!options.disposed && resumeId && generation === openGeneration) setPendingResume(resumeId, generation);
    }).catch(error => { if (!options.disposed) notify(errorMessage(error)); });
  }

  async function onRetryRecovered(targetTopic: TopicSummary | null, prefix: string): Promise<void> {
    if (targetTopic && topicSummaries.some(item => item.id === targetTopic.id)) {
      workspaceServices.setRemoteTopicUnavailable(null);
      await openTopic(targetTopic);
    } else if (options.screen === 'project' && !hasCachedActiveTopic) {
      workspaceServices.setRemoteTopicUnavailable(null);
      const resumeId = options.config.lastTopicByScope?.[prefix];
      const candidate = availableTopics.find(item => item.id === resumeId);
      if (candidate) await openTopic(candidate, undefined, undefined, { resume: true });
      else await openBlankDraft();
    } else if (options.screen === 'all') {
      workspaceServices.setRemoteTopicUnavailable(null);
      void topicIndex.update();
    } else {
      workspaceServices.setRemoteTopicUnavailable(null);
    }
  }

  function resumeAllowed(): boolean {
    return !!active && !active.saver.isPersisted && !active.saver.hasLocalChanges &&
      !editor?.view.composing && !options.hasOpenDialog() && !topicIndex.searchOpen && !options.hasCanvas() && !options.hasOpenMenu() && options.screen === 'project';
  }

  function captureUI(): void {
    if (!active || !editor || switching) return;
    active.state = editor.state;
    active.ui = editor.getUIState();
    if (active.saver.isPersisted || active.saver.hasLocalChanges) {
      if (!active.topic.archived) {
        options.config.lastTopicByScope ??= {};
        options.config.lastTopicByScope[topicScope(active.topic.id)] = active.topic.id;
      }
      options.config.projectViews[active.topic.id] = active.topic.id.startsWith('r_')
        ? remoteView(active.ui, getDocumentModel(active.state), getTaskAnchors(active.state), active.topic.revision, false)
        : active.ui;
    }
  }

  function discardUntouchedDraft(): void {
    if (!active || active.saver.isPersisted || active.saver.hasLocalChanges) return;
    active.saver.dispose();
    sessions.delete(active.topic.id);
    workspaceServices.deleteRole(active.topic.id);
    active = null;
  }

  function ensureEditor(text: string, mode: ViewMode, taskAnchors: readonly TaskAnchor[], ui: ProjectView, resourcePath: string): void {
    resourceDocumentPath = resourcePath;
    if (!editor) {
      editor = new EditorController(options.editorHost, {
        text,
        mode,
        taskAnchors,
        onChange: documentChanged,
        onUIChange: editorUIChanged,
        onStatus: message => notify(message, message.includes(translate("可撤销"))),
        resolveResource: url => resolveResource(resourceTopicId, resourceDocumentPath, url),
        openLink: openDocumentLink,
        openCanvas,
        resolveCanvasImage: async asset => {
          const path = resourceDocumentPath;
          const bytes = await assetsFor(resourceTopicId).read(path, asset);
          return new Blob([bytes as BlobPart], { type: asset.mimeType });
        },
        headingAddEnabled: options.config.preferences.headingAdd ?? false,
        nativeSelection: mobile,
      });
    } else {
      editor.restoreState(editor.createState(text, mode, taskAnchors));
    }
    setTopicWritable(editor.view, workspaceServices.editable(resourceTopicId));
    editor.setUIState(ui);
  }

  function documentChanged(): void {
    if (options.backupBusy || options.writebackBlocked) return;
    if (switching || !active || !editor || !workspaceServices.editable(active.topic.id)) return;
    active.state = editor.state;
    active.ui = editor.getUIState();
    if (!active.saver.isPersisted && active.saver.hasLocalChanges) {
      sessions.set(active.topic.id, active);
      if (!topicSummaries.some(item => item.id === active!.topic.id)) {
        topicSummaries = [...topicSummaries, active.topic];
      }
      options.config.activeTopicId = active.topic.id;
    }
    active.saver.changed();
    version += 1;
    scheduleConfig();
    if (topicIndex.searchOpen || options.screen === 'all') topicIndex.schedule();
  }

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
    const ui = options.config.projectViews[doc.id];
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
    if (workspaceServices.signedOut) {
      if (!workspaceServices.signedOutUnreachable && !options.isSettingsDialogOpen()) options.onOpenProfileDialog();
      return;
    }
    if (options.compact) options.sidebar = false;
    if (topicActionBusy && active) return;
    ++openGeneration;
    workspaceServices.setRemoteTopicUnavailable(null);
    options.onOpenProject(true);
    if (active && !active.saver.isPersisted && !active.saver.hasLocalChanges) {
      await tick();
      if (!options.showServiceUnreachable) editor?.view.focus();
      return;
    }
    const generation = openGeneration;
    captureUI();
    discardUntouchedDraft();
    const rawId = crypto.randomUUID();
    const id = workspaceServices.currentLibrary?.virtualId(rawId) ?? rawId;
    const resourcePath = topicResourcePath(options.topicsDir, id);
    const ui: ProjectView = { mode: 'todo', cursor: 0, scrollTop: 0, folded: [] };
    const summary: TopicSummary = { id, name: translate('未命名主题'), archived: false, revision: 0 };
    switching = true;
    workspaceServices.setRole(id, 'owner');
    resourceTopicId = id;
    ensureEditor('', 'todo', [], ui, resourcePath);
    if (generation !== openGeneration) { switching = false; return; }
    const current: TopicSession = {
      topic: summary,
      resourcePath,
      state: editor!.state,
      ui,
      status: { kind: 'saved', message: translate("所有更改已保存") },
      saver: undefined as unknown as SaveCoordinator,
    };
    current.saver = createTopicSaver(current, { path: resourcePath, text: '', anchors: [], revision: '0' }, false, false);
    active = current;
    switching = false;
    version += 1;
    await tick();
    if (generation === openGeneration && !options.showServiceUnreachable) editor?.view.focus();
  }

  function createTopicSaver(
    current: TopicSession,
    snapshot: PersistedSnapshot,
    persisted: boolean,
    preserveRecovery: boolean,
  ): SaveCoordinator {
    return new SaveCoordinator({
      topic: {
        topics: workspaceServices.portFor(current.topic.id),
        id: current.topic.id,
        name: () => current.topic.name,
        icon: () => current.topic.icon,
        recoveryPath: current.resourcePath,
        recovery: options.files,
        persisted,
        onCreated: doc => {
          upsertTopicSummary(toSummary(doc));
          if (!doc.archived && active?.topic.id === doc.id) {
            options.config.activeTopicId = doc.id;
            scheduleConfig();
          }
          version += 1;
        },
        onSaved: doc => {
          const anchors = current.saver.diskSnapshot.anchors ?? [];
          if (options.hasDiscussion(current) && (anchors.length !== doc.anchors.length ||
            anchors.some((anchor, index) => anchor.id !== doc.anchors[index].id || anchor.parentId !== doc.anchors[index].parentId))) {
            options.onRefreshDiscussion();
          }
          upsertTopicSummary(toSummary(doc));
          topicIndex.invalidate(doc.id);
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
        return { text: getDocumentModel(state).text, anchors: getTaskAnchors(state) };
      },
      preserveRecovery,
      canReload: () => !options.backupBusy && !options.writebackBlocked
        && (active?.topic.id !== current.topic.id || !editor?.view.composing && !options.hasCanvas()),
      reload: (text, reason, anchors) => {
        if (!editor || options.disposed) return false;
        if (active === current) {
          switching = true;
          try {
            if (native && anchors && reason === 'external') {
              if (!applyRemoteDocument(editor.view, { text, anchors }, () => !options.hasCanvas())) return false;
            } else editor.setText(text, true, anchors);
            setTopicWritable(editor.view, workspaceServices.editable(current.topic.id));
            options.onRebindDiscussion(current);
            current.state = editor.state;
          } finally {
            switching = false;
          }
          if (!options.onRefreshDiscussion(current) && reason === 'external' &&
            workspaceServices.editable(current.topic.id) && !current.saver.hasProtectedRecovery) {
            editor.normalizeArchive();
          }
        } else {
          current.state = editor.createState(text, current.ui.mode, anchors);
        }
        topicIndex.invalidate(current.topic.id);
        version += 1;
        topicIndex.schedule();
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

  async function openTopic(topic: TopicSummary, position?: number, targetMode?: ViewMode, openOptions?: { allowArchived?: boolean; resume?: boolean }): Promise<void> {
    if (workspaceServices.signedOut) return;
    if (options.compact && !openOptions?.resume) options.sidebar = false;
    if (!workspaceServices.inCurrentService(topic.id) || (topic.archived && !openOptions?.allowArchived) || topicActionBusy) return;
    if (options.backupBusy || options.writebackBlocked) return;
    const generation = ++openGeneration;
    captureUI();
    workspaceServices.setRemoteTopicUnavailable(null);
    options.onOpenProject(false);
    try {
      const session = await runWithTopicLock(topic.id, async () => {
        if (generation !== openGeneration) return null;
        const existing = sessions.get(topic.id);
        if (native && (!workspaceServices.libraryFor(topic.id) || existing)) await workspaceServices.checkRole(topic.id);
        if (generation !== openGeneration) return null;
        if (existing) {
          if (native) await existing.saver.checkExternal();
          return existing;
        }
        const doc = await workspaceServices.portFor(topic.id).read(topic.id);
        if (generation !== openGeneration) return null;
        upsertTopicSummary(toSummary(doc));
        return buildSession(doc, generation, openOptions?.resume);
      });
      if (!session) return;
      if (generation !== openGeneration) { switching = false; return; }
      discardUntouchedDraft();
      switching = true; active = session;
      if (!session.topic.archived) {
        options.config.activeTopicId = session.topic.id;
      }
      resourceTopicId = topic.id;
      resourceDocumentPath = session.resourcePath;
      editor!.restoreState(session.state, resolveLocationUI(session, targetMode, position));
      setTopicWritable(editor!.view, workspaceServices.editable(topic.id));
      options.onRebindDiscussion(session);
      switching = false;
      version += 1; scheduleConfig();
      if (position !== undefined) {
        topicIndex.closeSearch();
        await tick();
        if (generation !== openGeneration) return;
        editor!.focusAt(position);
      }
      // 手机端切换主题不主动聚焦编辑器：软键盘会在切换瞬间弹出，遮住刚打开的正文。
      else if (!mobile) editor!.view.focus();
      if (generation !== openGeneration) return;
      if (workspaceServices.editable(topic.id) && !session.saver.hasProtectedRecovery) editor!.normalizeArchive();
      captureUI(); version += 1;
    } catch (error) {
      if (generation !== openGeneration) return;
      switching = false;
      if (workspaceServices.isRemoteService && topicErrorCode(error) === 'TOPIC_NETWORK') {
        workspaceServices.setRemoteTopicUnavailable(topic);
        return;
      }
      options.onFatal(errorMessage(error));
    }
  }

  async function buildSession(doc: TopicDocument, generation: number, resume = false): Promise<TopicSession | null> {
    const resourcePath = topicResourcePath(options.topicsDir, doc.id);
    let draft: RecoveryDraft | null = null;
    let recoveryWarning = '';
    try { draft = await options.files.loadRecovery(resourcePath); }
    catch (error) { recoveryWarning = translate("恢复草稿无法读取：{error}", { error: errorMessage(error) }); }
    if (generation !== openGeneration || options.backupBusy || options.writebackBlocked) return null;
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
      status: { kind: 'saved', message: translate("所有更改已保存") },
      saver: undefined as unknown as SaveCoordinator,
    };
    current.saver = createTopicSaver(current, baseline, true, !!recoveryWarning || draftDiffers);
    sessions.set(doc.id, current);
    if (draft && draftDiffers) {
      recovery = { topic: current.topic, disk: baseline, text: draft.text, anchors: draft.anchors };
      options.onOpenRecovery();
    }
    return current;
  }

  async function updateTopicMetadata(
    topicId: string,
    patch: { name: string; icon?: string | null; archived: boolean },
  ): Promise<TopicSummary> {
    if (!workspaceServices.editable(topicId)) throw disconnected();
    const session = sessions.get(topicId);
    if (session) {
      return session.saver.updateMetadata(patch);
    }
    return runWithTopicLock(topicId, async () => {
      const liveSession = sessions.get(topicId);
      if (liveSession) return liveSession.saver.updateMetadata(patch);
      const current = topicSummaries.find(item => item.id === topicId);
      const expectedRevision = current?.revision ?? (await workspaceServices.portFor(topicId).read(topicId)).revision;
      const updated = await workspaceServices.portFor(topicId).update({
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

  function resolveResource(id: string, path: string, url: string): string {
    if (id.startsWith('r_')) return /^(https?:|data:|#)/i.test(url) ? url : '';
    return native ? resolveDocumentResource(path, url, convertFileSrc) : url;
  }

  async function toggleAggregateTask(result: AggregateResult, group = false): Promise<void> {
    const topicId = result.projectId;
    if (result.locked || !workspaceServices.editable(topicId) || options.backupBusy || options.writebackBlocked || aggregateBusyTopics.has(topicId)) return;
    aggregateBusyTopics.add(topicId);
    topicIndex.clearPrompt();
    try {
      let completed = false;
      await runWithTopicLock(topicId, async () => {
        const port = workspaceServices.portFor(topicId);
        if (native) await workspaceServices.checkRole(topicId);
        if (!workspaceServices.editable(topicId) || workspaceServices.portFor(topicId) !== port) return;
        const session = sessions.get(topicId);
        if (session) {
          if (session.status.kind === 'conflict' || session.saver.hasProtectedRecovery) {
            notify(translate('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
            return;
          }
          const locked = await topicIndex.lockedTasks(topicId, getTaskAnchors(session.state));
          if (locked.has(result.taskId) || !workspaceServices.editable(topicId) || sessions.get(topicId) !== session) return;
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
            topicIndex.invalidate(topicId);
          } catch (error) {
            if (error instanceof Error && error.message.includes('TASK_GROUP_REQUIRED')) {
              topicIndex.aggregateGroupPrompt = result;
              return;
            }
            throw error;
          }
          return;
        }

        const resourcePath = topicResourcePath(options.topicsDir, topicId);
        const doc = await port.read(topicId);
        const draft = await options.files.loadRecovery(resourcePath);
        if (recoveryDraftDiffers(draft, { text: doc.text, anchors: doc.anchors })) {
          notify(translate('该主题存在未恢复草稿，请先打开主题处理。'));
          return;
        }
        if (doc.archived || (await topicIndex.lockedTasks(topicId, doc.anchors)).has(result.taskId) || !workspaceServices.editable(topicId)) return;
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
          topicIndex.invalidate(topicId);
          completed = true;
        } catch (error) {
          if (error instanceof Error && error.message.includes('TASK_GROUP_REQUIRED')) {
            topicIndex.aggregateGroupPrompt = result;
            return;
          }
          throw error;
        }
      });
      if (!topicIndex.aggregateGroupPrompt) await topicIndex.update();
      if (completed) {
        version += 1;
      }
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      aggregateBusyTopics.delete(topicId);
    }
  }

  async function locate(result: SearchResult | TaskResult): Promise<void> {
    const partition: DocumentPartition = 'partition' in result ? result.partition : (result.checked ? 'archive' : 'todo');
    const topic = topicSummaries.find(item => item.id === result.projectId);
    if (topic) {
      await openTopic(topic, result.from, partition, { allowArchived: 'topicArchived' in result ? result.topicArchived : false });
    }
  }

  async function prepareArchiveCleanup(library: ServiceTopics | undefined, selected: string[]): Promise<void> {
    for (const topic of selected) {
      const id = library ? library.virtualId(topic) : topic;
      const session = sessions.get(id);
      if (conflicts.has(id) || session?.saver.hasProtectedRecovery || (session && !await session.saver.flush())) {
        throw new Error(translate('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
      }
      if (library && await library.offline.draft(topic)) throw new Error(translate('部分草稿尚未同步。'));
      if (!session) {
        const draft = await options.files.loadRecovery(topicResourcePath(options.topicsDir, id));
        if (draft && recoveryDraftDiffers(draft, await workspaceServices.portFor(id).read(id))) {
          throw new Error(translate('该主题存在未恢复草稿，请先打开主题处理。'));
        }
      }
    }
    if (options.disposed || workspaceServices.signedOut || workspaceServices.currentLibrary !== library || options.backupBusy || options.writebackBlocked) throw disconnected();
  }

  async function refreshClearedTopics(library: ServiceTopics | undefined, selected: string[]): Promise<void> {
    if (options.disposed || workspaceServices.signedOut || workspaceServices.currentLibrary !== library) return;
    const ids = new Set(selected.map(topic => library ? library.virtualId(topic) : topic));
    for (const id of ids) {
      topicIndex.invalidate(id);
      await sessions.get(id)?.saver.checkExternal();
    }
    if ([...ids].some(id => !hasSession(id))) {
      for (const summary of await (library ?? options.topics).list()) {
        if (ids.has(summary.id) && !sessions.has(summary.id)) upsertTopicSummary(summary);
      }
    }
    topicIndex.schedule();
  }

  async function migrateTopic(source: TopicSummary | null, target: ServiceConnection | undefined): Promise<void> {
    if (!source || !target || !workspaceServices.owner(source.id) || topicActionBusy || options.backupBusy || options.writebackBlocked) return;
    const library = workspaceServices.libraryForConnection(target.id);
    if (target.remote && !library) return;
    topicActionBusy = true;
    captureUI();
    try {
      await runWithTopicLock(source.id, async () => {
        const port = workspaceServices.portFor(source.id);
        const session = sessions.get(source.id);
        if (session && (session.saver.hasProtectedRecovery || !await session.saver.flush())) {
          throw new Error(translate('该主题存在未处理的冲突或恢复草稿，请先打开主题处理。'));
        }
        const doc = await port.read(source.id);
        const draft = await options.files.loadRecovery(topicResourcePath(options.topicsDir, source.id));
        if (recoveryDraftDiffers(draft, doc)) throw new Error(translate('该主题存在未恢复草稿，请先打开主题处理。'));
        if (conflicts.has(source.id) || doc.revision < 0) throw new Error(translate('部分草稿尚未同步。'));
        await workspaceServices.checkRole(source.id);
        if (workspaceServices.portFor(source.id) !== port || !workspaceServices.owner(source.id) || options.disposed || options.writebackBlocked) throw disconnected();
        const raw = crypto.randomUUID();
        const id = library ? library.virtualId(raw) : raw;
        const assets = topicAssets(library?.client ?? localClient, raw, topicResourcePath(options.topicsDir, id));
        return migrateTopicCopy(doc, assetsFor(doc.id), library ?? options.topics, assets, options.topicsDir, id);
      });
      if (options.disposed) return;
      options.onCloseDialog();
      notify(translate('已复制到 {service}。', { service: workspaceServices.serviceLabel(target) }));
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  async function renameTopic(target: TopicSummary | null, nextName: string): Promise<void> {
    if (!target || !nextName || topicActionBusy) return;
    topicActionBusy = true;
    try {
      await updateTopicMetadata(target.id, { name: nextName, icon: target.icon ?? null, archived: target.archived });
      options.onCloseDialog('rename'); version += 1; topicIndex.schedule();
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  async function saveTopicIcon(target: TopicSummary | null, icon: IconReference | null): Promise<void> {
    if (!target || topicActionBusy) return;
    topicActionBusy = true;
    try {
      const value = icon ? serializeProjectIcon(icon) : null;
      await updateTopicMetadata(target.id, { name: target.name, icon: value, archived: target.archived });
      options.onCloseDialog('icon'); version += 1;
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  async function retireTopic(topic: TopicSummary, archive: boolean): Promise<void> {
    if (!workspaceServices.owner(topic.id) || topicActionBusy || !topicSummaries.some(item => item.id === topic.id)) return;
    options.onCloseTopicMenu(); topicActionBusy = true;
    captureUI();
    try {
      const session = sessions.get(topic.id);
      if (session && !await session.saver.flush()) {
        const message = translate("仍有未保存内容，请先处理保存失败或冲突，再归档或删除主题。");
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
          await workspaceServices.portFor(topic.id).remove(topic.id, expectedRevision);
          await options.files.clearRecovery(topicResourcePath(options.topicsDir, topic.id)).catch(() => {});
        });
      }
      ++openGeneration;
      session?.saver.dispose(); sessions.delete(topic.id);
      pendingEdits = pendingEdits.filter(id => id !== topic.id);
      topicIndex.invalidate(topic.id);
      if (!archive) {
        topicSummaries = topicSummaries.filter(item => item.id !== topic.id);
        delete options.config.projectViews[topic.id];
        if (options.config.excludedProjectIds?.includes(topic.id)) {
          const remaining = options.config.excludedProjectIds.filter(id => id !== topic.id);
          options.config.excludedProjectIds = remaining.length ? remaining : undefined;
        }
        if (options.config.pinnedTopicIds?.includes(topic.id)) {
          const remaining = options.config.pinnedTopicIds.filter(id => id !== topic.id);
          options.config.pinnedTopicIds = remaining.length ? remaining : undefined;
        }
        if (options.config.topicOrder?.includes(topic.id)) {
          const remaining = options.config.topicOrder.filter(id => id !== topic.id);
          options.config.topicOrder = remaining.length ? remaining : undefined;
        }
      }
      const replaceActive = active?.topic.id === topic.id;
      if (replaceActive) {
        active = null;
        if (options.config.activeTopicId === topic.id) options.config.activeTopicId = null;
      }
      options.onCloseDialog('remove');
      topicIndex.retireTopic(topic.id);
      topicActionBusy = false;
      const next = availableTopics[0];
      if (replaceActive && options.screen === 'project') {
        if (next) await openTopic(next);
        else await openBlankDraft();
      }
      await persistConfig();
      topicIndex.schedule();
    } catch (error) {
      notify(errorMessage(error));
    } finally { topicActionBusy = false; }
  }

  async function restoreTopic(topic: TopicSummary): Promise<void> {
    if (!workspaceServices.owner(topic.id) || topicActionBusy) return;
    topicActionBusy = true;
    try {
      const updated = await updateTopicMetadata(topic.id, { name: topic.name, icon: topic.icon ?? null, archived: false });
      topicIndex.schedule();
      if (!active || (!active.saver.isPersisted && !active.saver.hasLocalChanges)) {
        topicActionBusy = false;
        options.onCloseDialog();
        await openTopic(updated);
      }
    } catch (error) {
      notify(errorMessage(error));
    } finally {
      topicActionBusy = false;
    }
  }

  async function save(): Promise<void> {
    const flushing = options.flushCanvas();
    if (flushing && !await flushing) return;
    if (active && (active.saver.isPersisted || active.saver.hasLocalChanges)) {
      captureUI();
      await active.saver.flush();
    }
  }

  async function resolveConflict(keepLocal: boolean): Promise<void> {
    if (topicActionBusy || !active || options.hasCanvas() || editor?.view.composing) return;
    if (conflict) {
      const session = active;
      const id = session.topic.id;
      const library = workspaceServices.libraryFor(id);
      if (!library || keepLocal && !canWrite(workspaceServices.roleOf(id))) return;
      topicActionBusy = true;
      try {
        const resolved = await library.offline.resolve(library.rawId(id), conflict.external.revision, keepLocal ? 'local' : 'remote');
        if (active !== session || workspaceServices.libraryFor(id) !== library || options.disposed) return;
        conflicts.delete(id);
        const summary = toSummary(library.scoped(resolved));
        await session.saver.acceptExternal({
          path: session.resourcePath, text: resolved.text, anchors: resolved.anchors, revision: String(resolved.revision), summary,
        });
        upsertTopicSummary(summary);
        options.onCloseDialog();
      } catch (error) { notify(errorMessage(error)); }
      finally { topicActionBusy = false; }
      return;
    }
    const external = active.status.external;
    if (!external) return;
    try {
      if (keepLocal) await active.saver.keepLocal(external);
      else await active.saver.acceptExternal(external);
      options.onCloseDialog();
    } catch (error) { notify(errorMessage(error)); }
  }

  async function recoverDraft(): Promise<void> {
    if (!recovery || !active || !editor || !writable) return;
    if (recovery.topic.id !== active.topic.id) { notify(translate("请先切换到草稿所属主题再恢复。")); return; }
    editor.setText(recovery.text, false, recovery.anchors);
    active.state = editor.state;
    active.saver.changed(); options.onCloseDialog(); recovery = null; version += 1;
    editor.normalizeArchive();
  }

  async function openDocumentLink(url: string): Promise<void> {
    try {
      if (url.startsWith('#') && editor) {
        const slug = decodeURIComponent(url.slice(1)).toLocaleLowerCase();
        const heading = editor.model.headings.find(item => item.text.toLocaleLowerCase().replace(/\s+/g, '-') === slug);
        if (heading) editor.focusAt(heading.from);
        else notify(translate("未找到链接对应的章节"));
        return;
      }
      if (native) {
        const remote = resourceTopicId.startsWith('r_');
        const platform = await import('../files/tauri');
        if (/^(https?:|mailto:)/i.test(url) || url.startsWith('//')) { await platform.openExternalLink(url.startsWith('//') ? `https:${url}` : url); return; }
        if (remote) return;
        const path = resolveDocumentResource(resourceDocumentPath, url, path => path);
        await platform.openLocalDocument(path);
        return;
      }
      window.open(url, '_blank', 'noopener,noreferrer');
    } catch (error) { notify(errorMessage(error)); }
  }

  return {
    get active() { return active; },
    get editor() { return editor; },
    get switching() { return switching; },
    get version() { return version; },
    get topicSummaries() { return topicSummaries; },
    get sortByUpdate() { return sortByUpdate; },
    get orderedTopics() { return orderedTopics; },
    get availableTopics() { return availableTopics; },
    get archivedTopics() { return archivedTopics; },
    get excludedProjectIds() { return excludedProjectIds; },
    get aggregatedTopics() { return aggregatedTopics; },
    get activeTopic() { return activeTopic; },
    get writable() { return writable; },
    get activePersisted() { return activePersisted; },
    get mode() { return mode; },
    get previewMode() { return previewMode; },
    get saveStatus() { return saveStatus; },
    get hasUnsavedChanges() { return hasUnsavedChanges; },
    get conflict() { return conflict; },
    get liveSession() { return liveSession; },
    get hasCachedActiveTopic() { return hasCachedActiveTopic; },
    get characterCount() { return characterCount; },
    get counts() { return counts; },
    get recovery() { return recovery; },
    get topicActionBusy() { return topicActionBusy; },
    setTopicSummaries, upsertTopicSummary, getSession, sessionStateFor, hasConflict,
    bumpOpenGeneration, getOpenGeneration, captureUI, discardUntouchedDraft,
    openBlankDraft, openTopic, setMode, toggleSource, locate, assetsFor, resolveResource, openDocumentLink,
    watchTopic, stopLive, freezeForReload, dispose,
    save, flushAll, flushBeforeSwitch, waitTopicLocks, checkExternalAll, checkActiveExternalOnCanvasClose,
    applyRoleChange, recordConflict, handleExternalSave, refreshSummary,
    resumeRemoteTopic, clearPendingResume, consumePendingResume, onServiceSwitched, onRetryRecovered, removeTopics,
    renameTopic, saveTopicIcon, retireTopic, restoreTopic, toggleAggregateTask,
    resolveConflict, recoverDraft, migrateTopic, prepareArchiveCleanup, refreshClearedTopics,
  };
}
