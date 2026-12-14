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
    // 原生遮罩和弹窗内边距的事件目标都是 dialog，需用坐标区分。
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
