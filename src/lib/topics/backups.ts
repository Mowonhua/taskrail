/**
 * 文件职责：封装本机主题快照的 Tauri 命令调用、写入屏障与恢复后回写阻断。
 * 定义范围：仅面向原生环境的备份列表、手动备份、恢复及时间格式化；不修改 TopicPort，不回退到浏览器存储。
 */
import { invoke } from '@tauri-apps/api/core';
import { translate } from '../i18n';
import { normalizeTopicError, TopicError } from './errors';

export interface TopicBackup {
  id: string;
  createdAt: number;
  size: number;
  automatic: boolean;
}

export interface TopicBackupPort {
  list(): Promise<TopicBackup[]>;
  create(): Promise<TopicBackup>;
  restore(id: string): Promise<void>;
}

export type TopicBackupFlushStage = 'canvas' | 'session' | 'config';

export class TopicBackupFlushError extends Error {
  readonly stage: TopicBackupFlushStage;

  constructor(stage: TopicBackupFlushStage, message: string) {
    super(message);
    this.name = 'TopicBackupFlushError';
    this.stage = stage;
  }
}

export interface TopicBackupHost {
  port: TopicBackupPort;
  setBusy?: (busy: boolean) => void;
  beforeFlush?: () => Promise<void> | void;
  flushCanvas?: () => Promise<boolean>;
  flushSessions: () => Promise<boolean>;
  flushConfig: () => Promise<boolean>;
  freezeAndReload: () => void;
}

export interface TopicBackupController {
  readonly busy: boolean;
  readonly writebackBlocked: boolean;
  list(): Promise<TopicBackup[]>;
  create(): Promise<TopicBackup>;
  restore(id: string): Promise<void>;
}

async function command<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  try {
    return args === undefined ? await invoke<T>(name) : await invoke<T>(name, args);
  } catch (cause: unknown) {
    throw normalizeTopicError(cause);
  }
}

export class TauriTopicBackupPort implements TopicBackupPort {
  list(): Promise<TopicBackup[]> {
    return command<TopicBackup[]>('list_topic_backups');
  }

  create(): Promise<TopicBackup> {
    return command<TopicBackup>('create_topic_backup');
  }

  restore(id: string): Promise<void> {
    return command<void>('restore_topic_backup', { id });
  }
}

/**
 * 协调原生备份与恢复的串行屏障：
 * flushing 阶段锁住界面并等待画布、全部会话与配置落盘；
 * running/restored 阶段阻断任何新配置与正文回写，恢复成功后永久保持阻断直至页面重载。
 */
export function createTopicBackupController(host: TopicBackupHost): TopicBackupController {
  let phase: 'idle' | 'flushing' | 'running' | 'restored' = 'idle';
  const currentPhase = (): 'idle' | 'flushing' | 'running' | 'restored' => phase;

  async function runBarrier<T>(action: () => Promise<T>, finish: (value: T) => void): Promise<T> {
    if (phase !== 'idle') {
      throw new TopicError('TOPIC_LOCKED', translate('正在处理备份操作，请稍候。'));
    }
    phase = 'flushing';
    host.setBusy?.(true);
    try {
      await host.beforeFlush?.();
      if (host.flushCanvas && !(await host.flushCanvas())) {
        throw new TopicBackupFlushError('canvas', translate('画布仍有未保存内容，请先处理保存失败后再试。'));
      }
      if (!(await host.flushSessions())) {
        throw new TopicBackupFlushError('session', translate('仍有未保存的正文或存在冲突，请先处理后再试。'));
      }
      if (!(await host.flushConfig())) {
        throw new TopicBackupFlushError('config', translate('配置保存失败，请先处理后再试。'));
      }
      phase = 'running';
      const result = await action();
      finish(result);
      return result;
    } catch (error) {
      if (currentPhase() !== 'restored') {
        phase = 'idle';
        host.setBusy?.(false);
      }
      throw error;
    }
  }

  return {
    get busy(): boolean {
      return phase !== 'idle';
    },
    get writebackBlocked(): boolean {
      return phase === 'running' || phase === 'restored';
    },
    list(): Promise<TopicBackup[]> {
      if (phase === 'restored') {
        return Promise.reject(new TopicError('TOPIC_LOCKED', translate('正在重新加载已恢复的数据。')));
      }
      return host.port.list();
    },
    create(): Promise<TopicBackup> {
      return runBarrier(
        () => host.port.create(),
        () => {
          phase = 'idle';
          host.setBusy?.(false);
        },
      );
    },
    restore(id: string): Promise<void> {
      return runBarrier(
        async () => {
          await host.port.restore(id);
          phase = 'restored';
          host.freezeAndReload();
        },
        () => {},
      );
    },
  };
}

export function formatBackupTime(timestamp: number): string {
  if (!Number.isFinite(timestamp) || timestamp <= 0) return '';
  const date = new Date(timestamp);
  if (Number.isNaN(date.getTime())) return '';
  const pad = (value: number) => String(value).padStart(2, '0');
  return `${date.getFullYear()}-${pad(date.getMonth() + 1)}-${pad(date.getDate())} ${pad(date.getHours())}:${pad(date.getMinutes())}:${pad(date.getSeconds())}`;
}
