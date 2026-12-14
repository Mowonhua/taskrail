<script lang="ts">
  import type { AgentRights } from './client';

  let { rights }: { rights: AgentRights } = $props();
  const maskId = $props.id();
</script>

<svg class="tr-agent-permission" aria-hidden="true" width="24" height="24" viewBox="0 0 24 24"
  fill="var(--surface)" stroke="currentColor" stroke-width="1.75" stroke-linejoin="round">
  {#if rights.canUse && rights.canManage}
    <defs>
      <mask id={maskId} stroke="none">
        <rect width="24" height="24" fill="white" />
        <circle cx="17.5" cy="17.5" r="6.35" fill="black" />
      </mask>
    </defs>
    <path mask={`url(#${maskId})`} d="M6.25 5.1c0-.92 1.01-1.48 1.8-.99l9.8 6.3c.72.46.72 1.52 0 1.98l-9.8 6.3c-.79.49-1.8-.07-1.8-.99V5.1Z" />
    <path stroke="none" fill="currentColor" d="M16.66 12.47 18.34 12.47 18.27 13.93 19.48 14.43 20.47 13.35 21.65 14.53 20.57 15.52 21.07 16.73 22.53 16.66 22.53 18.34 21.07 18.27 20.57 19.48 21.65 20.47 20.47 21.65 19.48 20.57 18.27 21.07 18.34 22.53 16.66 22.53 16.73 21.07 15.52 20.57 14.53 21.65 13.35 20.47 14.43 19.48 13.93 18.27 12.47 18.34 12.47 16.66 13.93 16.73 14.43 15.52 13.35 14.53 14.53 13.35 15.52 14.43 16.73 13.93Z" />
    <circle stroke="none" cx="17.5" cy="17.5" r="1.55" />
  {:else if rights.canManage}
    <path d="M10.49 2.92 13.51 2.92 13.41 5.45 15.63 6.37 17.35 4.51 19.49 6.65 17.63 8.37 18.55 10.59 21.08 10.49 21.08 13.51 18.55 13.41 17.63 15.63 19.49 17.35 17.35 19.49 15.63 17.63 13.41 18.55 13.51 21.08 10.49 21.08 10.59 18.55 8.37 17.63 6.65 19.49 4.51 17.35 6.37 15.63 5.45 13.41 2.92 13.51 2.92 10.49 5.45 10.59 6.37 8.37 4.51 6.65 6.65 4.51 8.37 6.37 10.59 5.45Z" />
    <circle cx="12" cy="12" r="2.75" />
  {:else}
    <path d="M7.25 5.45c0-.95 1.04-1.53 1.85-1.03l10.2 6.55c.75.48.75 1.58 0 2.06l-10.2 6.55c-.81.5-1.85-.08-1.85-1.03V5.45Z" />
  {/if}
</svg>
