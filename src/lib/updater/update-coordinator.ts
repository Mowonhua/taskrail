import { translate } from '../i18n';
import type { UpdateCandidate, UpdateOptions, UpdateStatus } from './contracts';
import { errorMessage } from '../errors';


export class UpdateCoordinator {
  private snapshot: UpdateStatus = { kind: 'idle' };
  private candidate: UpdateCandidate | null = null;
  private downloaded = false;
  private autoDownload: boolean;
  private disposed = false;
  private pending: Promise<void> | null = null;
  private speedSamples: { time: number; bytes: number }[] = [];

  constructor(private readonly options: UpdateOptions) { this.autoDownload = options.autoDownload ?? true; }

  get status(): Readonly<UpdateStatus> { return this.snapshot; }

  check(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.disposed || this.downloaded) return Promise.resolve();
    return this.run(() => this.checkLatest());
  }

  download(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.disposed || !this.candidate || this.downloaded) return Promise.resolve();
    return this.run(() => this.downloadCandidate());
  }

  install(): Promise<void> {
    if (this.pending) return this.pending;
    if (this.disposed || !this.candidate || !this.downloaded || this.snapshot.kind === 'installing') return Promise.resolve();
    return this.run(() => this.installCandidate());
  }

  retry(): Promise<void> {
    if (this.snapshot.retry === 'check') return this.check();
    if (this.snapshot.retry === 'download') return this.download();
    if (this.snapshot.retry === 'install') return this.install();
    return this.pending ?? Promise.resolve();
  }

  setAutoDownload(enabled: boolean): void {
    this.autoDownload = enabled;
    if (enabled && this.snapshot.kind === 'available') void this.download();
  }

  dispose(): void {
    if (this.disposed) return;
    this.disposed = true;
    if (!this.pending) void this.closeCandidate();
  }

  private run(operation: () => Promise<void>): Promise<void> {
    this.pending = Promise.resolve().then(async () => {
      if (!this.disposed) await operation();
    }).finally(async () => {
      if (this.disposed) await this.closeCandidate();
      this.pending = null;
    });
    return this.pending;
  }

  private async checkLatest(): Promise<void> {
    this.publish({ kind: 'checking' });
    try {
      await this.closeCandidate();
      if (this.disposed) return;
      const candidate = await this.options.port.check();
      if (this.disposed) { await this.release(candidate); return; }
      this.candidate = candidate;
      if (!candidate) { this.publish({ kind: 'current' }); return; }
      this.publish({ kind: 'available' });
      if (this.autoDownload && !this.disposed) await this.downloadCandidate();
    } catch (error) { this.publish({ kind: 'error', message: errorMessage(error), retry: 'check' }); }
  }

  private async downloadCandidate(): Promise<void> {
    const candidate = this.candidate;
    if (!candidate || this.disposed) return;
    this.publish({ kind: 'downloading', downloadedBytes: 0 });
    if (this.disposed) return;
    let active = true;
    this.speedSamples = [];
    try {
      await candidate.download(progress => {
        if (active) {
          const bytesPerSecond = this.sampleSpeed(progress.downloadedBytes);
          this.publish({ kind: 'downloading', ...progress, ...(bytesPerSecond === undefined ? {} : { bytesPerSecond }) });
        }
      });
      if (this.disposed) return;
      this.downloaded = true;
      this.publish({ kind: 'ready' });
    } catch (error) { this.publish({ kind: 'error', message: errorMessage(error), retry: 'download' }); }
    finally { active = false; }
  }

  private async installCandidate(): Promise<void> {
    const candidate = this.candidate;
    if (!candidate || this.disposed) return;
    this.publish({ kind: 'installing' });
    if (this.disposed) return;
    try {
      const saved = await this.options.beforeInstall();
      if (!saved) throw new Error(translate('请先解决未保存的更改或文件冲突，再重试安装更新。'));
      if (this.disposed) { this.options.afterInstallFailure?.(); return; }
      // Windows 原生安装成功后直接退出；所有会话和配置必须在此前完成保存。
      await candidate.install();
      // Android 系统安装器可能被取消，交接后恢复编辑并保留已校验包供再次安装。
      if (candidate.keepsAppRunning) {
        this.options.afterInstallHandoff?.();
        this.publish({ kind: 'ready' });
      }
    } catch (error) {
      this.options.afterInstallFailure?.();
      this.publish({ kind: 'error', message: errorMessage(error), retry: 'install' });
    }
  }

  private sampleSpeed(downloadedBytes: number): number | undefined {
    const now = Date.now();
    const samples = this.speedSamples;
    samples.push({ time: now, bytes: downloadedBytes });
    while (samples.length > 1 && now - samples[0].time > 2000) samples.shift();
    const elapsed = now - samples[0].time;
    if (elapsed <= 0) return undefined;
    return Math.max(0, (downloadedBytes - samples[0].bytes) / elapsed * 1000);
  }

  private publish(status: UpdateStatus): void {
    if (this.disposed) return;
    const candidate = this.candidate;
    this.snapshot = candidate && status.kind !== 'checking'
      ? { version: candidate.version, currentVersion: candidate.currentVersion, body: candidate.body, ...status }
      : status;
    this.options.onStatus(this.snapshot);
  }

  private async closeCandidate(): Promise<void> {
    const candidate = this.candidate;
    this.candidate = null;
    this.downloaded = false;
    await this.release(candidate);
  }

  private async release(candidate: UpdateCandidate | null): Promise<void> {
    try { await candidate?.close(); } catch { }
  }
}
