const GESTURE_REGION_WIDTH = 0.5;
const GESTURE_REGION_HEIGHT = 0.75;

function inDrawerGestureRegion(x: number, y: number): boolean {
  const width = window.innerWidth, height = window.innerHeight;
  return Math.abs(x - width / 2) <= width * GESTURE_REGION_WIDTH / 2
    && Math.abs(y - height / 2) <= height * GESTURE_REGION_HEIGHT / 2;
}

export interface DrawerGestureOptions {
  isOpen: () => boolean;
  blocked: () => boolean;
  setOpen: (open: boolean) => void;
}

export function registerDrawerGestures(options: DrawerGestureOptions): () => void {
  let start: { x: number; y: number; open: boolean; time: number } | undefined;
  const begin = (event: TouchEvent) => {
    start = undefined;
    if (event.touches.length !== 1 || options.blocked()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('input, textarea, select, [role="dialog"], [role="menu"], [data-global-search]')) return;
    if (window.getSelection()?.toString()) return;
    const touch = event.touches[0], open = options.isOpen();
    if (!inDrawerGestureRegion(touch.clientX, touch.clientY) || (open && !target.closest('.sidebar, .drawer-scrim'))) return;
    start = { x: touch.clientX, y: touch.clientY, open, time: event.timeStamp };
  };
  const move = (event: TouchEvent) => {
    if (!start) return;
    if (event.timeStamp < start.time) return;
    if (event.touches.length !== 1 || Math.abs(event.touches[0].clientY - start.y) > 32) start = undefined;
  };
  const end = (event: TouchEvent) => {
    const origin = start;
    if (!origin || event.timeStamp < origin.time) return;
    start = undefined;
    if (event.changedTouches.length !== 1 || options.blocked() || origin.open !== options.isOpen()) return;
    const touch = event.changedTouches[0], dx = touch.clientX - origin.x, dy = touch.clientY - origin.y;
    if (Math.abs(dx) < 64 || Math.abs(dx) < Math.abs(dy) * 2 || window.getSelection()?.toString()) return;
    if (origin.open ? dx < 0 : dx > 0) options.setOpen(!origin.open);
  };
  const cancel = () => { start = undefined; };
  window.addEventListener('touchstart', begin, { passive: true, capture: true });
  window.addEventListener('touchmove', move, { passive: true, capture: true });
  window.addEventListener('touchend', end, { passive: true, capture: true });
  window.addEventListener('touchcancel', cancel, { passive: true, capture: true });
  return () => {
    window.removeEventListener('touchstart', begin, true);
    window.removeEventListener('touchmove', move, true);
    window.removeEventListener('touchend', end, true);
    window.removeEventListener('touchcancel', cancel, true);
  };
}
