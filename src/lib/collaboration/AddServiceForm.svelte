<script lang="ts">
  import { invoke } from '@tauri-apps/api/core';
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';
  import ActionDialog from './ActionDialog.svelte';
  import { describeService } from './client';
  import { decodeServicePayload, normalizeServicePayload, serviceDisplayLabel } from './connections';
  import { sameEndpoint, type ServiceDirectory, type ServiceEntry } from './directory';

  let { directory, canScan, working, runTask, error, onConnect }: {
    directory: ServiceDirectory;
    canScan: boolean;
    working: boolean;
    error: string;
    runTask: (action: (signal: AbortSignal) => Promise<void>) => Promise<void>;
    onConnect: (entry: ServiceEntry, invite?: string) => Promise<void>;
  } = $props();

  let url = $state('');
  let certificate = $state('');
  let label = $state('');
  let json = $state('');

  let replacement = $state<{ old: ServiceEntry; entry: ServiceEntry; invite?: string } | null>(null);

  function connect(scan: boolean): void {
    void runTask(async signal => {
      if (canScan) await invoke('plugin:taskrail-mobile|prepare');
      if (signal.aborted) return;
      if (scan) {
        const { content } = await invoke<{ content: string | null }>('plugin:taskrail-mobile|scan');
        if (!content || signal.aborted) return;
        json = content;
        url = '';
        certificate = '';
      }
      const payload = json.trim() ? decodeServicePayload(json) : normalizeServicePayload({ url, certificate });
      const info = await describeService(payload);
      if (signal.aborted) return;
      const endpoint = { url: payload.url, certificate: info.verifiedCertificate ?? undefined };
      const existing = directory.entries.find(item => sameEndpoint(item, endpoint));
      if (existing && !existing.id.startsWith('legacy:') && existing.id !== info.serviceId) {
        throw new Error($t('此地址的服务标识与已保存的记录不符。'));
      }
      const previous = directory.entries.find(item => item.id === info.serviceId) ?? existing;
      const entry = {
        ...endpoint,
        id: info.serviceId,
        label: label.trim() || previous?.label || serviceDisplayLabel(endpoint.url),
        account: previous?.account,
      };
      if (previous && !sameEndpoint(previous, endpoint)) {
        replacement = { old: previous, entry, invite: payload.invite };
        return;
      }
      await onConnect(entry, payload.invite);
    });
  }
</script>

<form class="tr-auth-form" onsubmit={event => { event.preventDefault(); connect(false); }} autocomplete="off">
  <div class="tr-collab-field">
    <div class="tr-collab-heading">
      <label for="tr-pair-input">{$t('服务信息')}</label>
      {#if canScan}
        <button type="button" class="tr-collab-btn tr-collab-btn-text tr-scan" disabled={working}
          onclick={() => connect(true)}>
          <ProjectIcon icon="lucide:scan-line" />{$t('扫描二维码')}
        </button>
      {/if}
    </div>
    <textarea id="tr-pair-input" disabled={working || !!url.trim() || !!certificate.trim()}
      bind:value={json} placeholder={$t('粘贴服务信息 JSON')} autocapitalize="off" spellcheck={false}></textarea>
  </div>
  <label class="tr-collab-field">
    <span>{$t('或输入服务地址')}</span>
    <input type="url" disabled={working || !!json.trim()} bind:value={url}
      oninput={() => certificate = ''} placeholder={$t('例如 https://192.168.1.10:8443')}
      autocomplete="url" autocapitalize="off" spellcheck={false} />
  </label>
  <details class="tr-auth-certificate">
    <summary>{$t('自签名证书（可选）')}</summary>
    <input type="text" aria-label={$t('自签名证书（可选）')} disabled={working || !!json.trim()}
      bind:value={certificate} placeholder={$t('粘贴 Base64 DER 证书')} autocapitalize="off" spellcheck={false} />
  </details>
  <label class="tr-collab-field">
    <span>{$t('备注（可选）')}</span>
    <input type="text" disabled={working} bind:value={label} />
  </label>
  <div class="tr-collab-actions">
    <p class="tr-collab-note">{$t('连接远端不会自动上传本机主题。')}</p>
    <button type="submit" class="tr-collab-btn tr-collab-btn-primary" disabled={working || (!json.trim() && !url.trim())}>
      {$t('连接')}
    </button>
  </div>
</form>

{#if replacement}
  {@const pending = replacement}
  <ActionDialog title={$t('更换服务端点')} busy={working} {error} close={() => replacement = null}
    confirm={$t('确认更换')} onConfirm={() => void runTask(() => onConnect(pending.entry, pending.invite))}>
    <p>{$t('「{service}」的地址或证书已变化。更换后将清除此设备上该服务的所有登录会话，需要重新登录。', { service: pending.old.label })}</p>
    <p>{#if pending.old.url !== pending.entry.url}{pending.old.url} → {/if}{pending.entry.url}</p>
  </ActionDialog>
{/if}
