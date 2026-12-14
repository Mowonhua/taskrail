<script lang="ts">
  import Toast from '../Toast.svelte';
  import { errorMessage } from '../errors';
  import type { Discussion } from './discussion.svelte';
  import { language as t, states, timestamp } from './messages';
  import type { Assignment, AssignmentDetail, AssignmentEvent } from './types';

  let { history, discussion, task }: { history: Assignment[]; discussion: Discussion; task: string } = $props();
  let entries = $state.raw<Map<string, AssignmentEvent[]>>(new Map());
  let error = $state('');
  let retry = $state(0);

  $effect(() => {
    const records = history;
    const { rpc } = discussion.options;
    retry;
    let cancelled = false;
    async function load() {
      const next = new Map<string, AssignmentEvent[]>();
      try {
        for (const item of records) {
          const detail = await rpc<AssignmentDetail>('assignment', { id: item.id });
          if (cancelled) return;
          next.set(item.id, detail.events);
        }
        entries = next;
        error = '';
      } catch (cause) {
        if (!cancelled) error = errorMessage(cause);
      }
    }
    void load();
    return () => { cancelled = true; };
  });
</script>

<aside>
  <strong>{$t('委托时间轴', 'Assignment history')}</strong>
  {#if error}
    <Toast message={error} />
    <button type="button" onclick={() => { error = ''; retry++; }}>{$t('重试', 'Retry')}</button>
  {/if}
  {#each history as item (item.id)}
    <ol>
      {#each entries.get(item.id) ?? [] as event}
        <li>
          {#if event.state === 'pending'}
            {event.actor.name} {$t('委托给', 'assigned to')} {item.agent.name}
          {:else if event.commentId && item.task === task}
            <button type="button" onclick={() => discussion.focusComment(task, event.commentId!)}>
              {event.actor.name} {$t('已交付', 'delivered')}{event.state === 'completed' ? $t('并自动完成', ' and auto-completed') : ''}
            </button>
          {:else}
            {event.actor.name} {$states[event.state]}
          {/if}
          {#if event.reason && event.state !== 'force_ended'}<div>{event.reason}</div>{/if}
          <time datetime={new Date(event.createdAt).toISOString()}>{$timestamp.format(event.createdAt)}</time>
        </li>
      {/each}
      {#if item.timedOut}<li>{$t('已超时', 'Timed out')}</li>{/if}
    </ol>
  {/each}
</aside>

<style>
  aside { font-size: 13px; padding-top: 4px; }
  strong { font-weight: 600; }
  ol { list-style: none; margin: 14px 0; padding: 0; }
  li { position: relative; padding: 0 0 14px 17px; }
  li:last-child { padding-bottom: 0; }
  li::before {
    content: ''; position: absolute; left: 1px; top: 7px; width: 7px; height: 7px;
    border-radius: 50%; background: var(--accent);
  }
  li:not(:last-child)::after {
    content: ''; position: absolute; left: 4px; top: 14px; bottom: -7px;
    width: 1px; background: var(--divider-color, var(--line));
  }
  button { padding: 0; color: var(--accent); text-align: left; }
  time { display: block; color: var(--muted); font-size: 12px; }
  @container (min-width: 580px) {
    aside { border-left: 1px solid var(--divider-color, var(--line)); padding-left: 16px; }
  }
</style>
