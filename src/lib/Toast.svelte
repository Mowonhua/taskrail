<script module lang="ts">
  let active = $state<symbol>();
</script>

<script lang="ts">
  import { t } from './i18n';

  let { message, close, undo, inert = false }: {
    message: string;
    close?: () => void;
    undo?: () => void;
    inert?: boolean;
  } = $props();

  const id = Symbol();
  $effect(() => {
    if (!message) return;
    active = id;
    const timer = setTimeout(dismiss, 3000);
    return () => clearTimeout(timer);
  });

  function show(node: HTMLElement): void {
    node.showPopover?.();
  }

  function dismiss(): void {
    if (active === id) active = undefined;
    close?.();
  }
</script>

{#if message && active === id}
  <div class="toast" role="status" popover="manual" use:show {inert}>
    <span>{message}</span>
    {#if undo}<button type="button" onclick={undo}>{$t('撤销')}</button>{/if}
    <button type="button" aria-label={$t('关闭提示')} onclick={dismiss}>
      <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
    </button>
  </div>
{/if}
