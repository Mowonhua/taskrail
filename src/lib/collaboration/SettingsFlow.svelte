<script lang="ts">
  import { tick, type Snippet } from 'svelte';
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';

  let { title, busy, error, back, home, detail }: {
    title: string;
    busy: boolean;
    error?: string;
    back: () => void;
    home: Snippet;
    detail: Snippet;
  } = $props();

  let root: HTMLDivElement;
  let previous: HTMLElement | null = null;
  let visited = $state(false);
  let scrollTop = 0;
  const inDetail = $derived(!!title);

  $effect.pre(() => {
    const entering = inDetail;
    if (!root) return;
    const scroller = root.closest<HTMLElement>('.settings-content, .settings-modal');
    if (entering) {
      visited = true;
      previous = document.activeElement instanceof HTMLElement ? document.activeElement : null;
      scrollTop = scroller?.scrollTop ?? 0;
    }
    void tick().then(() => {
      if (!root?.isConnected || entering !== inDetail) return;
      if (scroller) scroller.scrollTop = entering ? 0 : scrollTop;
      if (entering) {
        root.querySelector<HTMLElement>('.tr-subpage [data-first-field], .tr-subpage textarea')?.focus({ preventScroll: true });
      } else {
        previous?.focus({ preventScroll: true });
        previous = null;
      }
    });
  });

  function handleEscape(event: KeyboardEvent) {
    if (!inDetail || event.key !== 'Escape' || event.isComposing) return;
    if (event.target instanceof Element && event.target.closest('dialog[open]')) return;
    event.preventDefault();
    event.stopPropagation();
    if (!busy) back();
  }
</script>

<svelte:window onkeydowncapture={handleEscape} />

<div bind:this={root}>
  <div hidden={inDetail} class:tr-page-return={!inDetail && visited}>
    {@render home()}
  </div>
  {#if inDetail}
    <section class="tr-subpage" aria-label={title}>
      <header class="tr-subpage-heading">
        <button type="button" class="icon-button" data-settings-back disabled={busy} aria-label={$t('返回')} onclick={back}>
          <ProjectIcon icon="lucide:arrow-left" />
        </button>
        <h3>{title}</h3>
      </header>
      <div class="tr-settings-form">
        {@render detail()}
        {#if error}<p class="tr-collab-error" role="alert">{error}</p>{/if}
      </div>
    </section>
  {/if}
</div>
