import { tick, untrack } from 'svelte';
import { SvelteSet } from 'svelte/reactivity';
import { clearDiscussionDrafts, type AssignmentSession, type Destination, type InboxEntry } from '../assignments';
import { localClient } from '../collaboration/client';
import { LOCAL_CONNECTION_ID, type ServiceConnection } from '../collaboration/connections';
import { getTaskAnchors } from '../editor';
import { errorMessage } from '../errors';
import { translate } from '../i18n';
import { taskIsArchived } from '../markdown';
import type { TopicPort } from '../topics';
import { topicErrorCode } from '../topics/errors';
import { disconnected } from './service-topics';
import { bindDiscussion } from './topic-discussion';
import type { TopicIndex } from './topic-index.svelte';
import { toSummary, type TopicSessions } from './topic-sessions.svelte';
import type { TopicSession } from './types';
import type { WorkspaceServices } from './workspace-services.svelte';

interface WorkspaceAssignmentsOptions {
  workspaceServices: WorkspaceServices;
  topicIndex: TopicIndex;
  topicSessions: TopicSessions;
  readonly activeConnection: ServiceConnection | null | undefined;
  readonly topics: TopicPort;
  readonly disposed: boolean;
  readonly backupBusy: boolean;
  readonly writebackBlocked: boolean;
  readonly screen: 'project' | 'all' | 'assignments';
  readonly dialog: string | null;
  hasCanvas: () => boolean;
  isUpdateInstalling: () => boolean;
  openForceEndDialog: () => void;
  closeDialog: () => void;
  completeStep: (step: 'comment' | 'mention' | 'delegate') => void;
  notify: (message: string) => void;
}

export type WorkspaceAssignments = ReturnType<typeof createWorkspaceAssignments>;

export function createWorkspaceAssignments(options: WorkspaceAssignmentsOptions) {
  const { workspaceServices, topicIndex, topicSessions, completeStep, notify } = options;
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
        if (options.disposed || accounts.get(key) !== session) throw disconnected();
        const result = await client.rpc<T>(action, params);
        if (options.disposed || accounts.get(key) !== session) throw disconnected();
        if (action === 'ack') void checkInbox(session);
        return result;
      },
    };
    accounts.set(key, session);
    return session;
  }

  function dropConnection(connectionId: string): void {
    const account = accounts.get(connectionId);
    if (!account) return;
    clearDiscussionDrafts(account);
    unread.delete(account.serviceId);
    accounts.delete(connectionId);
  }

  async function checkInbox(session: AssignmentSession): Promise<void> {
    try {
      const items = await session.rpc<InboxEntry[]>('inbox', { after: 0, limit: 1 });
      if (items.length) unread.add(session.serviceId);
      else unread.delete(session.serviceId);
    } catch (error) {
      if (topicErrorCode(error) !== 'UNAUTHORIZED' || options.disposed) return;
      const library = workspaceServices.libraryByPrefix(session.serviceId);
      if (library && workspaceServices.currentLibrary === library && accounts.get(library.connectionId) === session) {
        await library.offline.revoke(null, error);
      }
    }
  }

  function startInboxPolling(): (() => void) | void {
    const session = workspaceServices.selectedConnection && accountFor(workspaceServices.selectedConnection);
    if (!session) return;
    const refresh = () => {
      if (document.hidden || options.backupBusy || options.writebackBlocked) return;
      activityVersion++;
      void checkInbox(session);
    };
    untrack(refresh);
    const timer = setInterval(refresh, 30000);
    return () => clearInterval(timer);
  }

  function activityChanged(): void {
    activityVersion++;
    if (options.screen === 'all' || topicIndex.searchOpen) topicIndex.schedule();
    const connection = options.activeConnection;
    const account = connection && accountFor(connection);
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

  function bindActiveDiscussion(): (() => void) | void {
    const session = topicSessions.liveSession;
    const connection = options.activeConnection;
    const controller = topicSessions.editor;
    if (!session || !controller || !connection) return;
    const account = accountFor(connection);
    const id = session.topic.id;
    const role = workspaceServices.roleOf(id);
    const topic = workspaceServices.libraryFor(id)?.rawId(id) ?? id;
    if (!role || !account || offline || topicSessions.conflict) return;
    const current = () => !options.disposed && topicSessions.active === session && options.screen === 'project' &&
      topicSessions.getSession(id) === session && workspaceServices.roleOf(id) === role && accounts.get(connection.id) === account;
    const binding = bindDiscussion({
      account, topic, role, editor: controller, session, current,
      writable: () => workspaceServices.editable(id) && !session.topic.archived && !offline && !options.backupBusy &&
        !options.writebackBlocked && !options.hasCanvas() && !options.isUpdateInstalling(),
      report: error => discussionFailure(id, error),
      changed: activityChanged,
      onCommentPosted: mentionsAgent => {
        completeStep('comment');
        if (mentionsAgent) completeStep('mention');
      },
      onDelegated: missing => {
        completeStep('delegate');
        if (missing.length) notify(translate('已委托，以下图片未能加载：{names}', { names: missing.join('、') }));
      },
      confirmEnd: action => { forceEnd = action; options.openForceEndDialog(); },
    });
    rows = binding;
    untrack(() => void binding.refresh());
    return () => {
      binding.destroy();
      if (rows === binding) rows = null;
      if (options.dialog === 'assignment-settings' || options.dialog === 'force-end') options.closeDialog();
      forceEnd = null;
    };
  }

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
    const panel = options.dialog;
    const library = workspaceServices.libraryByPrefix(account.serviceId);
    if (account.serviceId !== (workspaceServices.currentLibrary?.prefix ?? LOCAL_CONNECTION_ID)) {
      throw new Error(translate('请先切换到该主题所属的服务。'));
    }
    const id = library?.virtualId(target.topic) ?? target.topic;
    let generation = topicSessions.getOpenGeneration();
    const current = () => !options.disposed && generation === topicSessions.getOpenGeneration() && options.dialog === panel &&
      panelAccount === account;
    let topic = topicSessions.topicSummaries.find(item => item.id === id);
    if (!topic) {
      const doc = await (library ?? options.topics).read(id);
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
      if (!panel) notify(translate('无法定位原待办。'));
      return false;
    }
    topicSessions.setMode(taskIsArchived(topicSessions.editor.model, item) ? 'archive' : 'todo');
    const position = topicSessions.editor.taskAnchors.find(item => item.id === target.task);
    if (!position) return false;
    options.closeDialog();
    topicIndex.closeSearch();
    topicSessions.editor.focusAt(position.from);
    if (target.commentId) {
      binding.discussion.focusComment(target.task, target.commentId);
      topicSessions.editor.setTaskComments(target.task, true);
    }
    return true;
  }

  function hasDiscussion(session: TopicSession): boolean {
    return rows?.session === session;
  }

  function rebindDiscussion(session: TopicSession): void {
    if (rows?.session === session) rows.rebind();
  }

  function refreshDiscussion(session?: TopicSession): boolean {
    if (!rows || session && rows.session !== session) return false;
    void rows.refresh();
    return true;
  }

  function destroyDiscussion(): void {
    rows?.destroy();
  }

  function confirmForceEnd(): void {
    forceEnd?.();
    forceEnd = null;
  }

  return {
    get activityVersion() { return activityVersion; },
    get rows() { return rows; },
    get hasForceEnd() { return !!forceEnd; },
    get panelAccount() { return panelAccount; },
    get hasUnread() { return hasUnread; },
    get offline() { return offline; },
    get canConfigure() { return canConfigure; },
    dropConnection, startInboxPolling, bindActiveDiscussion, activityChanged, discussionFailure,
    assignmentLabel, navigateTask, hasDiscussion, rebindDiscussion, refreshDiscussion, destroyDiscussion, confirmForceEnd,
  };
}
