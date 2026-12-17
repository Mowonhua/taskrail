export type WindowMaterial = 'opaque' | 'transparent' | 'blur' | 'acrylic';

export class WindowMaterialController {
  private queue: Promise<void> = Promise.resolve();
  private revision = 0;
  private veilTimer: ReturnType<typeof setTimeout> | undefined;
  private veilCleanup: (() => void) | undefined;

  constructor(private root: HTMLElement, private applyNative: (material: WindowMaterial, theme: 'light' | 'dark' | 'system', keepTransparentOnBlur: boolean) => Promise<boolean>) {}

  update(material: WindowMaterial, theme: 'light' | 'dark' | 'system' = 'light', keepTransparentOnBlur = false): Promise<void> {
    const revision = ++this.revision;
    if (material === 'opaque' || this.root.dataset.windowTransparent !== 'true') {
      this.root.dataset.windowTransparent = 'false';
      this.clearBackdropVeil();
    }
    const operation = this.queue.then(async () => {
      const supported = await this.applyNative(material, theme, keepTransparentOnBlur);
      if (revision === this.revision) {
        const transparent = supported && material !== 'opaque';
        this.root.dataset.windowTransparent = String(transparent);
        if (!transparent) this.clearBackdropVeil();
      }
    }).catch(error => {
      if (revision === this.revision) {
        this.root.dataset.windowTransparent = 'false';
        this.clearBackdropVeil();
      }
      throw error;
    });
    this.queue = operation.catch(() => {});
    return operation;
  }

  showBackdropVeil(phase: 'hold' | 'fade' = 'fade'): void {
    if (this.root.dataset.windowTransparent !== 'true' || window.matchMedia?.('(prefers-reduced-motion: reduce)').matches) {
      this.clearBackdropVeil();
      return;
    }
    if (phase === 'hold') {
      this.clearBackdropVeil();
      this.root.dataset.backdropVeil = 'active';
      return;
    }
    const next = this.root.dataset.backdropVeil === 'fade-a' ? 'fade-b' : 'fade-a';
    this.clearBackdropVeil();
    this.root.dataset.backdropVeil = next;
    const expectedName = `backdrop-veil-${next}`;
    const onAnimationEnd = (event: AnimationEvent) => {
      const animation = (event as AnimationEvent & { animation?: Animation }).animation;
      const pseudo = (animation?.effect as KeyframeEffect | null | undefined)?.pseudoElement;
      if (pseudo && pseudo !== '::before') return;
      if (!pseudo && event.animationName !== expectedName) return;
      if (this.root.dataset.backdropVeil === next) this.clearBackdropVeil();
    };
    this.root.addEventListener('animationend', onAnimationEnd);
    this.veilCleanup = () => this.root.removeEventListener('animationend', onAnimationEnd);
    this.veilTimer = setTimeout(() => {
      if (this.root.dataset.backdropVeil === next) this.clearBackdropVeil();
    }, 450);
  }

  clearBackdropVeil(): void {
    if (this.veilTimer !== undefined) {
      clearTimeout(this.veilTimer);
      this.veilTimer = undefined;
    }
    this.veilCleanup?.();
    this.veilCleanup = undefined;
    delete this.root.dataset.backdropVeil;
  }

  dispose(): void {
    this.clearBackdropVeil();
  }
}
