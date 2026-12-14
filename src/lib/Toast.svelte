<script lang="ts">
  import { t } from './i18n';

  let { message, close, undo, inert = false }: {
    message: string;
    close: () => void;
    undo?: () => void;
    inert?: boolean;
  } = $props();
</script>

<div class="toast" role="status" {inert}>
  <span>{message}</span>
  {#if undo}<button type="button" onclick={undo}>{$t('撤销')}</button>{/if}
  <button type="button" aria-label={$t('关闭提示')} onclick={close}>
    <svg width="18" height="18" viewBox="0 0 20 20" fill="none" stroke="currentColor" stroke-width="1.7" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="m5 5 10 10M15 5 5 15"/></svg>
  </button>
</div>
