<script module lang="ts">
  import { SvelteSet } from 'svelte/reactivity';
  import type { AssignmentSession } from './types';

  // 跳转会先关闭面板，重开时仍需共享待确认的已读项和进行中的请求。
  class InboxReads {
    pending = new SvelteSet<number>();
    pendingPages = 1;
    through = $state(0);
    busy = $state(false);
  }

  const sessions = new WeakMap<AssignmentSession, InboxReads>();

  function readsFor(session: AssignmentSession) {
    let reads = sessions.get(session);
    if (!reads) {
      reads = new InboxReads();
      sessions.set(session, reads);
    }
    return reads;
  }
</script>

<script lang="ts">
  import { untrack } from 'svelte';
  import Toast from '../Toast.svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { errorMessage } from '../errors';
  import MentionText from './MentionText.svelte';
  import Avatar from './Avatar.svelte';
  import { language as t, states, timestamp } from './messages';
  import { acknowledgedThrough } from './panels';
  import type { InboxEntry, PanelProps } from './types';
  import './panels.css';

  let { session, version = 0, navigate, label }: PanelProps = $props();
  let fetched = $state.raw<InboxEntry[]>([]);
  const reads = $derived(readsFor(session));
  const entries = $derived(fetched.filter(item => item.id > reads.through));
  const unread = $derived(entries.filter(item => !reads.pending.has(item.id)));
  let error = $state('');
  let loaded = $state(false);
  // 重开时覆盖之前处理过的页，才能在前面的未读项补齐后一起确认。
  let pages = $state(untrack(() => reads.pendingPages));
  let latestId = $state<number>();
  let more = $state(false);
  let retry = $state(0);
  const markRead = $derived($t('标为已读', 'Mark as read'));
  const markAllRead = $derived($t('全部已读', 'Mark all as read'));
  const labels = $derived({
    mention: $t('提及了你', 'mentioned you'), reply: $t('回复了你', 'replied to you'),
    delivery: $t('已交付，待验收', 'delivered for review'), timeout: $t('委托已超时', 'Assignment timed out'),
    pending: $states.pending, cancelling: $states.cancelling, declined: $states.declined,
    cancelled: $states.cancelled, completed: $states.completed,
  });

  $effect(() => {
    version;
    retry;
    const after = reads.through;
    const { rpc } = session;
    const count = pages;
    let cancelled = false;
    async function load() {
      const result: InboxEntry[] = [];
      const limit = 50;
      try {
        for (let i = 0; i < count; i++) {
          const page = await rpc<InboxEntry[]>('inbox', { after: result.at(-1)?.id ?? after, limit });
          if (cancelled) return;
          result.push(...page);
          if (page.length < limit) break;
        }
      } catch (cause) {
        if (cancelled) return;
        loaded = false;
        more = false;
        latestId = undefined;
        fetched = [];
        error = errorMessage(cause);
        return;
      }
      fetched = result;
      loaded = true;
      error = '';
      const lastId = result.at(-1)?.id;
      more = result.length === count * limit;
      latestId = more ? undefined : lastId;
      if (!more) return;

      // 满页时只取末尾一条。查不到确认边界时仍可翻页和逐条处理。
      try {
        const [latest] = await rpc<InboxEntry[]>('inbox', { after: lastId, limit: 1, newestFirst: true });
        if (cancelled) return;
        latestId = latest?.id ?? lastId;
        more = !!latest;
      } catch (cause) {
        if (!cancelled) error = errorMessage(cause);
      }
    }
    void load();
    return () => { cancelled = true; };
  });

  async function markAsRead(target: InboxEntry | 'all', jump = false) {
    if (reads.busy) return;
    const account = session;
    const state = reads;
    state.busy = true;
    error = '';
    try {
      if (target !== 'all' && jump) {
        const { topic, task, assignmentId, commentId } = target;
        if (!await navigate({ topic, task, assignmentId, commentId })) {
          error = $t('无法定位原待办。', 'Could not locate the to-do.');
          return;
        }
      }
      if (target !== 'all') {
        state.pending.add(target.id);
        state.pendingPages = pages;
      }
      const through = target === 'all' ? latestId : acknowledgedThrough(entries, state.pending);
      if (through !== undefined) {
        await account.rpc('ack', { through });
        state.through = through;
        if (latestId === through) latestId = undefined;
        if (target === 'all') {
          pages = 1;
          more = false;
        }
        for (const id of state.pending) if (id <= through) state.pending.delete(id);
      }
    } catch (cause) {
      if (target !== 'all') state.pending.delete(target.id);
      error = errorMessage(cause);
    } finally {
      if (!state.pending.size) state.pendingPages = 1;
      state.busy = false;
    }
  }
</script>

{#if latestId !== undefined && (more || unread.length)}
  <button type="button" class="ack-all" aria-label={markAllRead} title={markAllRead}
    disabled={reads.busy} onclick={() => markAsRead('all')}>
    <ProjectIcon icon="lucide:check-check" />
    <span>{markAllRead}</span>
  </button>
{/if}
<div class="assignment-panel inbox">
  {#if error}
    <Toast message={error} />
    {#if !loaded || latestId === undefined}
      <button class="text-button" type="button" onclick={() => { error = ''; retry++; }}>{$t('重试', 'Retry')}</button>
    {/if}
  {/if}
  {#if loaded && !unread.length && !more}
    <div class="assignment-empty">{$t('暂无通知', 'No notifications')}</div>
  {/if}
  {#each unread as item (item.id)}
    {@const comment = item.comments.find(entry => entry.id === item.commentId)}
    {@const taskLabel = label?.(item.topic, item.task) || item.task}
    <div class="notification">
      <button type="button" class="assignment-link" disabled={reads.busy} onclick={() => markAsRead(item, true)}>
        {#if comment}
          <Avatar profile={comment.author} />
        {:else}
          <span class="system-icon"><ProjectIcon icon="lucide:bell" /></span>
        {/if}
        <span class="assignment-text">
          <span class="headline">
            {#if comment}<strong class="assignment-title" title={comment.author.name}>{comment.author.name}</strong>{/if}
            <span>{labels[item.kind]}</span>
          </span>
          <time datetime={new Date(item.createdAt).toISOString()}>{$timestamp.format(item.createdAt)}</time>
          {#if comment}
            <span class="assignment-title preview"><MentionText body={comment.body} spans={comment.mentionSpans} /></span>
          {/if}
          <span class="assignment-title source" title={taskLabel}>{taskLabel}</span>
        </span>
      </button>
      <button type="button" class="ack icon-button" title={markRead} aria-label={markRead}
        disabled={reads.busy} onclick={() => markAsRead(item)}>
        <ProjectIcon icon="lucide:check" />
      </button>
    </div>
  {/each}
  {#if more}<button class="text-button" type="button" disabled={reads.busy} onclick={() => pages++}>{$t('加载更多', 'Load more')}</button>{/if}
</div>

<style>
  .ack-all {
    position: absolute;
    top: 12px;
    right: 54px;
    display: flex;
    align-items: center;
    gap: 5px;
    padding: 0 8px;
    height: 32px;
    font-size: 12px;
    color: var(--accent);
    border-radius: var(--control-radius, 5px);
  }
  .ack-all :global(.project-icon) { color: inherit; }
  :global(.mobile-platform) .ack-all { top: 6px; height: 44px; }
  @media (max-width: 400px) {
    .ack-all:lang(en) { min-width: 44px; justify-content: center; }
    .ack-all:lang(en) span { display: none; }
  }
  .inbox {
    overflow-y: auto;
    overscroll-behavior: contain;
    padding: 6px 10px;
    container-type: inline-size;
  }
  .inbox .assignment-empty { margin: 36px 0; text-align: center; }
  .notification {
    display: grid;
    grid-template-columns: minmax(0, 1fr) 40px;
    align-items: center;
    border-radius: var(--nav-radius, 5px);
  }
  .notification:is(:hover, :focus-within) { background: var(--hover); }
  .notification .assignment-link { padding: 14px 4px 14px 12px; gap: 12px; }
  .notification button:focus-visible { outline-offset: -2px; }
  .system-icon {
    display: grid;
    place-items: center;
    flex: none;
    width: 34px;
    height: 34px;
    border-radius: 50%;
    background: var(--accent-soft);
  }
  .notification .assignment-text {
    flex: 1;
    grid-template-columns: minmax(0, 1fr) auto;
    gap: 4px 12px;
    line-height: 20px;
  }
  .headline { display: flex; gap: 5px; font-size: 14px; }
  .headline strong { font-weight: 600; }
  .headline strong + span { flex: none; max-width: 75%; }
  time, .source { color: var(--muted); font-size: 12px; }
  .preview, .source { grid-column: 1 / -1; }
  .ack { justify-self: center; border-radius: var(--control-radius, 5px); }
  .ack :global(.project-icon) { color: var(--accent); }
  .ack:is(:hover, :focus-visible):not(:disabled) { background: var(--accent-soft); }
  @media (hover: hover) and (pointer: fine) {
    .notification:not(:hover, :focus-within) .ack :global(.project-icon) { display: none; }
    .notification:not(:hover, :focus-within) .ack::before {
      content: '';
      width: 7px;
      height: 7px;
      border-radius: 50%;
      background: var(--accent);
    }
  }
  @container (max-width: 410px) {
    .notification { grid-template-columns: minmax(0, 1fr) 44px; }
    .notification .assignment-link { padding-inline: 6px 0; gap: 8px; }
    .notification .assignment-text { grid-template-columns: minmax(0, 1fr); }
    time { order: 1; }
    .ack { width: 44px; height: 44px; }
  }
</style>
