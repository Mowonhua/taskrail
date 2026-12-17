export function positionAnchoredPopover(trigger: HTMLElement, popup: HTMLElement, close: () => void): void {
  const bounds = trigger.getBoundingClientRect();
  for (let ancestor = trigger.parentElement; ancestor; ancestor = ancestor.parentElement) {
    const style = getComputedStyle(ancestor);
    const clip = ancestor.getBoundingClientRect();
    if ((/auto|scroll|hidden|clip/.test(style.overflowY) && (bounds.bottom <= clip.top || bounds.top >= clip.bottom)) ||
        (/auto|scroll|hidden|clip/.test(style.overflowX) && (bounds.right <= clip.left || bounds.left >= clip.right))) {
      close();
      return;
    }
  }
  const margin = 8;
  const gap = 4;
  const viewport = window.visualViewport;
  const viewportTop = viewport?.offsetTop ?? 0;
  const viewportLeft = viewport?.offsetLeft ?? 0;
  const viewportHeight = viewport?.height ?? window.innerHeight;
  const viewportWidth = viewport?.width ?? window.innerWidth;
  const below = viewportTop + viewportHeight - bounds.bottom - gap - margin;
  const above = bounds.top - viewportTop - gap - margin;
  const desiredHeight = Math.min(popup.scrollHeight, 320);
  const placeAbove = below < desiredHeight && above > below;
  const availableHeight = Math.max(0, placeAbove ? above : below);
  const width = Math.min(bounds.width, Math.max(0, viewportWidth - margin * 2));
  popup.style.width = `${width}px`;
  popup.style.maxHeight = `${Math.min(320, availableHeight)}px`;
  popup.style.left = `${Math.max(viewportLeft + margin, Math.min(bounds.left, viewportLeft + viewportWidth - margin - width))}px`;
  popup.style.top = `${placeAbove ? Math.max(viewportTop + margin, bounds.top - gap - popup.getBoundingClientRect().height) : bounds.bottom + gap}px`;
}

export function observeAnchoredPopover(trigger: HTMLElement, popup: HTMLElement, close: () => void): () => void {
  const position = () => positionAnchoredPopover(trigger, popup, close);
  const onPointerdown = (event: PointerEvent) => {
    const path = event.composedPath();
    if (!path.includes(trigger) && !path.includes(popup)) close();
  };
  const onScroll = (event: Event) => { if (event.target !== popup) position(); };
  const viewport = window.visualViewport;
  document.addEventListener('pointerdown', onPointerdown, true);
  document.addEventListener('scroll', onScroll, true);
  window.addEventListener('resize', position);
  viewport?.addEventListener('resize', position);
  viewport?.addEventListener('scroll', position);
  return () => {
    document.removeEventListener('pointerdown', onPointerdown, true);
    document.removeEventListener('scroll', onScroll, true);
    window.removeEventListener('resize', position);
    viewport?.removeEventListener('resize', position);
    viewport?.removeEventListener('scroll', position);
    if (typeof popup.hidePopover === 'function' && popup.matches(':popover-open')) popup.hidePopover();
  };
}
