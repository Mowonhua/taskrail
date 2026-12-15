<script lang="ts">
  import Toast from '../Toast.svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import { untrack } from 'svelte';
  import { errorMessage } from '../errors';
  import MentionText from './MentionText.svelte';
  import Avatar from './Avatar.svelte';
  import { language as t, states, timestamp } from './messages';
  import { acknowledgedThrough, pendingReads } from './panels';
  import type { InboxEntry, PanelProps } from './types';
  import './panels.css';

  let { session, version = 0, navigate, label }: PanelProps = $props();
  let entries = $state.raw<InboxEntry[]>([]);
  let read = $state.raw(untrack(() => pendingReads.get(session) ?? new Set<number>()));
  let error = $state('');
  let loaded = $state(false);
  let busy = $state(false);
  let pages = $state(1);
  let more = $state(false);
  let retry = $state(0);
  const markRead = $derived($t('标为已读', 'Mark as read'));
  const labels = $derived({
    mention: $t('提及了你', 'mentioned you'), reply: $t('回复了你', 'replied to you'),
    delivery: $t('已交付，待验收', 'delivered for review'), timeout: $t('委托已超时', 'Assignment timed out'),
    pending: $states.pending, cancelling: $states.cancelling, declined: $states.declined,
    cancelled: $states.cancelled, completed: $states.completed,
  });

  $effect(() => {
    version;
    retry;
    const { rpc } = session;
    const count = pages;
    let cancelled = false;
    async function load() {
      const result: InboxEntry[] = [];
      try {
        const limit = 50;
        for (let i = 0; i < count; i++) {
          const page = await rpc<InboxEntry[]>('inbox', { after: result.at(-1)?.id ?? 0, limit });
          if (cancelled) return;
          result.push(...page);
          more = page.length === limit;
          if (!more) break;
        }
        entries = result;
        loaded = true;
        error = '';
      } catch (cause) {
        if (cancelled) return;
        loaded = false;
        more = false;
        entries = [];
        error = errorMessage(cause);
      }
    }
    void load();
    return () => { cancelled = true; };
  });

  async function handle(item: InboxEntry, jump: boolean) {
    if (busy) return;
    const account = session;
    const { topic, task, assignmentId, commentId } = item;
    busy = true;
    error = '';
    try {
      if (jump && !await navigate({ topic, task, assignmentId, commentId })) {
        error = $t('无法定位原待办。', 'Could not locate the to-do.');
        return;
      }
      const next = new Set(pendingReads.get(account)).add(item.id);
      const through = acknowledgedThrough(entries, next);
      if (through !== undefined) {
        await account.rpc('ack', { through });
        entries = entries.filter(entry => entry.id > through);
        for (const id of next) if (id <= through) next.delete(id);
        retry++;
      }
      pendingReads.set(account, next);
      read = next;
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      busy = false;
    }
  }
</script>

<div class="assignment-panel inbox">
  {#if error}
    <Toast message={error} />
    <button class="text-button" type="button" onclick={() => { error = ''; retry++; }}>{$t('重试', 'Retry')}</button>
  {/if}
  {#if loaded && !entries.length}
    <div class="assignment-empty">{$t('暂无通知', 'No notifications')}</div>
  {/if}
  {#each entries as item (item.id)}
    {@const comment = item.comments.find(entry => entry.id === item.commentId)}
    {@const taskLabel = label?.(item.topic, item.task) || item.task}
    <div class="notification" class:read={read.has(item.id)}>
      <button type="button" class="assignment-link" disabled={busy} onclick={() => handle(item, true)}>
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
      {#if !read.has(item.id)}
        <button type="button" class="ack icon-button" title={markRead} aria-label={markRead}
          disabled={busy} onclick={() => handle(item, false)}>
          <ProjectIcon icon="lucide:check" />
        </button>
      {/if}
    </div>
  {/each}
  {#if more}<button class="text-button" type="button" disabled={busy} onclick={() => pages++}>{$t('加载更多', 'Load more')}</button>{/if}
</div>

<style>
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
  .read { color: var(--muted); }
  .read strong { font-weight: 400; }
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
