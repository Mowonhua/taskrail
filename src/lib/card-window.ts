import { currentMonitor, getCurrentWindow, LogicalSize, PhysicalPosition, PhysicalSize } from '@tauri-apps/api/window';
import type { Window } from '@tauri-apps/api/window';
import { translate } from './i18n';

export type CardWindow = Pick<Window, 'innerSize' | 'outerPosition' | 'scaleFactor' | 'isMaximized' | 'isFullscreen' | 'isAlwaysOnTop' | 'setSize' | 'setPosition' | 'setMinSize' | 'setAlwaysOnTop' | 'setFullscreen' | 'maximize' | 'unmaximize'>;

export interface CardWindowTransitionOptions { animate?: boolean }

export interface CardWindowAnimationClock {
  now(): number;
  nextFrame(): Promise<number>;
}

interface WindowSnapshot {
  size: PhysicalSize;
  position: PhysicalPosition;
  maximized: boolean;
  fullscreen: boolean;
  alwaysOnTop: boolean;
}

export interface CardWindowController {
  enter(options?: CardWindowTransitionOptions): Promise<void>;
  exit(options?: CardWindowTransitionOptions): Promise<void>;
}

export function createCardWindowController(
  window: CardWindow = getCurrentWindow(),
  getMonitor: typeof currentMonitor = currentMonitor,
  clock?: CardWindowAnimationClock,
): CardWindowController {
  let snapshot: WindowSnapshot | undefined;
  let entered = false;
  let queue: Promise<void> = Promise.resolve();
  const animationClock: CardWindowAnimationClock = clock ?? {
    now: () => performance.now(),
    // 原生窗口的尺寸变化不能依赖 WebView 是否正在绘制；后台限帧时仍须完成切换。
    nextFrame: () => new Promise(resolve => setTimeout(() => resolve(performance.now()), 16)),
  };

  function enqueue(action: () => Promise<void>): Promise<void> {
    const operation = queue.then(action);
    queue = operation.catch(() => {});
    return operation;
  }

  async function animateGeometry(size: PhysicalSize, position: PhysicalPosition): Promise<void> {
    const [fromSize, fromPosition] = await Promise.all([window.innerSize(), window.outerPosition()]);
    const started = animationClock.now();
    while (true) {
      const elapsed = await animationClock.nextFrame() - started;
      const progress = Math.min(1, Math.max(0, elapsed / 200));
      if (progress === 1) return;
      const eased = 1 - (1 - progress) ** 3;
      await window.setSize(new PhysicalSize(
        Math.round(fromSize.width + (size.width - fromSize.width) * eased),
        Math.round(fromSize.height + (size.height - fromSize.height) * eased),
      ));
      await window.setPosition(new PhysicalPosition(
        Math.round(fromPosition.x + (position.x - fromPosition.x) * eased),
        Math.round(fromPosition.y + (position.y - fromPosition.y) * eased),
      ));
    }
  }

  async function restore(options: CardWindowTransitionOptions = {}): Promise<void> {
    if (!snapshot) return;
    const saved = snapshot;
    const errors: unknown[] = [];
    const steps = [
      () => window.setFullscreen(false),
      () => window.unmaximize(),
      ...(options.animate ? [() => animateGeometry(saved.size, saved.position)] : []),
      () => window.setSize(saved.size),
      () => window.setPosition(saved.position),
      () => window.setMinSize(new LogicalSize(680, 480)),
      () => window.setAlwaysOnTop(saved.alwaysOnTop),
      ...(saved.maximized ? [() => window.maximize()] : []),
      ...(saved.fullscreen ? [() => window.setFullscreen(true)] : []),
    ];
    for (const step of steps) {
      try { await step(); } catch (error) { errors.push(error); }
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) throw new AggregateError(errors, translate('恢复窗口状态失败'));
    snapshot = undefined;
    entered = false;
  }

  async function enter(options: CardWindowTransitionOptions = {}): Promise<void> {
    if (entered) return;
    if (snapshot) await restore();
    const [size, position, maximized, fullscreen, alwaysOnTop] = await Promise.all([
      window.innerSize(), window.outerPosition(), window.isMaximized(),
      window.isFullscreen(), window.isAlwaysOnTop(),
    ]);
    snapshot = { size, position, maximized, fullscreen, alwaysOnTop };
    try {
      if (fullscreen) await window.setFullscreen(false);
      if (maximized) await window.unmaximize();
      const [normalSize, normalPosition, monitor] = await Promise.all([
        window.innerSize(), window.outerPosition(), getMonitor(),
      ]);
      snapshot.size = normalSize;
      snapshot.position = normalPosition;
      const scale = monitor?.scaleFactor ?? (options.animate ? await window.scaleFactor() : 1);
      const workArea = monitor?.workArea;
      const width = Math.min(380, workArea ? workArea.size.width / scale : 380);
      const height = Math.min(560, workArea ? workArea.size.height / scale : 560);
      await window.setMinSize(new LogicalSize(Math.min(300, width), Math.min(360, height)));
      let cardPosition = normalPosition;
      if (workArea) {
        const x = Math.max(workArea.position.x, Math.min(normalPosition.x, workArea.position.x + workArea.size.width - Math.round(width * scale)));
        const y = Math.max(workArea.position.y, Math.min(normalPosition.y, workArea.position.y + workArea.size.height - Math.round(height * scale)));
        cardPosition = new PhysicalPosition(x, y);
      }
      const cardSize = new PhysicalSize(Math.round(width * scale), Math.round(height * scale));
      if (options.animate) await animateGeometry(cardSize, cardPosition);
      await window.setSize(options.animate ? cardSize : new LogicalSize(width, height));
      if (workArea || options.animate) await window.setPosition(cardPosition);
      await window.setAlwaysOnTop(true);
      entered = true;
    } catch (error) {
      try { await restore(); } catch (rollbackError) {
        throw new AggregateError([error, rollbackError], translate('进入卡片模式失败，窗口恢复需要重试'));
      }
      throw error;
    }
  }

  return {
    enter: (options) => enqueue(() => enter(options)),
    exit: (options) => enqueue(() => restore(options)),
  };
}
