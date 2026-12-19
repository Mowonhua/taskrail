<script lang="ts">
  import type { Snippet } from 'svelte';
  import { t } from '../i18n';
  import ProjectIcon from '../ProjectIcon.svelte';

  let { name, working, children }: {
    name: string;
    working: boolean;
    children: Snippet<[() => void]>;
  } = $props();

  let anchor = $state<HTMLButtonElement | null>(null);

  function positionMenu(node: HTMLElement, button: HTMLButtonElement) {
    node.showPopover?.();
    const bounds = button.getBoundingClientRect();
    const below = bounds.bottom + 4;
    const top = below + node.offsetHeight <= innerHeight - 8 ? below : bounds.top - node.offsetHeight - 4;
    node.style.top = Math.max(8, top) + 'px';
    node.style.left = Math.max(8, bounds.right - node.offsetWidth) + 'px';
    node.querySelector('button')?.focus({ preventScroll: true });

    function dismiss() {
      anchor = null;
    }
    function outside(event: PointerEvent) {
      if (!event.composedPath().includes(node) && !event.composedPath().includes(button)) dismiss();
    }
    document.addEventListener('pointerdown', outside, true);
    document.addEventListener('scroll', dismiss, true);
    window.addEventListener('resize', dismiss);
    return {
      destroy() {
        document.removeEventListener('pointerdown', outside, true);
        document.removeEventListener('scroll', dismiss, true);
        window.removeEventListener('resize', dismiss);
      },
    };
  }

  function closeMenu() {
    anchor?.focus({ preventScroll: true });
    anchor = null;
  }
</script>

<button type="button" class="icon-button" disabled={working} aria-haspopup="menu" aria-expanded={!!anchor}
  aria-label={name + ' ' + $t('更多操作')} title={$t('更多操作')}
  onclick={event => anchor = anchor ? null : event.currentTarget}>
  <ProjectIcon icon="lucide:ellipsis" />
</button>
{#if anchor}
  <div class="dropdown tr-user-menu" role="menu" aria-label={name}
    tabindex="-1" popover="manual" use:positionMenu={anchor}
    onfocusout={event => {
      if (event.relatedTarget !== anchor && !event.currentTarget.contains(event.relatedTarget as Node | null)) anchor = null;
    }}
    onkeydown={event => {
      if (event.key === 'Escape') {
        event.preventDefault();
        event.stopPropagation();
        closeMenu();
      } else if (event.key === 'ArrowDown' || event.key === 'ArrowUp') {
        event.preventDefault();
        const items = Array.from(event.currentTarget.querySelectorAll('button'));
        const index = items.indexOf(event.target as HTMLButtonElement);
        const step = event.key === 'ArrowDown' ? 1 : -1;
        items[(index + step + items.length) % items.length].focus();
      }
    }}>
    {@render children(closeMenu)}
  </div>
{/if}
