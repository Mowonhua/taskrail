interface Dialog {
  node: HTMLElement;
  dismiss: (event: PointerEvent) => void;
}

const dialogs: Dialog[] = [];

// 触屏按下后遮罩已卸载，浏览器仍可能把同一次触摸的 click 派给下层控件。
function blockTapClick(pointerId: number): void {
  const controller = new AbortController();
  const options = { capture: true, signal: controller.signal };
  window.addEventListener('pointerdown', () => controller.abort(), options);
  window.addEventListener('click', event => {
    if (event.pointerId !== pointerId) return;
    controller.abort();
    event.preventDefault();
    event.stopPropagation();
  }, options);
}

function handlePointerDown(event: PointerEvent): void {
  const active = dialogs.at(-1);
  if (!active || event.button !== 0) return;
  const { node, dismiss } = active;
  if (node instanceof HTMLDialogElement && event.target === node) {
    const { left, right, top, bottom } = node.getBoundingClientRect();
    if (event.clientX >= left && event.clientX < right && event.clientY >= top && event.clientY < bottom) return;
  } else if (event.composedPath().includes(node)) {
    return;
  }
  if (event.pointerType === 'touch') {
    event.preventDefault();
    blockTapClick(event.pointerId);
  }
  dismiss(event);
}

export function dismissOnOutsidePress(node: HTMLElement, dismiss: Dialog['dismiss']) {
  const dialog = { node, dismiss };
  dialogs.push(dialog);
  if (dialogs.length === 1) window.addEventListener('pointerdown', handlePointerDown, true);
  return {
    destroy() {
      dialogs.splice(dialogs.indexOf(dialog), 1);
      if (!dialogs.length) window.removeEventListener('pointerdown', handlePointerDown, true);
    },
  };
}

export function modalFocus(node: HTMLElement) {
  const previous = document.activeElement as HTMLElement | null;
  const focusable = () => [...node.querySelectorAll<HTMLElement>('button:not(:disabled):not([tabindex="-1"]), input:not([type="hidden"]):not([type="file"]):not(:disabled), select:not(:disabled), textarea:not(:disabled), summary, [tabindex="0"]')]
    .filter(element => {
      if (element.closest('[hidden], [inert]') || getComputedStyle(element).display === 'none') return false;
      const closed = element.closest('details:not([open])');
      return !closed || element === closed.querySelector(':scope > summary');
    });
  (focusable().find(element => element.matches('[data-autofocus]')) ?? focusable().find(element => element.matches('[role="combobox"], input, select, textarea')) ?? focusable()[0] ?? node).focus();
  const trap = (event: KeyboardEvent) => {
    if (event.key !== 'Tab' || event.target instanceof Element && event.target.closest('dialog[open]')) return;
    const elements = focusable(); const first = elements[0]; const last = elements.at(-1);
    if (event.shiftKey && document.activeElement === first) { event.preventDefault(); last?.focus(); }
    if (!event.shiftKey && document.activeElement === last) { event.preventDefault(); first?.focus(); }
  };
  node.addEventListener('keydown', trap);
  return { destroy() { node.removeEventListener('keydown', trap); previous?.focus(); } };
}
