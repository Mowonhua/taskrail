<script lang="ts">
  import { onMount, tick } from 'svelte';
  import ProjectIcon from '../ProjectIcon.svelte';
  import ThemeSelect from '../ThemeSelect.svelte';
  import Toast from '../Toast.svelte';
  import ActionDialog from '../collaboration/ActionDialog.svelte';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import type { LiveClient } from '../live/protocol';

  type ArchiveTopic = { id: string; name: string; archived: boolean; days: number; revision: number; count: number };
  type Mode = 'clear' | 'retention';
  let { client, disabled, beforeClear, onCleared }: {
    client: LiveClient;
    disabled: boolean;
    beforeClear: (ids: string[]) => Promise<void>;
    onCleared: (ids: string[]) => Promise<void>;
  } = $props();

  let mode = $state<Mode>();
  let topics = $state.raw<ArchiveTopic[]>([]);
  let selected = $state<string[]>([]);
  let days = $state('');
  let busy = $state(false);
  let failed = $state(false);
  let message = $state('');
  let trigger: HTMLButtonElement;
  const locked = $derived(disabled || busy);
  const selection = $derived(new Set(selected));
  const chosen = $derived(topics.filter(topic => selection.has(topic.id)));
  const clearable = $derived(chosen.filter(topic => topic.count > 0));
  const affected = $derived(mode === 'clear' ? clearable : chosen);
  const count = $derived(clearable.reduce((sum, topic) => sum + topic.count, 0));
  const changesRetention = $derived(days !== '' && chosen.some(topic => topic.days !== Number(days)));
  const options = $derived([
    { value: '0', label: $t('永久保留') },
    ...[30, 90, 180, 365].map(days => ({ value: String(days), label: $t('{days} 天', { days }) })),
  ]);

  onMount(() => { void refresh(); });

  async function refresh(): Promise<boolean> {
    busy = true;
    failed = false;
    try {
      topics = await client.rpc<ArchiveTopic[]>('archive_topics', {});
      selected = chosen.map(topic => topic.id);
      return true;
    } catch (error) {
      failed = true;
      message = errorMessage(error);
      return false;
    } finally {
      busy = false;
    }
  }

  async function open(next: Mode, button: HTMLButtonElement): Promise<void> {
    if (locked || !chosen.length) return;
    trigger = button;
    message = '';
    if (!await refresh() || !chosen.length) return;
    if (next === 'clear' && !count) {
      message = $t('暂无可清理的归档任务');
      return;
    }
    days = chosen.every(topic => topic.days === chosen[0].days) ? String(chosen[0].days) : '';
    mode = next;
  }

  function close(): void {
    mode = undefined;
    void tick().then(() => trigger.focus());
  }

  async function confirm(): Promise<void> {
    if (locked || !mode || !affected.length || (mode === 'retention' && !changesRetention)) return;
    const targets = affected.map(({ id, revision }) => ({ topic: id, expectedRevision: revision }));
    busy = true;
    try {
      if (mode === 'clear') {
        const ids = affected.map(topic => topic.id);
        await beforeClear(ids);
        const removed = await client.rpc<number>('clear_archives', { topics: targets });
        await onCleared(ids);
        message = $t('已清理 {count} 个归档任务', { count: removed });
      } else {
        await client.rpc('set_archive_retentions', { topics: targets, days: Number(days) });
        message = $t('已更新所选主题的保留期限');
      }
    } catch (error) {
      message = errorMessage(error);
    } finally {
      await refresh();
      close();
    }
  }
</script>

<div class="archive-topics" tabindex="-1" data-first-field>
  {#if failed}
    <button type="button" class="tr-collab-btn" disabled={locked} onclick={refresh}>{$t('重试')}</button>
  {:else if !topics.length}
    <p class="settings-backup-empty" role="status">{$t(busy ? '正在加载…' : '暂无可管理的主题')}</p>
  {:else}
    <div class="topic-list">
      <label class="tr-collab-check topic-row heading">
        <input type="checkbox" aria-label={$t('全选')} disabled={locked}
          checked={chosen.length === topics.length} indeterminate={!!chosen.length && chosen.length < topics.length}
          onchange={event => selected = event.currentTarget.checked ? topics.map(topic => topic.id) : []} />
        <span>{$t('主题名称')}</span>
        <span>{$t('归档数')}</span>
        <span>{$t('保留期限')}</span>
      </label>
      {#each topics as topic (topic.id)}
        <label class="tr-collab-check topic-row">
          <input type="checkbox" value={topic.id} bind:group={selected} disabled={locked} />
          <span class="topic-name">{topic.name}{#if topic.archived}<span class="archived">{$t('已归档')}</span>{/if}</span>
          <span>{topic.count}</span>
          <span>{options.find(option => option.value === String(topic.days))?.label}</span>
        </label>
      {/each}
    </div>
    <div class="archive-actions">
      <span>{#if chosen.length}{$t('已选 {count} 个主题', { count: chosen.length })}{/if}</span>
      <button type="button" class="tr-collab-btn" disabled={locked || !chosen.length}
        onclick={event => open('retention', event.currentTarget)}>
        <ProjectIcon icon="lucide:clock" />{$t('设置保留期限')}
      </button>
      <button type="button" class="tr-collab-btn tr-collab-btn-danger" disabled={locked || !count}
        onclick={event => open('clear', event.currentTarget)}>
        <ProjectIcon icon="lucide:trash-2" />{$t('清理归档任务')}
      </button>
    </div>
  {/if}
</div>

{#if mode}
  <ActionDialog title={$t(mode === 'clear' ? '清理归档任务' : '设置保留期限')}
    {busy} {close} showCloseButton={false}>
    {#if mode === 'clear'}
      <p class="warning">{$t('将永久删除所选主题中的 {count} 个归档任务。', { count })}</p>
    {:else}
      <ThemeSelect inline id="archive-retention" label={$t('保留期限')} placeholder={$t('选择保留期限')}
        {options} bind:value={days} disabled={locked} />
    {/if}
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" data-first-field disabled={busy} onclick={close}>{$t('取消')}</button>
      <button type="button" class="tr-collab-btn" class:tr-collab-btn-danger={mode === 'clear'}
        class:tr-collab-btn-primary={mode === 'retention'}
        disabled={locked || (mode === 'retention' && !changesRetention)} onclick={confirm}>
        {$t(mode === 'clear' ? '永久删除' : '保存')}
      </button>
    </div>
  </ActionDialog>
{/if}

{#if message}<Toast {message} />{/if}

<style>
  .archive-topics { outline: none; }
  .topic-list { max-height: clamp(150px, 88dvh - 200px, 440px); overflow-y: auto; overscroll-behavior: contain; }
  .topic-list label.topic-row {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr) 64px 90px;
    gap: 12px;
    padding: 10px 8px;
    min-height: 46px;
    font-size: 13px;
    font-variant-numeric: tabular-nums;
    border-bottom: 1px solid var(--divider-color, var(--line));
  }
  .topic-row > span:nth-last-child(-n+2) { text-align: right; }
  .topic-list label.heading {
    position: sticky;
    top: 0;
    background: var(--surface);
    color: var(--muted);
    font-size: 12px;
    min-height: 36px;
    padding-block: 6px 10px;
  }
  .topic-row:not(.heading):hover { background: var(--control-hover-background, var(--hover)); }
  .heading input:indeterminate::after { content: ''; width: 10px; height: 2px; background: var(--accent); }
  .topic-name { color: var(--ink); overflow-wrap: anywhere; line-height: 1.55; }
  .archived { margin-inline-start: 8px; color: var(--muted); font-size: 11px; white-space: nowrap; }
  .archive-actions { display: flex; flex-wrap: wrap; align-items: center; gap: 8px; padding-top: 16px; }
  .archive-actions > span { margin-right: auto; font-size: 12px; color: var(--muted); }
  .archive-actions button { min-height: 36px; font-size: 13px; }
  .archive-actions :global(.project-icon) { color: inherit; }
  .warning { margin: 0 0 20px; }
  @media (max-width: 680px) {
    .topic-list { max-height: max(150px, var(--mobile-height, 100dvh) - 316px); }
  }
  @container (max-width: 460px) {
    .topic-list label.topic-row { grid-template-columns: auto minmax(0, 1fr) 52px 74px; gap: 8px; padding-inline: 2px; }
    .archive-actions > span { display: none; }
    .archive-actions button { flex: 1 1 auto; min-height: 44px; white-space: normal; }
  }
</style>
