<script lang="ts">
  import { errorMessage } from '../errors';
  import Avatar from './Avatar.svelte';
  import { language as t, states, timestamp } from './messages';
  import { groupedAssignments } from './panels';
  import type { Assignment, PanelProps } from './types';
  import './panels.css';

  let { session, version = 0, navigate, label }: PanelProps = $props();
  let groups = $state.raw<Assignment[][]>([]);
  let error = $state('');
  let retry = $state(0);
  const titles = $derived([$t('需要我处理', 'Needs my attention'), $states.running, $states.pending, $t('已结束', 'Ended')]);

  $effect(() => {
    version;
    retry;
    let cancelled = false;
    groupedAssignments(session).then(result => {
      if (cancelled) return;
      groups = result;
      error = '';
    }).catch(cause => {
      if (cancelled) return;
      groups = [];
      error = errorMessage(cause);
    });
    return () => { cancelled = true; };
  });

  async function jump(item: Assignment) {
    try {
      const ok = await navigate({ topic: item.topic, task: item.task, assignmentId: item.id, commentId: null });
      error = ok ? '' : $t('无法定位原待办。', 'Could not locate the to-do.');
    } catch (cause) {
      error = errorMessage(cause);
    }
  }
</script>

<div class="assignment-panel">
  {#if error}
    <div role="alert">{error} <button type="button" onclick={() => retry++}>{$t('重试', 'Retry')}</button></div>
  {/if}
  {#if groups.length && groups.every(group => !group.length)}
    <div class="assignment-empty">{$t('暂无委托', 'No assignments')}</div>
  {/if}
  {#each groups as group, index}
    {#if group.length}
      <h3>{titles[index]}</h3>
      {#each group as item (item.id)}
        <button type="button" class="assignment-link" onclick={() => jump(item)}>
          <Avatar profile={item.agent} small />
          <span class="assignment-text">
            <span class="assignment-title">{label?.(item.topic, item.task) || item.task}</span>
            <span class="assignment-meta">
              <span>{item.agent.name} {$states[item.state]}{item.timedOut ? $t('，已超时', ', timed out') : ''}</span>
              <time datetime={new Date(item.updatedAt).toISOString()}>{$timestamp.format(item.updatedAt)}</time>
            </span>
          </span>
        </button>
      {/each}
    {/if}
  {/each}
</div>
