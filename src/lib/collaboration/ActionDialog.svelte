<script lang="ts">
  import Toast from '../Toast.svelte';
  import { onMount, type Snippet } from 'svelte';
  import { dismissOnOutsidePress } from '../dialog';
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';

  let { title, busy, close, children, dismissible = true, showCloseButton = true, error = '', confirmDisabled = false, confirm, onConfirm }: {
    title: string;
    busy: boolean;
    close: () => void;
    children: Snippet;
    dismissible?: boolean;
    showCloseButton?: boolean;
    error?: string;
    confirmDisabled?: boolean;
    confirm?: string;
    onConfirm?: () => void;
  } = $props();

  let dialog: HTMLDialogElement;

  function cancel(event: Event) {
    event.preventDefault();
    if (dismissible && !busy) close();
  }

  onMount(() => {
    const origin = document.activeElement;
    if (dialog.showModal) dialog.showModal();
    else dialog.open = true;
    dialog.querySelector<HTMLElement>('[data-first-field]')?.focus();
    return () => {
      dialog.close?.();
      if (origin instanceof HTMLElement && origin.isConnected) origin.focus({ preventScroll: true });
    };
  });
</script>

<dialog bind:this={dialog} class="tr-action-dialog" aria-label={title} data-block-back={!dismissible || undefined}
  use:dismissOnOutsidePress={cancel} oncancel={cancel}>
  <header class="tr-dialog-heading">
    <h3>{title}</h3>
    {#if dismissible && showCloseButton}
      <button type="button" class="icon-button" data-settings-back aria-label={$t('关闭对话框')} disabled={busy} onclick={close}>
        <ProjectIcon icon="lucide:x" />
      </button>
    {/if}
  </header>
  {@render children()}
  {#if error}<Toast message={error} />{/if}
  {#if confirm && onConfirm}
    <div class="tr-dialog-actions">
      <button type="button" class="tr-collab-btn" disabled={busy} onclick={close}>{$t('取消')}</button>
      <button type="button" class="tr-collab-btn tr-collab-btn-danger" disabled={busy || confirmDisabled} onclick={onConfirm}>{confirm}</button>
    </div>
  {/if}
</dialog>
