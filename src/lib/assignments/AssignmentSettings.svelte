<script lang="ts">
  import { untrack } from 'svelte';
  import { errorMessage } from '../errors';
  import { canDelegate } from './assignment';
  import type { Discussion } from './discussion.svelte';
  import { language as t } from './messages';
  import { platformCapabilities } from '../platform';

  const { desktop } = platformCapabilities();

  let { discussion, onSaved }: { discussion: Discussion; onSaved?: () => void | Promise<void> } = $props();
  const form = $state(untrack(() => structuredClone(discussion.preferences)));
  const agents = $derived(discussion.agents);
  let directoryAgent = $state('');
  const selected = $derived(agents.find(agent => agent.id === (directoryAgent || form.defaultAgentId))?.id ?? agents[0]?.id);
  let error = $state('');
  let browsing = $state(false);
  let saving = $state(false);
  let saved = $state(JSON.stringify(form));

  async function browse() {
    const agentId = selected;
    browsing = true;
    error = '';
    try {
      const { open } = await import('@tauri-apps/plugin-dialog');
      const path = await open({ directory: true, multiple: false });
      if (path) form.workDirs[agentId] = path;
    } catch (cause) {
      error = errorMessage(cause);
    } finally {
      browsing = false;
    }
  }

  async function save() {
    error = '';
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
    <label class="auto-complete">
      {$t('交付后自动完成', 'Complete on delivery')}
      <span class="settings-switch" class:settings-switch-disabled={!!form.reviewer}>
        <input type="checkbox" role="switch" disabled={!!form.reviewer} bind:checked={form.autoComplete} />
        <span class="settings-switch-track" aria-hidden="true"><span class="settings-switch-thumb"></span></span>
      </span>
    </label>
    {#if agents.length}
      <div class="directory">
        <label for="assignment-path">{$t('工作目录', 'Working directory')}</label>
        <select value={selected} aria-label={$t('执行 Agent', 'Execution agent')}
          onchange={event => directoryAgent = event.currentTarget.value}>
          {#each agents as agent (agent.id)}
            <option value={agent.id}>{agent.name}</option>
          {/each}
        </select>
        <div class="path file-buttons">
          <input id="assignment-path" type="text" placeholder={$t('可选', 'Optional')} spellcheck="false"
            value={form.workDirs[selected] ?? ''} oninput={event => form.workDirs[selected] = event.currentTarget.value} />
          {#if desktop}
            <button type="button" disabled={browsing} onclick={browse}>{$t('浏览', 'Browse')}</button>
          {/if}
        </div>
      </div>
    {/if}
    {#if error}<div role="alert">{error}</div>{/if}
    <div class="modal-actions">
      <button class="primary" type="submit" disabled={saving || browsing || saved === JSON.stringify(form)}>{$t('保存', 'Save')}</button>
    </div>
  </form>
{/if}

<style>
  .assignment-settings {
    display: grid;
    grid-template-columns: repeat(auto-fit, minmax(min(100%, 155px), 1fr));
    gap: 16px;
    font-size: 13px;
  }
  label { display: grid; gap: 7px; min-width: 0; }
  .auto-complete, .directory, .path, [role=alert], .modal-actions { grid-column: 1 / -1; }
  .auto-complete { display: flex; align-items: center; justify-content: space-between; }
  .settings-switch { position: relative; cursor: pointer; }
  .settings-switch-disabled { cursor: default; }
  .directory {
    display: grid;
    grid-template-columns: auto minmax(0, 1fr);
    align-items: center;
    border-top: 1px solid var(--line);
    padding-top: 16px;
    gap: 10px 16px;
  }
  .path { margin: 0; flex-wrap: nowrap; gap: 8px; }
  .path input { flex: 1; }
  .path button { flex: none; padding-block: 0; }
  input[type=text], select {
    min-width: 0;
    padding: 6px 8px;
    background: var(--field-background, var(--surface));
    height: 36px;
  }
  .modal-actions { margin-top: 4px; }
  [role=alert] { color: var(--danger); overflow-wrap: anywhere; }
</style>
