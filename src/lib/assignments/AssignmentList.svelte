<script lang="ts">
  import Toast from '../Toast.svelte';
  import { errorMessage } from '../errors';
  import ProjectIcon from '../ProjectIcon.svelte';
  import Avatar from './Avatar.svelte';
  import { language as t, states, timestamp } from './messages';
  import { groupedAssignments } from './panels';
  import type { Assignment, PanelProps } from './types';
  import './panels.css';

  let { session, version = 0, navigate, label }: PanelProps = $props();
  let groups = $state.raw<Assignment[][]>([]);
  let expanded = $state([true, true, true, false]);
  let error = $state('');
  let retry = $state(0);
  let loading = $state(true);
  const titles = $derived([$t('需要我处理', 'Needs my attention'), $states.running, $states.pending, $t('已结束', 'Ended')]);

  $effect(() => {
    version;
    retry;
    loading = true;
    let cancelled = false;
    groupedAssignments(session).then(result => {
      if (cancelled) return;
      groups = result;
      error = '';
    }).catch(cause => {
      if (cancelled) return;
      groups = [];
      error = errorMessage(cause);
    }).finally(() => {
      if (!cancelled) loading = false;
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

<div class="assignment-panel" aria-busy={loading}>
  {#if error}
    <Toast message={error} />
    <button type="button" onclick={() => { error = ''; retry++; }}>{$t('重试', 'Retry')}</button>
  {/if}
  {#if !groups.length && loading}
    <div class="assignment-empty" role="status">{$t('正在加载…', 'Loading…')}</div>
  {:else if groups.length && groups.every(group => !group.length)}
    <div class="assignment-empty">{$t('暂无委托', 'No assignments')}</div>
  {/if}
  {#each groups as group, index}
    {#if group.length}
      <h2>
        <button type="button" class="assignment-toggle" aria-expanded={expanded[index]}
          onclick={() => expanded[index] = !expanded[index]}>
          <ProjectIcon icon="lucide:chevron-right" />
          {titles[index]} <span>{group.length}</span>
        </button>
      </h2>
      {#each expanded[index] ? group : [] as item (item.id)}
        <button type="button" class="assignment-link" onclick={() => jump(item)}>
          <Avatar profile={item.agent} />
          <span class="assignment-text">
            <span class="assignment-title">{label?.(item.topic, item.task) || item.task}</span>
            <span class="assignment-meta">
              <span>{item.agent.name} {$states[item.state]}{item.timedOut ? $t('，已超时', ', timed out') : ''}</span>
              <time datetime={new Date(item.updatedAt).toISOString()}>{$timestamp.format(item.updatedAt)}</time>
            </span>
          </span>
          <ProjectIcon icon="lucide:arrow-up-right" />
        </button>
      {/each}
    {/if}
  {/each}
</div>
