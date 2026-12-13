import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage } from '../errors';
import { isTopicError, topicErrorCode } from './errors';
import {
  createTopicBackupController,
  formatBackupTime,
  TauriTopicBackupPort,
  TopicBackupFlushError,
  type TopicBackup,
  type TopicBackupPort,
} from './backups';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));

const SNAPSHOT_A: TopicBackup = {
  id: 'm-1765635300000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  createdAt: 1765635300000,
  size: 2048,
  automatic: false,
};

const SNAPSHOT_B: TopicBackup = {
  id: 'a-1765548900000-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  createdAt: 1765548900000,
  size: 4096,
  automatic: true,
};

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TauriTopicBackupPort', () => {
  it('按现有 Rust 命令名与参数调用列表、手动备份与恢复', async () => {
    const port = new TauriTopicBackupPort();
    native.invoke
      .mockResolvedValueOnce([SNAPSHOT_A, SNAPSHOT_B])
      .mockResolvedValueOnce(SNAPSHOT_A)
      .mockResolvedValueOnce(undefined);

    expect(await port.list()).toEqual([SNAPSHOT_A, SNAPSHOT_B]);
    expect(native.invoke).toHaveBeenNthCalledWith(1, 'list_topic_backups');

    expect(await port.create()).toEqual(SNAPSHOT_A);
    expect(native.invoke).toHaveBeenNthCalledWith(2, 'create_topic_backup');

    await port.restore(SNAPSHOT_B.id);
    expect(native.invoke).toHaveBeenNthCalledWith(3, 'restore_topic_backup', { id: SNAPSHOT_B.id });
  });

  it('保留内核错误码并在失败时不回退到浏览器存储', async () => {
    const port = new TauriTopicBackupPort();
    const setItem = vi.fn();
    vi.stubGlobal('localStorage', { setItem, getItem: vi.fn() });

    native.invoke.mockRejectedValueOnce({ code: 'TOPIC_INVALID', message: '主题备份损坏或与当前版本不兼容。' });
    try {
      await port.restore(SNAPSHOT_B.id);
      expect.unreachable('expected rejection');
    } catch (error) {
      expect(isTopicError(error)).toBe(true);
      expect(topicErrorCode(error)).toBe('TOPIC_INVALID');
      expect(errorMessage(error)).toBe('TOPIC_INVALID: 主题备份损坏或与当前版本不兼容。');
    }

    native.invoke.mockRejectedValueOnce('ipc closed');
    await expect(port.create()).rejects.toMatchObject({ code: 'TOPIC_IO', message: 'ipc closed' });
    expect(setItem).not.toHaveBeenCalled();
  });
});

describe('createTopicBackupController', () => {
  it('创建备份按序锁定并等待画布、会话与配置保存完成后再调用原生命令', async () => {
    const events: string[] = [];
    const port: TopicBackupPort = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => {
        events.push(`create:blocked=${controller.writebackBlocked}`);
        return SNAPSHOT_A;
      }),
      restore: vi.fn(async () => {}),
    };
    const controller = createTopicBackupController({
      port,
      setBusy: busy => events.push(`busy:${busy}`),
      beforeFlush: () => { events.push('beforeFlush'); },
      flushCanvas: async () => { events.push('flushCanvas'); return true; },
      flushSessions: async () => { events.push('flushSessions'); return true; },
      flushConfig: async () => {
        events.push(`flushConfig:blocked=${controller.writebackBlocked}`);
        return true;
      },
      freezeAndReload: vi.fn(),
    });

    const created = await controller.create();
    expect(created).toEqual(SNAPSHOT_A);
    expect(controller.busy).toBe(false);
    expect(controller.writebackBlocked).toBe(false);
    expect(events).toEqual([
      'busy:true',
      'beforeFlush',
      'flushCanvas',
      'flushSessions',
      'flushConfig:blocked=false',
      'create:blocked=true',
      'busy:false',
    ]);
  });

  it('画布、会话或配置任一保存失败时中止操作、解除锁定并允许重试', async () => {
    let canvasOk = false;
    let sessionsOk = false;
    let configOk = false;
    const busyTrace: boolean[] = [];
    const port: TopicBackupPort = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => SNAPSHOT_A),
      restore: vi.fn(async () => {}),
    };
    const freezeAndReload = vi.fn();
    const controller = createTopicBackupController({
      port,
      setBusy: busy => busyTrace.push(busy),
      flushCanvas: async () => canvasOk,
      flushSessions: async () => sessionsOk,
      flushConfig: async () => configOk,
      freezeAndReload,
    });

    await expect(controller.create()).rejects.toMatchObject({ stage: 'canvas' });
    expect(controller.busy).toBe(false);
    expect(port.create).not.toHaveBeenCalled();

    canvasOk = true;
    await expect(controller.restore(SNAPSHOT_A.id)).rejects.toBeInstanceOf(TopicBackupFlushError);
    expect(controller.busy).toBe(false);
    expect(port.restore).not.toHaveBeenCalled();

    sessionsOk = true;
    await expect(controller.restore(SNAPSHOT_A.id)).rejects.toMatchObject({ stage: 'config' });
    expect(controller.busy).toBe(false);
    expect(port.restore).not.toHaveBeenCalled();

    configOk = true;
    expect(await controller.create()).toEqual(SNAPSHOT_A);
    expect(port.create).toHaveBeenCalledTimes(1);
    expect(freezeAndReload).not.toHaveBeenCalled();
    expect(busyTrace).toEqual([true, false, true, false, true, false, true, false]);
  });

  it('恢复失败时保留状态不冻结不重载，重试成功后永久阻断回写', async () => {
    let shouldFail = true;
    const savedConfigs: string[] = [];
    const savedDocs: string[] = [];
    let pendingTimer: ReturnType<typeof setTimeout> | undefined;
    let reloaded = false;

    const persistConfig = () => {
      if (controller.writebackBlocked) return false;
      savedConfigs.push('old-config');
      return true;
    };
    const flushDoc = () => {
      if (controller.busy || controller.writebackBlocked) return;
      savedDocs.push('old-doc');
    };

    const port: TopicBackupPort = {
      list: vi.fn(async () => [SNAPSHOT_A]),
      create: vi.fn(async () => SNAPSHOT_A),
      restore: vi.fn(async () => {
        if (shouldFail) throw { code: 'TOPIC_INVALID', message: '损坏快照' };
      }),
    };

    const controller = createTopicBackupController({
      port,
      flushSessions: async () => true,
      flushConfig: async () => persistConfig(),
      freezeAndReload: () => {
        clearTimeout(pendingTimer);
        reloaded = true;
        // 模拟 reload 同步派发 beforeunload 与迟到回调
        if (!controller.writebackBlocked) savedConfigs.push('beforeunload-config');
        flushDoc();
      },
    });

    await expect(controller.restore(SNAPSHOT_A.id)).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    expect(controller.busy).toBe(false);
    expect(controller.writebackBlocked).toBe(false);
    expect(reloaded).toBe(false);
    expect(savedConfigs).toEqual(['old-config']);

    shouldFail = false;
    pendingTimer = setTimeout(() => { persistConfig(); flushDoc(); }, 10);
    await controller.restore(SNAPSHOT_A.id);

    expect(reloaded).toBe(true);
    expect(controller.busy).toBe(true);
    expect(controller.writebackBlocked).toBe(true);
    // 恢复成功后迟到的配置保存、正文保存和列表读取全部被阻断
    expect(persistConfig()).toBe(false);
    flushDoc();
    await new Promise(resolve => setTimeout(resolve, 25));
    expect(savedConfigs).toEqual(['old-config', 'old-config']);
    expect(savedDocs).toEqual([]);
    await expect(controller.list()).rejects.toMatchObject({ code: 'TOPIC_LOCKED' });
  });

  it('拒绝并发备份或恢复请求', async () => {
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    const port: TopicBackupPort = {
      list: vi.fn(async () => []),
      create: vi.fn(async () => { await gate; return SNAPSHOT_A; }),
      restore: vi.fn(async () => {}),
    };
    const controller = createTopicBackupController({
      port,
      flushSessions: async () => true,
      flushConfig: async () => true,
      freezeAndReload: vi.fn(),
    });

    const first = controller.create();
    await expect(controller.restore(SNAPSHOT_A.id)).rejects.toMatchObject({ code: 'TOPIC_LOCKED' });
    release();
    await expect(first).resolves.toEqual(SNAPSHOT_A);
  });
});

describe('formatBackupTime', () => {
  it('按本地时间输出无斜杠无中点的定宽格式并容错非法时间戳', () => {
    const timestamp = new Date(2026, 11, 13, 9, 5, 7).getTime();
    expect(formatBackupTime(timestamp)).toBe('2026-12-13 09:05:07');
    expect(formatBackupTime(0)).toBe('');
    expect(formatBackupTime(Number.NaN)).toBe('');
  });
});
