<script lang="ts">
  import { onDestroy } from 'svelte';
  import { clipboard } from '../clipboard';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import ActionDialog from './ActionDialog.svelte';

  let { title, description, token, close }: {
    title: string;
    description: string;
    token: string;
    close: () => void;
  } = $props();

  let copying = $state(false);
  let error = $state('');
  let disposed = false;
  onDestroy(() => { disposed = true; });

  async function copyAndClose() {
    copying = true;
    error = '';
    try {
      await clipboard.writeText(token);
      if (!disposed) close();
    } catch (cause) {
      error = cause instanceof Error ? cause.message : errorMessage(cause);
    } finally {
      copying = false;
    }
  }
</script>

<ActionDialog {title} {close} {error} busy={copying} dismissible={false}>
  <p>{description}</p>
  <code class="tr-collab-secret-code">{token}</code>
  <div class="tr-dialog-actions">
    <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={copying} onclick={copyAndClose}>
      {$t('复制并关闭')}
    </button>
  </div>
</ActionDialog>
