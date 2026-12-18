<script lang="ts">
  import { getAbortSignal, onDestroy } from 'svelte';
  import QRCode from 'qrcode';
  import { clipboard } from '../clipboard';
  import { errorMessage } from '../errors';
  import { t } from '../i18n';
  import { encodeServicePayload } from './connections';
  import ActionDialog from './ActionDialog.svelte';

  let { urls, certificate, invite, close }: {
    urls: string[];
    certificate?: string;
    invite?: string;
    close: () => void;
  } = $props();

  const title = $derived(invite ? $t('邀请二维码') : $t('服务二维码'));
  let selected = $state('');
  const url = $derived(urls.includes(selected) ? selected : urls[0]);
  let content = $state<{ text: string; qr: string } | null>(null);
  let zoom = $state(false);
  let copying = $state(false);
  let error = $state('');
  let disposed = false;
  onDestroy(() => { disposed = true; });

  $effect(() => {
    const signal = getAbortSignal();
    content = null;
    error = '';
    void encodeServicePayload({ url, certificate, invite }).then(async text => {
      const qr = await QRCode.toDataURL(text, { width: 1200, margin: 4, errorCorrectionLevel: 'L' });
      if (!signal.aborted) content = { text, qr };
    }).catch(cause => {
      if (!signal.aborted) error = cause instanceof Error ? cause.message : errorMessage(cause);
    });
  });

  function dismiss(): void {
    if (zoom) zoom = false;
    else close();
  }

  async function copy(value: string, closeAfterCopy = false): Promise<void> {
    copying = true;
    error = '';
    try {
      await clipboard.writeText(value);
      if (!disposed && closeAfterCopy) close();
    } catch (cause) {
      if (!disposed) error = cause instanceof Error ? cause.message : errorMessage(cause);
    } finally {
      copying = false;
    }
  }
</script>

<ActionDialog {title} busy={copying} {error} close={dismiss}>
  <div class="tr-collab-qr-block">
    {#if content}
      <button type="button" class="tr-collab-qr-button" aria-label={$t('放大二维码')}
        title={$t('点击放大')} onclick={() => zoom = true}>
        <img class="tr-collab-qr-img" src={content.qr} alt={title} />
      </button>
    {/if}
    <div class="tr-collab-qr-meta">
      {#if urls.length > 1}
        <label class="tr-collab-field">
          <span>{$t('服务地址')}</span>
          <select value={url} disabled={copying} onchange={event => selected = event.currentTarget.value}>
            {#each urls as endpoint (endpoint)}
              <option value={endpoint}>{endpoint}</option>
            {/each}
          </select>
        </label>
      {:else}
        <p class="tr-collab-note">{url}</p>
      {/if}
      {#if invite}
        <p class="tr-collab-note">{$t('一次性邀请码（24 小时内有效）')}</p>
        <code class="tr-collab-secret-code">{invite}</code>
      {/if}
      <div class="tr-collab-actions">
        <button type="button" class="tr-collab-btn" disabled={copying || !content}
          onclick={() => content && copy(content.text)}>{invite ? $t('复制邀请信息') : $t('复制服务信息')}</button>
        {#if invite}
          <button type="button" class="tr-collab-btn tr-collab-btn-primary" disabled={copying}
            onclick={() => invite && copy(invite, true)}>{$t('复制邀请码并关闭')}</button>
        {/if}
      </div>
    </div>
  </div>
  {#if zoom && content}
    <button type="button" class="tr-collab-qr-zoom" aria-label={$t('关闭放大的二维码')} onclick={dismiss}>
      <img src={content.qr} alt={title} />
    </button>
  {/if}
</ActionDialog>
