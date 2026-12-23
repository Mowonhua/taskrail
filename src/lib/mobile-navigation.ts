const GESTURE_REGION_WIDTH = 0.5;
const GESTURE_REGION_HEIGHT = 0.75;
const DRAG_THRESHOLD = 8;
const COMMIT_DISTANCE = 64;
const VERTICAL_LIMIT = 32;

function inDrawerGestureRegion(x: number, y: number): boolean {
  const width = window.innerWidth, height = window.innerHeight;
  return Math.abs(x - width / 2) <= width * GESTURE_REGION_WIDTH / 2
    && Math.abs(y - height / 2) <= height * GESTURE_REGION_HEIGHT / 2;
}

export interface DrawerGestureOptions {
  isOpen: () => boolean;
  blocked: () => boolean;
  setOpen: (open: boolean) => void;
  panel: () => HTMLElement | undefined;
  setProgress: (progress: number | null) => void;
}

interface Swipe {
  x: number;
  y: number;
  open: boolean;
  time: number;
  dx: number;
  dragging: boolean;
  width: number;
  origin: number;
}

export function registerDrawerGestures(options: DrawerGestureOptions): () => void {
  let start: Swipe | undefined;
  let frame = 0;
  const cancel = () => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (start?.dragging) options.setProgress(null);
    start = undefined;
  };
  const invalid = (swipe: Swipe) => options.blocked() || swipe.open !== options.isOpen() || window.getSelection()?.isCollapsed === false;
  const draw = () => {
    frame = 0;
    if (!start) return;
    if (!start.width) start.width = options.panel()?.offsetWidth ?? 0;
    if (start.width) options.setProgress(Math.max(0, Math.min(1, start.origin + start.dx / start.width)));
  };
  const begin = (event: TouchEvent) => {
    cancel();
    if (event.touches.length !== 1 || options.blocked()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('input, textarea, select, [role="dialog"], [role="menu"], [data-global-search]')) return;
    if (window.getSelection()?.isCollapsed === false) return;
    const touch = event.touches[0], open = options.isOpen();
    if (!inDrawerGestureRegion(touch.clientX, touch.clientY) || (open && !target.closest('.sidebar, .drawer-scrim'))) return;
    const scrollable = target.closest('.fm-table-wrap, .fm-math-block, .mobile-edit-tools');
    if (scrollable && scrollable.scrollWidth > scrollable.clientWidth) return;
    start = {
      x: touch.clientX, y: touch.clientY, open, time: event.timeStamp,
      dx: 0, dragging: false, width: 0, origin: Number(open),
    };
  };
  const move = (event: TouchEvent) => {
    if (!start || event.timeStamp < start.time) return;
    if (event.touches.length !== 1 || invalid(start)) return cancel();
    const touch = event.touches[0];
    const dy = Math.abs(touch.clientY - start.y);
    const dx = touch.clientX - start.x;
    if (dy > VERTICAL_LIMIT) return cancel();
    if (!start.dragging) {
      if (dy >= DRAG_THRESHOLD && dy >= Math.abs(dx)) return cancel();
      if (Math.abs(dx) < DRAG_THRESHOLD || Math.abs(dx) < dy * 2) return;
      if (start.open ? dx > 0 : dx < 0) return cancel();
      // 快速反向滑动时从正在播放的动画位置接手，只在接手时读取布局。
      const bounds = options.panel()?.getBoundingClientRect();
      if (bounds?.width) {
        start.width = bounds.width;
        start.origin = bounds.right / bounds.width;
      }
      start.dragging = true;
      options.setProgress(start.origin);
    }
    start.dx = dx;
    if (!frame) frame = requestAnimationFrame(draw);
  };
  const end = (event: TouchEvent) => {
    const origin = start;
    if (!origin || event.timeStamp < origin.time) return;
    cancel();
    if (event.changedTouches.length !== 1 || invalid(origin)) return;
    const touch = event.changedTouches[0], dx = touch.clientX - origin.x, dy = touch.clientY - origin.y;
    if (Math.abs(dx) < COMMIT_DISTANCE || Math.abs(dx) < Math.abs(dy) * 2) return;
    if (origin.open ? dx < 0 : dx > 0) options.setOpen(!origin.open);
  };
  window.addEventListener('touchstart', begin, { passive: true, capture: true });
  window.addEventListener('touchmove', move, { passive: true, capture: true });
  window.addEventListener('touchend', end, { passive: true, capture: true });
  window.addEventListener('touchcancel', cancel, { passive: true, capture: true });
  window.addEventListener('blur', cancel);
  window.addEventListener('resize', cancel);
  return () => {
    cancel();
    window.removeEventListener('touchstart', begin, true);
    window.removeEventListener('touchmove', move, true);
    window.removeEventListener('touchend', end, true);
    window.removeEventListener('touchcancel', cancel, true);
    window.removeEventListener('blur', cancel);
    window.removeEventListener('resize', cancel);
  };
}
