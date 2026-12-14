import { afterEach, describe, expect, it, vi } from 'vitest';
import { mount, tick, unmount } from 'svelte';
import SettingsPanel from '../SettingsPanel.svelte';
import { defaultPreferences } from '../config-defaults';
import { setLocalePreference } from '../i18n';
import { builtInThemes } from '../themes';
import {
  createTopicBackupController,
  type TopicBackup,
  type TopicBackupController,
  type TopicBackupPort,
} from './backups';

const mounted: Record<string, unknown>[] = [];

function mountSettings(options: {
  desktop?: boolean;
  configReady?: boolean;
  backups?: TopicBackupController;
  backupBusy?: boolean;
}) {
  const target = document.createElement('div');
  document.body.append(target);
  const instance = mount(SettingsPanel, {
    target,
    props: {
      startPage: 'updates',
      showServices: false,
      showAgents: false,
      preferences: { ...defaultPreferences },
      themes: [...builtInThemes],
      selectedTheme: builtInThemes[0],
      material: 'opaque',
      desktop: options.desktop ?? false,
      configReady: options.configReady ?? true,
      importBusy: false,
      exportBusy: false,
      canRemoveTheme: false,
      onImport: async () => {},
      onExport: async () => {},
      onRemove: () => {},
      backups: options.backups,
      backupBusy: options.backupBusy ?? false,
    },
  });
  mounted.push(instance);
  return target;
}

function openBackupsSection(root: HTMLElement): HTMLDetailsElement {
  const details = root.querySelector<HTMLDetailsElement>('.settings-backups')!;
  details.querySelector<HTMLElement>('summary')!.click();
  return details;
}

const SNAPSHOT_OLD: TopicBackup = {
  id: 'a-1765548900000-bbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb',
  createdAt: new Date(2026, 11, 12, 8, 30, 0).getTime(),
  size: 1536,
  automatic: true,
};

const SNAPSHOT_NEW: TopicBackup = {
  id: 'm-1765635300000-aaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa',
  createdAt: new Date(2026, 11, 13, 21, 15, 30).getTime(),
  size: 4096,
  automatic: false,
};

afterEach(async () => {
  while (mounted.length) {
    await unmount(mounted.pop()!);
  }
  document.body.innerHTML = '';
  setLocalePreference('zh-CN');
  vi.restoreAllMocks();
});

describe('SettingsPanel 数据备份入口与交互', () => {
  it('浏览器预览不显示数据备份入口', async () => {
    const root = mountSettings({ desktop: false, backups: undefined });
    await tick();
    expect(root.querySelector('.settings-backups')).toBeNull();
    expect(root.textContent).not.toContain('数据备份');
  });

  it('原生环境（含 Android 非桌面）展开后展示快照时间、类型、大小并支持英文切换', async () => {
    const port: TopicBackupPort = {
      list: vi.fn(async () => [SNAPSHOT_OLD]),
      create: vi.fn(async () => SNAPSHOT_NEW),
      restore: vi.fn(async () => {}),
    };
    const controller = createTopicBackupController({
      port,
      flushSessions: async () => true,
      flushConfig: async () => true,
      freezeAndReload: vi.fn(),
    });

    // desktop=false 但提供 backups，对应 Android 原生环境
    const root = mountSettings({ desktop: false, backups: controller });
    await tick();
    const details = root.querySelector<HTMLDetailsElement>('.settings-backups');
    expect(details).not.toBeNull();
    expect(details!.open).toBe(false);
    expect(port.list).not.toHaveBeenCalled();

    openBackupsSection(root);
    await vi.waitFor(() => expect(root.querySelectorAll('.settings-backup-row').length).toBe(1));
    expect(port.list).toHaveBeenCalledTimes(1);
    const row = root.querySelector('.settings-backup-row')!;
    expect(row.textContent).toContain('2026-12-12 08:30:00');
    expect(row.textContent).toContain('自动');
    expect(row.textContent).toContain('1.5 KB');

    // 立即备份后新快照进入列表顶部
    const backupButton = [...root.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '立即备份')!;
    backupButton.click();
    await vi.waitFor(() => expect(root.querySelectorAll('.settings-backup-row').length).toBe(2));
    expect(root.querySelector('.settings-backup-row')!.textContent).toContain('手动');
    expect(root.querySelector('.settings-backup-status')?.textContent).toContain('已创建备份');

    setLocalePreference('en');
    await tick();
    expect(root.querySelector('.settings-backups summary')!.textContent).toContain('Data backups');
    expect(root.querySelector('.settings-backup-row')!.textContent).toContain('Manual');
  });

  it('恢复前二次确认告知先保留当前副本，取消与 Escape 均不动数据', async () => {
    const flushSessions = vi.fn(async () => true);
    const flushConfig = vi.fn(async () => true);
    const freezeAndReload = vi.fn();
    const port: TopicBackupPort = {
      list: vi.fn(async () => [SNAPSHOT_NEW]),
      create: vi.fn(async () => SNAPSHOT_NEW),
      restore: vi.fn(async () => {}),
    };
    const controller = createTopicBackupController({
      port,
      flushSessions,
      flushConfig,
      freezeAndReload,
    });

    const root = mountSettings({ desktop: true, backups: controller });
    const parentEscaped = vi.fn();
    root.addEventListener('keydown', event => {
      if (event.key === 'Escape') parentEscaped();
    });

    openBackupsSection(root);
    await vi.waitFor(() => expect(root.querySelector('.settings-backup-restore')).not.toBeNull());

    const restoreBtn = root.querySelector<HTMLButtonElement>('.settings-backup-restore')!;
    restoreBtn.click();
    await tick();

    const confirm = root.querySelector<HTMLElement>('.settings-backup-confirm');
    expect(confirm).not.toBeNull();
    expect(confirm!.textContent).toContain('自动保留当前副本');
    const cancelBtn = [...confirm!.querySelectorAll('button')].find(btn => btn.textContent?.trim() === '取消')!;
    await vi.waitFor(() => expect(document.activeElement).toBe(cancelBtn));

    // 点击取消不触碰数据，并把焦点交回触发恢复按钮
    cancelBtn.click();
    await vi.waitFor(() => expect(document.activeElement).toBe(restoreBtn));
    expect(root.querySelector('.settings-backup-confirm')).toBeNull();
    expect(flushSessions).not.toHaveBeenCalled();
    expect(flushConfig).not.toHaveBeenCalled();
    expect(port.restore).not.toHaveBeenCalled();
    expect(freezeAndReload).not.toHaveBeenCalled();

    // 再次打开确认并按 Escape，仅取消确认且不冒泡关闭外层对话框
    restoreBtn.click();
    await tick();
    const confirmAgain = root.querySelector<HTMLElement>('.settings-backup-confirm')!;
    confirmAgain.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(root.querySelector('.settings-backup-confirm')).toBeNull();
    expect(parentEscaped).not.toHaveBeenCalled();
    expect(port.restore).not.toHaveBeenCalled();
  });

  it('恢复失败保留状态可重试，恢复成功后阻止 beforeunload 与迟到配置回写', async () => {
    let failOnce = true;
    const configWrites: string[] = [];
    const docWrites: string[] = [];
    let reloaded = false;

    const port: TopicBackupPort = {
      list: vi.fn(async () => [SNAPSHOT_OLD]),
      create: vi.fn(async () => SNAPSHOT_NEW),
      restore: vi.fn(async () => {
        if (failOnce) {
          failOnce = false;
          throw { code: 'TOPIC_IO', message: '磁盘暂时忙碌' };
        }
      }),
    };

    const controller = createTopicBackupController({
      port,
      flushSessions: async () => true,
      flushConfig: async () => {
        if (controller.writebackBlocked) return false;
        configWrites.push('pre-restore');
        return true;
      },
      freezeAndReload: () => {
        reloaded = true;
        window.dispatchEvent(new Event('beforeunload'));
      },
    });

    const onBeforeUnload = () => {
      if (controller.busy || controller.writebackBlocked) return;
      configWrites.push('stale-beforeunload-config');
      docWrites.push('stale-beforeunload-doc');
    };
    window.addEventListener('beforeunload', onBeforeUnload);

    try {
      const root = mountSettings({ desktop: true, backups: controller });
      openBackupsSection(root);
      await vi.waitFor(() => expect(root.querySelector('.settings-backup-restore')).not.toBeNull());

      root.querySelector<HTMLButtonElement>('.settings-backup-restore')!.click();
      await tick();

      const confirmButton = () =>
        [...root.querySelectorAll<HTMLButtonElement>('.settings-backup-confirm button')].find(
          btn => btn.classList.contains('primary'),
        )!;

      // 首次确认失败：展示错误、保留确认态、不重载、可重试
      confirmButton().click();
      await vi.waitFor(() => expect(root.querySelector('.settings-backup-error')?.textContent).toContain('磁盘暂时忙碌'));
      expect(reloaded).toBe(false);
      expect(controller.busy).toBe(false);
      expect(controller.writebackBlocked).toBe(false);
      expect(confirmButton().disabled).toBe(false);

      // 重试成功：触发冻结与重载，beforeunload 不会回写旧配置或正文
      confirmButton().click();
      await vi.waitFor(() => expect(reloaded).toBe(true));
      expect(controller.writebackBlocked).toBe(true);
      expect(confirmButton().disabled).toBe(true);
      expect(configWrites).toEqual(['pre-restore', 'pre-restore']);
      expect(docWrites).toEqual([]);
    } finally {
      window.removeEventListener('beforeunload', onBeforeUnload);
    }
  });
});
