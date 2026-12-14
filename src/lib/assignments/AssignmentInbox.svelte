<script lang="ts">
  import Toast from '../Toast.svelte';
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

<div class="assignment-panel">
  {#if error}
    <Toast message={error} />
    <button type="button" onclick={() => { error = ''; retry++; }}>{$t('重试', 'Retry')}</button>
  {/if}
  {#if loaded && !entries.length}
    <div class="assignment-empty">{$t('暂无通知', 'No notifications')}</div>
  {/if}
  {#each entries as item (item.id)}
    {@const comment = item.comments.find(entry => entry.id === item.commentId)}
    <div class="notification" class:read={read.has(item.id)}>
      <button type="button" class="assignment-link" disabled={busy} onclick={() => handle(item, true)}>
        {#if comment}<Avatar profile={comment.author} small />{/if}
        <span class="assignment-text">
          <span>{comment?.author.name ?? ''} {labels[item.kind]}</span>
          {#if comment}<span class="assignment-title"><MentionText body={comment.body} spans={comment.mentionSpans} /></span>{/if}
          <span class="assignment-meta">
            <span class="assignment-title">{label?.(item.topic, item.task) || item.task}</span>
            <time datetime={new Date(item.createdAt).toISOString()}>{$timestamp.format(item.createdAt)}</time>
          </span>
        </span>
      </button>
      {#if !read.has(item.id)}
        <button type="button" class="ack" disabled={busy} onclick={() => handle(item, false)}>
          {$t('标为已读', 'Mark as read')}
        </button>
      {/if}
    </div>
  {/each}
  {#if more}<button type="button" disabled={busy} onclick={() => pages++}>{$t('加载更多', 'Load more')}</button>{/if}
</div>

<style>
  .notification { display: flex; align-items: center; gap: 4px; }
  .read { color: var(--muted); }
  .ack { color: var(--muted); padding: 6px; font-size: 12px; border-radius: var(--control-radius, 5px); }
</style>
