const DRAG_THRESHOLD = 8;
const FLING_SPEED = 50; // CSS 像素/秒
const STOPPED_MS = 40;

export interface DrawerGestureOptions {
  isOpen: () => boolean;
  blocked: () => boolean;
  setOpen: (open: boolean) => void;
  panel: () => HTMLElement | undefined;
  setProgress: (progress: number | null, releaseMotion?: string) => void;
}

interface Swipe {
  x: number;
  y: number;
  open: boolean;
  time: number;
  lastX: number;
  velocity: number;
  dragging: boolean;
  width: number;
  position: number;
}

function track(swipe: Swipe, x: number, time: number): void {
  const delta = x - swipe.lastX;
  const elapsed = time - swipe.time;
  if (elapsed > STOPPED_MS) swipe.velocity = 0;
  if (!delta) return;
  if (elapsed > 0 && elapsed <= STOPPED_MS) {
    const speed = delta * 1000 / elapsed;
    // 同向采样平滑抖动，反向时立即丢弃之前的惯性。
    swipe.velocity = speed * swipe.velocity > 0 ? (speed + swipe.velocity) / 2 : speed;
  }
  swipe.lastX = x;
  swipe.time = time;
  swipe.position = Math.max(0, swipe.position + delta);
  if (swipe.width) swipe.position = Math.min(swipe.width, swipe.position);
}

function flingMotion(distance: number, speed: number): string {
  const travelMs = 1000 * distance / speed;
  const duration = Math.max(100, Math.min(300, 3 * travelMs));
  // 贝塞尔曲线的初始斜率乘以平均速度即为起步速度。限制控制点，避免越过边界。
  const y = Math.min(1, .25 * duration / travelMs);
  return `${duration}ms cubic-bezier(.25,${y},.16,1)`;
}

export function registerDrawerGestures(options: DrawerGestureOptions): () => void {
  let start: Swipe | undefined;
  let frame = 0;
  const reset = (releaseMotion?: string) => {
    if (frame) cancelAnimationFrame(frame);
    frame = 0;
    if (start?.dragging) options.setProgress(null, releaseMotion);
    start = undefined;
  };
  const cancel = () => reset();
  const invalid = (swipe: Swipe) => options.blocked() || swipe.open !== options.isOpen() || window.getSelection()?.isCollapsed === false;
  const draw = () => {
    frame = 0;
    if (!start) return;
    if (!start.width) start.width = options.panel()?.getBoundingClientRect().width ?? 0;
    if (!start.width) return;
    start.position = Math.min(start.width, start.position);
    options.setProgress(start.position / start.width);
  };
  const begin = (event: TouchEvent) => {
    cancel();
    if (event.touches.length !== 1 || options.blocked()) return;
    const target = event.target;
    if (!(target instanceof Element) || target.closest('input, textarea, select, [role="textbox"]:not(.cm-content), [role="dialog"], [role="menu"], .search-panel')) return;
    if (window.getSelection()?.isCollapsed === false) return;
    const touch = event.touches[0], open = options.isOpen();
    if (!target.closest(open ? '.sidebar, .drawer-scrim' : '.main-pane')) return;
    const scrollable = target.closest('.fm-table-wrap, .fm-math-block, .mobile-edit-tools');
    if (scrollable && scrollable.scrollWidth > scrollable.clientWidth) return;
    start = {
      x: touch.clientX, y: touch.clientY, open, time: event.timeStamp,
      lastX: touch.clientX, velocity: 0, dragging: false, width: 0, position: 0,
    };
  };
  const move = (event: TouchEvent) => {
    if (!start || event.timeStamp < start.time) return;
    if (event.touches.length !== 1 || invalid(start)) return cancel();
    const touch = event.touches[0];
    if (!start.dragging) {
      const dy = Math.abs(touch.clientY - start.y);
      const dx = touch.clientX - start.x;
      if (dy >= DRAG_THRESHOLD && dy >= Math.abs(dx)) return cancel();
      if (Math.abs(dx) < DRAG_THRESHOLD) return;
      // 快速反向滑动时从正在播放的动画位置接手，只在接手时读取布局。
      const bounds = options.panel()?.getBoundingClientRect();
      start.width = bounds?.width ?? 0;
      start.position = bounds?.right ?? 0;
      if (start.position <= 0 && dx < 0) return cancel();
      start.dragging = true;
      options.setProgress(start.width ? start.position / start.width : 0);
    }
    track(start, touch.clientX, event.timeStamp);
    if (!frame) frame = requestAnimationFrame(draw);
  };
  const end = (event: TouchEvent) => {
    const origin = start;
    if (!origin || event.timeStamp < origin.time) return;
    if (!origin.dragging || event.changedTouches.length !== 1 || invalid(origin)) return cancel();
    if (event.cancelable) event.preventDefault();
    if (!origin.width) origin.width = options.panel()?.getBoundingClientRect().width ?? 0;
    if (!origin.width) return cancel();
    track(origin, event.changedTouches[0].clientX, event.timeStamp);
    const speed = Math.abs(origin.velocity);
    const fling = speed >= FLING_SPEED;
    const open = fling ? origin.velocity > 0 : origin.position >= origin.width / 2;
    const remaining = open ? origin.width - origin.position : origin.position;
    reset(fling && remaining > 0 ? flingMotion(remaining, speed) : undefined);
    if (origin.open !== open) options.setOpen(open);
  };
  window.addEventListener('touchstart', begin, { passive: true, capture: true });
  window.addEventListener('touchmove', move, { passive: true, capture: true });
  window.addEventListener('touchend', end, { passive: false, capture: true });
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
