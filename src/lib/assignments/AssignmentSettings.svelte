<script lang="ts">
  import { untrack } from 'svelte';
  import { errorMessage } from '../errors';
  import { canDelegate } from './assignment';
  import type { Discussion } from './discussion.svelte';
  import { language as t } from './messages';
  import { defaultShortcut, validShortcut } from './preferences';

  let { discussion, onSaved }: { discussion: Discussion; onSaved?: () => void | Promise<void> } = $props();
  const form = $state(untrack(() => structuredClone(discussion.preferences)));
  const agents = $derived(discussion.agents);
  let directoryAgent = $state('');
  const selected = $derived(agents.find(agent => agent.id === (directoryAgent || form.defaultAgentId))?.id ?? agents[0]?.id);
  let error = $state('');
  let saving = $state(false);
  let saved = $state(JSON.stringify(form));

  async function save() {
    error = '';
    if (!validShortcut(form.shortcut)) {
      error = $t('请使用组合键，例如 Mod-Alt-d。', 'Use a shortcut such as Mod-Alt-d.');
      return;
    }
    saving = true;
    try {
      discussion.savePreferences(form);
      saved = JSON.stringify(form);
      await onSaved?.();
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      saving = false;
    }
  }
</script>

{#if canDelegate(discussion.options.profile, discussion.role)}
  <form class="assignment-settings" onsubmit={event => { event.preventDefault(); void save(); }}>
    <label>
      {$t('默认 Agent', 'Default agent')}
      <select bind:value={form.defaultAgentId}>
        <option value="">{$t('不指定', 'None')}</option>
        {#if form.defaultAgentId && !agents.some(agent => agent.id === form.defaultAgentId)}
          <option value={form.defaultAgentId} disabled>{$t('不可用', 'Unavailable')}</option>
        {/if}
        {#each agents as agent (agent.id)}
          <option value={agent.id} disabled={agent.id === form.reviewer}>{agent.name}</option>
        {/each}
      </select>
    </label>
    <label>
      {$t('快捷委托键', 'Assignment shortcut')}
      <input type="text" bind:value={form.shortcut} placeholder={defaultShortcut} spellcheck="false" />
    </label>
    <label>
      {$t('验收 Agent', 'Review agent')}
      <select bind:value={form.reviewer} disabled={form.autoComplete}>
        <option value="">{$t('不指定', 'None')}</option>
        {#if form.reviewer && !agents.some(agent => agent.id === form.reviewer)}
          <option value={form.reviewer} disabled>{$t('不可用', 'Unavailable')}</option>
        {/if}
        {#each agents as agent (agent.id)}
          <option value={agent.id} disabled={agent.id === form.defaultAgentId}>{agent.name}</option>
        {/each}
      </select>
    </label>
    <label>
      {$t('交付后自动完成', 'Complete on delivery')}
      <input type="checkbox" disabled={!!form.reviewer} bind:checked={form.autoComplete} />
    </label>
    {#if agents.length}
      <label>
        {$t('工作目录', 'Working directory')}
        <span>
          <select value={selected} aria-label={$t('执行 Agent', 'Execution agent')}
            onchange={event => directoryAgent = event.currentTarget.value}>
            {#each agents as agent (agent.id)}
              <option value={agent.id}>{agent.name}</option>
            {/each}
          </select>
          <input type="text" aria-label={$t('工作目录', 'Working directory')}
            placeholder={$t('可选', 'Optional')} spellcheck="false"
            value={form.workDirs[selected] ?? ''} oninput={event => form.workDirs[selected] = event.currentTarget.value} />
        </span>
      </label>
    {/if}
    {#if error}<div role="alert">{error}</div>{/if}
    <button type="submit" disabled={saving || saved === JSON.stringify(form)}>{$t('保存', 'Save')}</button>
  </form>
{/if}

<style>
  .assignment-settings { display: grid; gap: 14px; min-width: 0; font-size: 13px; container-type: inline-size; }
  label { display: grid; grid-template-columns: minmax(110px, 1fr) minmax(0, 1.5fr); align-items: center; gap: 12px; }
  span { display: grid; grid-template-columns: minmax(70px, 1fr) minmax(0, 2fr); gap: 6px; }
  input:not([type=checkbox]), select {
    border-radius: var(--field-radius, 5px);
    padding: 6px 8px;
    background: var(--field-background, var(--surface));
    height: 34px;
    width: 100%;
  }
  input[type=checkbox], button { justify-self: end; accent-color: var(--accent); }
  button { padding: 6px 16px; background: var(--accent-soft); color: var(--accent); border-radius: var(--control-radius, 5px); }
  [role=alert] { color: var(--danger); }
  @container (max-width: 370px) {
    label:not(:has([type=checkbox])) { grid-template-columns: minmax(0, 1fr); gap: 5px; }
  }
</style>
