export type UpdateKind = 'idle' | 'checking' | 'current' | 'available' | 'downloading' | 'ready' | 'installing' | 'error';

export type UpdateAction = 'check' | 'download' | 'install';

export interface UpdateProgress { downloadedBytes: number; totalBytes?: number }

export interface UpdateStatus {
  kind: UpdateKind;
  version?: string;
  currentVersion?: string;
  body?: string;
  downloadedBytes?: number;
  totalBytes?: number;
  bytesPerSecond?: number;
  message?: string;
  retry?: UpdateAction;
}


export interface UpdateCandidate {
  /** Android 交给系统安装器后应用仍可使用；用户可能取消安装。 */
  readonly keepsAppRunning?: boolean;
  readonly version: string;
  readonly currentVersion: string;
  readonly body?: string;
  download(onProgress: (progress: UpdateProgress) => void): Promise<void>;
  install(): Promise<void>;
  close(): Promise<void>;
}

export interface UpdatePort { check(): Promise<UpdateCandidate | null> }

export interface UpdateOptions {
  port: UpdatePort;
  autoDownload?: boolean;
  onStatus: (status: UpdateStatus) => void;
  beforeInstall: () => Promise<boolean>;
  afterInstallFailure?: () => void;
  afterInstallHandoff?: () => void;
}
