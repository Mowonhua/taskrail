<script lang="ts">
  import { t } from './i18n';
  import { onMount } from 'svelte';
  import { getCurrentWindow } from '@tauri-apps/api/window';
  import { errorMessage } from './errors';

  interface Props { onerror: (message: string) => void }
  let { onerror }: Props = $props();
  const window = getCurrentWindow();
  let maximized = $state(false);
  let focused = $state(true);

  async function operate(action: 'minimize' | 'toggleMaximize' | 'close'): Promise<void> {
    try { await window[action](); }
    catch (error) { onerror($t('窗口操作失败：{message}', { message: errorMessage(error) })); }
  }

  onMount(() => {
    let disposed = false;
    const listeners: (() => void)[] = [];
    let revision = 0;
    const refreshMaximized = async () => {
      const current = ++revision;
      try {
        const value = await window.isMaximized();
        if (!disposed && current === revision) maximized = value;
      } catch (error) { if (!disposed) onerror($t('读取窗口状态失败：{message}', { message: errorMessage(error) })); }
    };
    const retain = (unlisten: () => void) => { if (disposed) unlisten(); else listeners.push(unlisten); };
    void (async () => {
      try {
        retain(await window.onResized(() => { void refreshMaximized(); }));
        retain(await window.onFocusChanged(event => { if (!disposed) focused = event.payload; }));
        await refreshMaximized();
        const value = await window.isFocused();
        if (!disposed) focused = value;
      } catch (error) { if (!disposed) onerror($t('监听窗口状态失败：{message}', { message: errorMessage(error) })); }
    })();
    return () => { disposed = true; for (const unlisten of listeners) unlisten(); };
  });
</script>

  <div class="window-controls" class:inactive={!focused} role="group" aria-label={$t('窗口控制')}>
    <button aria-label={$t('最小化')} title={$t('最小化')} onclick={() => operate('minimize')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="M1 6.5h10"/></svg></button>
    <button aria-label={$t(maximized ? '还原' : '最大化')} title={$t(maximized ? '还原' : '最大化')} onclick={() => operate('toggleMaximize')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true">{#if maximized}<path d="M3.5 3.5v-2h7v7h-2M1.5 3.5h7v7h-7z"/>{:else}<path d="M1.5 1.5h9v9h-9z"/>{/if}</svg></button>
    <button class="window-close" aria-label={$t('关闭窗口')} title={$t('关闭窗口')} onclick={() => operate('close')}><svg width="12" height="12" viewBox="0 0 12 12" aria-hidden="true"><path d="m1.5 1.5 9 9m0-9-9 9"/></svg></button>
  </div>

<style>
  .window-controls{display:flex;flex-shrink:0;align-self:stretch;user-select:none}
  .window-controls button{display:grid;place-items:center;width:40px;height:100%;padding:0;border-radius:0;color:var(--muted)}
  .window-controls button:focus-visible{outline-offset:-3px}
  .window-controls svg{fill:none;stroke:currentColor;stroke-width:1}
  .window-controls .window-close:hover{background:var(--danger);color:var(--surface)}
  .window-controls:not(.inactive) button:hover{color:var(--ink)}
  .window-controls:not(.inactive) .window-close:hover{color:var(--surface)}
</style>
