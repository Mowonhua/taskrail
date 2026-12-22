<script lang="ts">
  import { t } from '../i18n';

  interface Props {
    label: string;
    url: string;
    retrying?: boolean;
    onRetry: () => void;
    onOpenSettings: () => void;
  }

  let { label, url, retrying = false, onRetry, onOpenSettings }: Props = $props();
</script>

<section class="service-unreachable" aria-labelledby="service-unreachable-title" aria-busy={retrying}>
  <div class="card">
    <div class="emblem" aria-hidden="true">
      <svg width="28" height="28" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.65" stroke-linecap="round" stroke-linejoin="round">
        <path d="M22.61 16.95A5 5 0 0 0 18 10h-1.26a8 8 0 0 0-7.05-6" />
        <path d="M5 5a8 8 0 0 0 4 15h9a5 5 0 0 0 1.7-.3" />
        <path d="M2 2 22 22" />
      </svg>
    </div>
    <div class="copy">
      <h1 id="service-unreachable-title">{$t('无法连接远程服务')}</h1>
      <p>{$t('当前所选服务暂时无法访问，请检查网络状态或切换其他服务。')}</p>
    </div>
    <div class="service-card">
      <span class="status-dot" aria-hidden="true"></span>
      <div class="service-meta">
        <strong title={label}>{label}</strong>
        {#if url}
          <code title={url}>{url}</code>
        {/if}
      </div>
    </div>
    <div class="actions">
      <button type="button" class="primary action-primary" onclick={onOpenSettings}>
        <svg width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M17.5 19H9a7 7 0 1 1 6.71-9h1.79a4.5 4.5 0 1 1 0 9Z" />
        </svg>
        <span>{$t('前往服务设置')}</span>
      </button>
      <button type="button" class="action-secondary" disabled={retrying} onclick={onRetry}>
        <svg class="retry-icon" class:spinning={retrying} width="15" height="15" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.8" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true">
          <path d="M21 12a9 9 0 1 1-2.64-6.36" />
          <path d="M21 3v6h-6" />
        </svg>
        <span>{$t(retrying ? '正在连接…' : '重新连接')}</span>
      </button>
    </div>
  </div>
</section>

<style>
  .service-unreachable {
    flex: 1;
    min-height: 0;
    overflow: auto;
    display: grid;
    place-items: center;
    padding: 36px 24px 56px;
  }

  .card {
    width: min(400px, 100%);
    display: flex;
    flex-direction: column;
    align-items: center;
    text-align: center;
  }

  .emblem {
    display: grid;
    place-items: center;
    width: 64px;
    height: 64px;
    border-radius: min(18px, var(--floating-radius, 18px));
    background: color-mix(in srgb, var(--danger) 7%, var(--surface));
    background-image: var(--surface-image);
    border: 1px solid color-mix(in srgb, var(--danger) 22%, var(--floating-border, var(--line)));
    box-shadow: var(--control-shadow, 0 2px 10px color-mix(in srgb, var(--shadow-color) 70%, transparent));
    color: var(--danger);
  }

  .copy {
    margin-top: 22px;
  }

  h1 {
    margin: 0;
    font-size: 20px;
    line-height: 1.4;
    font-weight: 560;
    letter-spacing: -0.02em;
    color: var(--ink);
  }

  p {
    margin: 8px auto 0;
    font-size: 13px;
    line-height: 1.75;
    color: var(--muted);
    text-wrap: balance;
  }

  .service-card {
    margin-top: 24px;
    width: 100%;
    display: flex;
    align-items: center;
    gap: 12px;
    padding: 12px 15px;
    text-align: left;
    background: var(--field-background, var(--surface));
    background-image: var(--surface-image);
    border: 1px solid var(--floating-border, var(--field-border, var(--line)));
    border-radius: var(--field-radius, var(--floating-radius, 10px));
    box-shadow: var(--field-shadow, 0 1px 2px color-mix(in srgb, var(--shadow-color) 40%, transparent));
  }

  .status-dot {
    flex: none;
    width: 8px;
    height: 8px;
    border-radius: 50%;
    background: var(--danger);
    box-shadow: 0 0 0 3px color-mix(in srgb, var(--danger) 18%, transparent);
  }

  .service-meta {
    min-width: 0;
    flex: 1;
    display: flex;
    flex-direction: column;
    gap: 2px;
  }

  .service-meta strong {
    font-size: 13px;
    font-weight: 550;
    line-height: 1.4;
    color: var(--ink);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .service-meta code {
    font-family: Consolas, ui-monospace, monospace;
    font-size: 12px;
    line-height: 1.45;
    color: var(--muted);
    overflow: hidden;
    text-overflow: ellipsis;
    white-space: nowrap;
  }

  .actions {
    margin-top: 24px;
    width: 100%;
    display: flex;
    align-items: center;
    justify-content: center;
    gap: 10px;
    flex-wrap: wrap;
  }

  .actions button {
    display: inline-flex;
    align-items: center;
    justify-content: center;
    gap: 7px;
    min-height: 38px;
    padding: 8px 18px;
    font-size: 13px;
    font-weight: 500;
    line-height: 1.4;
    border-radius: var(--control-radius, 6px);
    white-space: nowrap;
  }

  .action-primary {
    border: 1px solid var(--accent);
    box-shadow: var(--control-shadow, none);
  }

  .action-secondary {
    border: 1px solid var(--control-border, var(--line));
    background: var(--control-background, var(--surface));
    background-image: var(--control-image);
    color: var(--ink);
    box-shadow: var(--control-shadow, none);
  }

  .action-secondary:hover:not(:disabled) {
    background-color: var(--control-hover-background, var(--hover));
    box-shadow: var(--control-hover-shadow, var(--control-shadow, none));
  }

  .action-secondary:active:not(:disabled) {
    box-shadow: var(--control-pressed-shadow, var(--control-shadow, none));
  }

  @supports (backdrop-filter: blur(1px)) {
    .emblem,
    .service-card,
    .action-secondary {
      backdrop-filter: blur(var(--control-blur, 0px));
    }
  }

  @keyframes tr-spin {
    to {
      transform: rotate(360deg);
    }
  }

  .retry-icon.spinning {
    animation: tr-spin 1s linear infinite;
  }

  @media (prefers-reduced-motion: no-preference) {
    .service-unreachable {
      animation: pane-in 150ms cubic-bezier(.2, .7, .3, 1);
    }

    .action-primary,
    .action-secondary {
      transition: background-color 140ms, box-shadow 140ms, transform 140ms, scale 100ms;
    }

    .action-secondary:hover:not(:disabled) {
      transform: translateY(calc(-1 * var(--control-hover-lift, 0px)));
    }

    .action-primary:active:not(:disabled),
    .action-secondary:active:not(:disabled) {
      transform: none;
      scale: 0.97;
    }
  }

  :global(:root[data-monochrome=true]) .emblem {
    background: var(--surface);
    border-color: var(--line);
  }

  :global(:root[data-monochrome=true]) .service-card {
    background: var(--surface);
    border-color: var(--line);
  }

  @media (max-width: 480px) {
    .service-unreachable {
      padding: 28px 18px 40px;
    }

    .service-meta code {
      white-space: normal;
      overflow-wrap: anywhere;
    }

    .actions button {
      flex: 1 1 140px;
      min-height: 44px;
    }
  }

  @media (pointer: coarse) {
    .actions button {
      min-height: 44px;
    }
  }
</style>
