import 'fake-indexeddb/auto';
import { defaultPreferences } from '../config-defaults';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { EditorView } from '@codemirror/view';
import { EditorState, StateEffect, Transaction } from '@codemirror/state';
import { mount, tick, unmount } from 'svelte';
import App from '../../App.svelte';
import { BrowserFilePort } from '../browser-files';
import { builtInThemes, paletteKeys, parseTheme, type ThemeDefinition } from '../themes';
import type { AppConfig, ProjectView } from '../contracts';
import { setLocalePreference } from '../i18n';
import { clipboard } from '../clipboard';
import type { CanvasEngineOptions } from '../canvas/engine-port';
import { scanCanvasBlocks, serializeCanvasDocument } from '../canvas/model';
import { createCanvasAssetPort } from '../canvas/assets';
import { parseDocument } from '../markdown';
import { createTaskAnchors, getTaskAnchors } from '../editor/task-anchors';
import { BrowserTopicPort, type CreateTopicInput, type SaveTopicInput, type TopicSummary, type UpdateTopicInput } from '../topics';
import { exportTopicZip } from './topic-transfer';
import { SaveCoordinator } from './save-coordinator';
import { serviceScopeKey, type ServiceConnection } from '../collaboration/connections';
import type { AgentGrant } from '../collaboration/client';
import type { ServiceDirectory } from '../collaboration/directory';

const canvasBoundary = vi.hoisted(() => ({
  addImage: null as null | (() => void),
  edit: null as null | ((elements: Record<string, unknown>[]) => void),
  tryEdit: null as null | ((elements: Record<string, unknown>[]) => boolean),
}));
// jsdom 不提供 Canvas 渲染；只替换白板引擎，保留真实全页组件、提交队列、编辑器和保存器。
vi.mock('../canvas/engine', async () => {
  const { CanvasSaveQueue } = await import('../canvas/save-queue');
  return { mountCanvasEngine: async (options: CanvasEngineOptions) => {
    const queue = new CanvasSaveQueue(options);
    let title = options.session.document.title;
    let elements = [...options.session.document.elements];
    let locked = false;
    const update = () => queue.update({ title, elements, files: {} });
    canvasBoundary.addImage = () => queue.update({
      title,
      elements: [{ id: 'picture', type: 'image', fileId: 'image', x: 0, y: 0, width: 10, height: 10 }],
      files: { image: { id: 'image', dataURL: 'data:image/jpeg;base64,/9j/AQ==', mimeType: 'image/jpeg', created: 1 } },
    });
    canvasBoundary.edit = next => { elements = next; update(); };
    // jsdom 不执行 inert 的浏览器输入阻断；在引擎边界复现浏览器对用户输入的准入条件。
    canvasBoundary.tryEdit = next => {
      if (locked) return false;
      for (let node: HTMLElement | null = options.host; node; node = node.parentElement) if (node.inert) return false;
      elements = next; update(); return true;
    };
    return {
      setTitle(next: string) { title = next; update(); }, setAppearance() {}, canCloseWithEscape: () => true,
      setLocked(value: boolean) { locked = value; }, addImage: async () => {},
      flush: () => queue.flush(), exportPNG: async () => new Blob(), dispose: () => { queue.dispose(); canvasBoundary.edit = null; canvasBoundary.tryEdit = null; canvasBoundary.addImage = null; },
    };
  } };
});

const desktopBoundary = vi.hoisted(() => ({
  enabled: false,
  close: null as null | ((event: { preventDefault: () => void }) => Promise<void>),
  resized: null as null | (() => void),
  focused: null as null | ((event: { payload: boolean }) => void),
  restored: null as null | (() => void),
  agentRegistered: null as null | ((event: { payload: { serviceId: string; agentId: string; name: string } }) => void),
  maximized: false,
  invoke: vi.fn<(...args: unknown[]) => Promise<unknown>>(async () => true),
  minimize: vi.fn(async () => {}),
  toggleMaximize: vi.fn(async () => {}),
  requestClose: vi.fn(async () => {}),
  destroy: vi.fn(async () => {}),
  save: vi.fn<() => Promise<string | null>>(async () => null),
  updateCheck: vi.fn<() => Promise<unknown>>(async () => null),
  updateInstall: vi.fn(async () => {}),
  updateDownload: vi.fn(async (_progress: unknown) => {}),
  updateClose: vi.fn(async () => {}),
  enterCard: vi.fn<() => Promise<void>>(async () => {}),
  exitCard: vi.fn<() => Promise<void>>(async () => {}),
  openDialog: vi.fn<() => Promise<string | string[] | null>>(async () => null),
}));
vi.mock('@tauri-apps/api/event', () => ({ listen: async (event: string, callback: NonNullable<typeof desktopBoundary.agentRegistered> | (() => void)) => {
  if (event === 'taskrail:window-restored') {
    desktopBoundary.restored = callback as () => void;
    return () => { desktopBoundary.restored = null; };
  }
  if (event === 'agent-registered') {
    desktopBoundary.agentRegistered = callback;
    return () => { desktopBoundary.agentRegistered = null; };
  }
  return () => {};
} }));
vi.mock('@tauri-apps/api/path', () => ({
  appDataDir: async () => '/app-data',
  join: async (...parts: string[]) => parts.join('/'),
}));
vi.mock('@tauri-apps/plugin-fs', () => ({
  mkdir: vi.fn(async () => {}),
  readTextFile: vi.fn(async () => ''),
  writeTextFile: vi.fn(async () => {}),
  readFile: vi.fn(async () => new Uint8Array()),
  writeFile: vi.fn(async () => {}),
}));
vi.mock('../card-window', () => ({ createCardWindowController: () => ({ enter: desktopBoundary.enterCard, exit: desktopBoundary.exitCard }) }));
vi.mock('../updater/tauri', () => ({ TauriUpdatePort: class { check = desktopBoundary.updateCheck; } }));
vi.mock('../updater/android', () => ({ AndroidUpdatePort: class { check = desktopBoundary.updateCheck; } }));
vi.mock('@tauri-apps/api/app', () => ({ onBackButtonPress: async () => ({ unregister() {} }), exit: vi.fn() }));
vi.mock('@tauri-apps/plugin-dialog', () => ({ save: desktopBoundary.save, open: desktopBoundary.openDialog }));
vi.mock('@tauri-apps/api/core', () => ({ isTauri: () => desktopBoundary.enabled, convertFileSrc: (path: string) => path, invoke: desktopBoundary.invoke }));
// 仅替换桌面文件与窗口事件边界；主题库在原生模式下经真实 TauriTopicPort 走 invoke 转发到测试仓储，浏览器模式直连真实 BrowserTopicPort。
vi.mock('../files/tauri', async () => {
  const { BrowserFilePort } = await import('../browser-files');
  return { TauriFilePort: BrowserFilePort, openExternalLink: vi.fn(async () => {}), openLocalDocument: vi.fn(async () => {}) };
});
vi.mock('../files/android', async () => {
  const { BrowserFilePort } = await import('../browser-files');
  class TestAndroidFilePort extends BrowserFilePort {
    async exportText(): Promise<boolean> { return true; }
  }
  return { AndroidFilePort: TestAndroidFilePort };
});
vi.mock('@tauri-apps/api/window', () => ({ getCurrentWindow: () => ({
  minimize: desktopBoundary.minimize,
  toggleMaximize: desktopBoundary.toggleMaximize,
  isMaximized: async () => desktopBoundary.maximized,
  isFocused: async () => true,
  onResized: async (callback: () => void) => {
    desktopBoundary.resized = callback;
    return () => { desktopBoundary.resized = null; };
  },
  onFocusChanged: async (callback: (event: { payload: boolean }) => void) => {
    desktopBoundary.focused = callback;
    return () => { desktopBoundary.focused = null; };
  },
  close: desktopBoundary.requestClose,
  onCloseRequested: async (callback: (event: { preventDefault: () => void }) => Promise<void>) => {
    desktopBoundary.close = callback;
    return () => { desktopBoundary.close = null; };
  },
  destroy: desktopBoundary.destroy,
}) }));

const files = new BrowserFilePort();
let topicStore = new BrowserTopicPort();
function topicRecoveryPath(id: string): string {
  return `${desktopBoundary.enabled ? '/app-data/topics' : 'topics'}/${id}.md`;
}
async function dispatchNativeInvoke(command: string, args?: Record<string, unknown>): Promise<unknown> {
  if (command === 'read_topic_connections') return [];
  if (command === 'read_service_directory') return { directory: null, topicScopes: {} };
  if (command === 'read_agent_registration') return { serviceId: 'local', enabled: false };
  if (command === 'topic_service_info') return { running: false, lan: false, urls: [] };
  if (command === 'topic_rpc') {
    const { action } = args?.request as { action: string };
    if (action === 'service_info') return { serviceId: '129b7a21-2a06-41c0-8afb-d75464ed69e0', registration: 'invite' };
    if (action === 'account_info') return { owner: true, hasPassword: false };
    if (action === 'collab_pull') return new Promise(() => {});
    if (action === 'task_activity' || action === 'inbox') return [];
    if (action === 'role') return 'owner';
    if (action === 'profile') return { id: 'local', name: '本机用户', kind: 'user', avatar: null };
    if (action === 'agents' || action === 'members') return [];
    if (action === 'discussion_agents') return { participants: [], candidates: [], active: [] };
  }
  if (command === 'list_topics') return topicStore.list();
  if (command === 'read_topic') return topicStore.read(String(args?.id));
  if (command === 'create_topic') return topicStore.create(args?.input as CreateTopicInput);
  if (command === 'save_topic') return topicStore.save(args?.input as SaveTopicInput);
  if (command === 'update_topic') return topicStore.update(args?.input as UpdateTopicInput);
  if (command === 'delete_topic') return topicStore.remove(String(args?.id), Number(args?.expectedRevision));
  return true;
}

it('完成子任务经过自动保存、外部检查重载及重启仍保留父子拓扑，归档只包含完整任务树', async () => {
  const source = '- [ ] 父\n  - [ ] 子\n    子正文\n  - [ ] 待办\n\n# 归档\n\n- [x] 历史归档\n';
  const expected = '- [ ] 父\n  - [ ] 待办\n  - [x] 子\n    子正文\n\n# 归档\n\n- [x] 历史归档\n';
  await start([source]);
  documentInput().querySelectorAll<HTMLButtonElement>('[role="checkbox"][aria-checked="false"]')[1].click();
  await tick();
  await savedText(firstTopic, expected);
  await new Promise(resolve => setTimeout(resolve, 1000));
  expect((await topicStore.read(firstTopic.id)).text).toBe(expected);
  expect(button(/^归档/).textContent?.replace(/\s/g, '')).toBe('归档1');
  const baseline = await topicStore.read(firstTopic.id);
  const external = expected.replace('- [ ] 父', '- [ ] 外部父');
  await topicStore.save({
    id: firstTopic.id,
    expectedRevision: baseline.revision,
    operationId: crypto.randomUUID(),
    text: external,
    anchors: createTaskAnchors(parseDocument(external)),
  });
  window.dispatchEvent(new Event('focus'));
  await vi.waitFor(() => expect(documentInput().textContent).toContain('外部父'));
  await new Promise(resolve => setTimeout(resolve, 750));
  expect((await topicStore.read(firstTopic.id)).text).toBe(external);
  expect(button(/^归档/).textContent?.replace(/\s/g, '')).toBe('归档1');
  await remount();
  expect((await topicStore.read(firstTopic.id)).text).toBe(external);
  expect(button(/^归档/).textContent?.replace(/\s/g, '')).toBe('归档1');
});
it('系统设置中的归档任务子页可同时清理当前和未打开的主题，刷新归档计数并保留未归档任务', async () => {
  desktopBoundary.enabled = true;
  vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
  const remaining = '- [ ] 今天\n\n# 归档\n\n';
  desktopBoundary.invoke.mockImplementation(async (command, payload) => {
    if (command === 'cli_status') return { installation: 'ok', pathStatus: 'ok' };
    const args = payload as Record<string, unknown> | undefined;
    if (command === 'topic_rpc') {
      const { action, params } = args?.request as { action: string; params: { topics: { topic: string; expectedRevision: number }[] } };
      if (action === 'archive_topics') {
        return (await topicStore.list()).map(item => ({ ...item, days: 0, count: item.revision === 1 ? 1 : 0 }));
      }
      if (action === 'clear_archives') {
        for (const { topic, expectedRevision } of params.topics) {
          const doc = await topicStore.read(topic);
          await topicStore.save({
            id: topic, expectedRevision, operationId: crypto.randomUUID(),
            text: remaining, anchors: doc.anchors.slice(0, 1),
          });
        }
        return params.topics.length;
      }
    }
    return dispatchNativeInvoke(String(command), args);
  });
  await start([remaining + '- [x] 已完成\n', remaining + '- [x] 第二项\n']);
  const archived = button(/^归档/);
  expect(archived.textContent?.trim()).toContain('1');
  button('更多操作').click(); await tick();
  button('设置').click(); await tick();
  button('编辑器').click(); await tick();
  expect(findButton('清理归档任务')).toBeUndefined();
  button('系统').click(); await tick();
  button('归档任务').click(); await tick();
  await vi.waitFor(() => expect(button('清理归档任务').disabled).toBe(true));
  document.querySelector<HTMLInputElement>('.archive-topics .heading input')!.click(); await tick();
  button('清理归档任务').click();
  await vi.waitFor(() => expect(document.querySelector('dialog[open][aria-label="清理归档任务"]')?.textContent).toContain('2 个归档任务'));
  button('永久删除').click();
  await vi.waitFor(() => expect(archived.textContent?.trim()).not.toContain('1'));
  await vi.waitFor(() => expect(document.querySelector('dialog[open]')).toBeNull());
  expect(button('清理归档任务').disabled).toBe(true);
  expect(button('设置保留期限').disabled).toBe(false);
  expect((await topicStore.read(firstTopic.id)).text).toBe(remaining);
  expect((await topicStore.read(secondTopic.id)).text).toBe(remaining);
  expect(documentInput().textContent).toContain('今天');
});

describe('命令行工具设置', () => {
  const build = '0.8.8 (ac68818)';
  const agentPath = 'C:\\Program Files\\Taskrail\\bin\\taskrail-agent.exe';

  async function openSystem(): Promise<void> {
    button('更多操作').click(); await tick();
    button('设置').click(); await tick();
    button('系统').click(); await tick();
    expect(findButton(/^更新/)).toBeDefined();
  }

  it('自动检测正式版，展示冲突路径并按需修复', async () => {
    desktopBoundary.enabled = true;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    const olderPath = 'C:\\Other\\taskrail-agent.exe';
    const status = {
      development: false, build, agentPath, agentBuild: build, serverBuild: build,
      installation: 'ok', pathStatus: 'conflict', resolvedPath: olderPath, repairable: true, restartRequired: false,
    };
    const repair = vi.fn()
      .mockRejectedValueOnce('正在使用命令行工具，请关闭后重试。')
      .mockResolvedValue({ ...status, pathStatus: 'ok', resolvedPath: agentPath, repairable: false, restartRequired: true });
    desktopBoundary.invoke.mockImplementation(async (command, args) => {
      if (command === 'cli_status') return status;
      if (command === 'cli_repair') return repair();
      return dispatchNativeInvoke(String(command), args as Record<string, unknown> | undefined);
    });
    const copy = vi.spyOn(clipboard, 'writeText').mockResolvedValue();
    const detail = () => document.querySelector('[aria-label="命令行工具"].tr-subpage');
    await start(['# 清单\n']);
    expect(desktopBoundary.invoke).not.toHaveBeenCalledWith('cli_status');
    await openSystem();
    const entry = await vi.waitFor(() => button(/命令行工具.*路径冲突/));
    entry.focus(); entry.click(); await tick();
    await vi.waitFor(() => expect(detail()?.textContent).toContain(olderPath));
    expect(desktopBoundary.invoke.mock.calls.filter(([command]) => command === 'cli_status')).toEqual([['cli_status'], ['cli_status']]);
    expect(detail()?.textContent).toContain(build);
    expect(detail()?.textContent).toContain(agentPath);
    button('复制绝对路径').click();
    await vi.waitFor(() => expect(copy).toHaveBeenCalledWith(agentPath));
    button('修复').click();
    await vi.waitFor(() => expect(detail()?.querySelector('[role="alert"]')?.textContent).toBe('正在使用命令行工具，请关闭后重试。'));
    button('修复').click();
    await vi.waitFor(() => expect(detail()?.textContent).toContain('请重启已打开的终端和 Agent 宿主'));
    expect(desktopBoundary.invoke).toHaveBeenCalledWith('cli_repair');
    expect(detail()?.textContent).not.toContain(olderPath);
    expect(findButton('修复', detail()!)).toBeUndefined();
    button('返回').click(); await tick();
    expect(detail()).toBeNull();
    await vi.waitFor(() => expect(document.activeElement === entry).toBe(true));
    expect(entry.textContent).toContain('需重启宿主');
  });

  it('从系统页安装多处 Skill 并确认覆盖本地修改', async () => {
    desktopBoundary.enabled = true;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Linux');
    const root = '/home/test/.agents/skills';
    const global = { global: true, root, path: root + '/taskrail', managed: false, status: 'absent', revision: null };
    const installed = { ...global, status: 'current', managed: true, revision: 'bundled' };
    const custom = { ...installed, root: '/project/skills', path: '/project/skills/taskrail', global: false };
    const skill = vi.fn()
      .mockResolvedValueOnce({ locations: [global] })
      .mockResolvedValueOnce({ locations: [installed], selected: root })
      .mockResolvedValueOnce({ locations: [{ ...installed, status: 'modified', revision: 'edited' }, custom], selected: custom.root })
      .mockResolvedValueOnce({ locations: [installed, custom] });
    desktopBoundary.invoke.mockImplementation(async (command, args) => {
      if (command === 'agent_skill') return skill(args);
      return dispatchNativeInvoke(String(command), args as Record<string, unknown> | undefined);
    });
    await start(['# 清单\n']);
    await openSystem();
    button('Agent Skill').click();
    await vi.waitFor(() => button('安装').click());
    await vi.waitFor(() => expect(document.querySelector('[data-root]')?.textContent).toContain('已是最新'));
    expect(skill).toHaveBeenCalledWith({ request: { action: 'install', root, revision: null } });
    button('选择其他安装位置').click();
    await vi.waitFor(() => expect(document.activeElement?.getAttribute('data-root')).toBe(custom.root));
    expect(skill).toHaveBeenCalledWith({ request: { action: 'browse', title: '选择 Skills 根目录' } });
    button('覆盖更新').click(); await tick();
    const dialog = document.querySelector('dialog[aria-label="覆盖更新"]');
    expect(dialog?.textContent).toContain(global.path);
    expect(skill).toHaveBeenCalledTimes(3);
    dialog?.querySelector<HTMLButtonElement>('.tr-collab-btn-danger')?.click();
    await vi.waitFor(() => expect(skill).toHaveBeenCalledWith({ request: { action: 'update', root, revision: 'edited' } }));
    expect(document.querySelectorAll('[data-root]')).toHaveLength(2);
  });

  it('开发版即使缺少二进制也只检测', async () => {
    desktopBoundary.enabled = true;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    const debugPath = 'C:\\Taskrail\\src-tauri\\target\\debug\\taskrail-agent.exe';
    desktopBoundary.invoke.mockImplementation(async (command, args) => {
      if (command === 'cli_status') return {
        development: true, build, agentPath: debugPath, agentBuild: null, serverBuild: build,
        installation: 'missing', pathStatus: 'development', resolvedPath: null, repairable: false, restartRequired: false,
      };
      return dispatchNativeInvoke(String(command), args as Record<string, unknown> | undefined);
    });
    await start(['# 清单\n']);
    await openSystem();
    button(/命令行工具/).click(); await tick();
    const detail = document.querySelector('[aria-label="命令行工具"].tr-subpage');
    await vi.waitFor(() => expect(detail?.textContent).toContain(debugPath));
    expect(detail?.textContent).toContain('开发版不修改用户 PATH');
    expect(findButton('修复', detail!)).toBeUndefined();
    expect(desktopBoundary.invoke).not.toHaveBeenCalledWith('cli_repair');
  });

  it.each([
    { platform: 'Windows 浏览器', native: false, userAgent: 'Windows NT 10.0' },
    { platform: 'Android 应用', native: true, userAgent: 'Android 15' },
  ])('$platform 隐藏入口且不检测', async ({ native, userAgent }) => {
    desktopBoundary.enabled = native;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue(userAgent);
    await start(['# 清单\n']);
    await openSystem();
    expect(findButton(/^命令行工具/)).toBeUndefined();
    expect(findButton(/^Agent Skill/)).toBeUndefined();
    expect(desktopBoundary.invoke).not.toHaveBeenCalledWith('cli_status');
  });
});

describe('应用更新', () => {
  it('Android 启动检查并自动下载，安装交接后恢复编辑且隐藏快捷键入口', async () => {
    desktopBoundary.enabled = true;
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Android 15');
    const candidate = {
      version: '0.8.0', currentVersion: '0.7.0', keepsAppRunning: true,
      download: desktopBoundary.updateDownload, install: desktopBoundary.updateInstall, close: desktopBoundary.updateClose,
    };
    desktopBoundary.updateCheck.mockResolvedValue(candidate);
    await start(['# 清单\n\n- [ ] 任务\n']);
    await vi.waitFor(() => expect(desktopBoundary.updateDownload).toHaveBeenCalledOnce());
    expect(desktopBoundary.close).toBeNull();
    button('更多操作').click(); await tick();
    expect([...document.querySelectorAll('[role="menuitem"]')].some(item => item.textContent === '快捷键')).toBe(false);
    button('检查更新').click(); await tick();
    button('安装更新').click();
    await vi.waitFor(() => expect(desktopBoundary.updateInstall).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(document.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false));
    expect(button('安装更新')).not.toBeNull();
    expect((await topicStore.read(firstTopic.id)).text).toBe('# 清单\n\n- [ ] 任务\n');
  });
  it('后台下载完成后保存最新正文再安装，保存失败可以重试', async () => {
    desktopBoundary.enabled = true;
    desktopBoundary.updateCheck.mockResolvedValue({
      version: '0.1.0-alpha.2', currentVersion: '0.1.0-alpha.1', body: '修复与改进',
      download: desktopBoundary.updateDownload, install: desktopBoundary.updateInstall, close: desktopBoundary.updateClose,
    });
    await start(['- [ ] 初始任务\n']);
    await vi.waitFor(() => expect(desktopBoundary.updateDownload).toHaveBeenCalledTimes(1));
    await insertTask(); await paste('安装前必须保存的正文');
    desktopBoundary.updateInstall.mockImplementation(async () => {
      expect((await topicStore.read(firstTopic.id)).text).toContain('安装前必须保存的正文');
    });
    button('更多操作').click(); await tick(); button('检查更新').click(); await tick();
    await vi.waitFor(() => expect(button('安装并重启')).toBeDefined());
    const saveConfig = vi.spyOn(BrowserFilePort.prototype, 'saveConfig').mockRejectedValue(new Error('配置只读'));
    button('安装并重启').click();
    await vi.waitFor(() => expect(button('重试')).toBeDefined());
    await vi.waitFor(() => expect(document.querySelector('.app-shell')?.hasAttribute('inert')).toBe(false));
    expect(desktopBoundary.updateInstall).not.toHaveBeenCalled();
    saveConfig.mockRestore();
    button('重试').click();
    await vi.waitFor(() => expect(desktopBoundary.updateInstall).toHaveBeenCalledTimes(1));
    expect(await files.loadConfig()).not.toBeNull();
    expect(desktopBoundary.updateDownload).toHaveBeenCalledTimes(1);
  });
  it('安装等待配置保存时，完成任务的撤销提示不能再修改正文', async () => {
    desktopBoundary.enabled = true;
    desktopBoundary.updateCheck.mockResolvedValue({
      version: '0.1.0-alpha.2', currentVersion: '0.1.0-alpha.1',
      download: desktopBoundary.updateDownload, install: desktopBoundary.updateInstall, close: desktopBoundary.updateClose,
    });
    await start(['# 安装保护\n\n- [ ] 安装前完成的任务\n']);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id]).toBeDefined());
    button('完成任务').click(); await tick();
    expect(button('撤销')).toBeDefined();
    button('更多操作').click(); await tick(); button('检查更新').click(); await tick();
    await vi.waitFor(() => expect(button('安装并重启')).toBeDefined());
    const visibleText = documentInput().textContent;
    let releaseConfig!: () => void;
    const configPending = new Promise<void>(resolve => { releaseConfig = resolve; });
    const writeConfig = BrowserFilePort.prototype.saveConfig;
    const saveConfig = vi.spyOn(BrowserFilePort.prototype, 'saveConfig').mockImplementation(async config => {
      await configPending; await writeConfig.call(files, config);
    });
    try {
      button('安装并重启').click();
      await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledOnce());
      const completedText = (await topicStore.read(firstTopic.id)).text;
      expect(completedText).toContain('- [x] 安装前完成的任务');
      expect(desktopBoundary.updateInstall).not.toHaveBeenCalled();
      const undo = [...document.querySelectorAll<HTMLButtonElement>('.toast button')].find(candidate => candidate.textContent?.trim() === '撤销');
      undo?.click(); await tick();
      expect(documentInput().textContent).toBe(visibleText);
      expect((await topicStore.read(firstTopic.id)).text).toBe(completedText);
    } finally { releaseConfig(); }
    await vi.waitFor(() => expect(desktopBoundary.updateInstall).toHaveBeenCalledOnce());
  });
  it('普通关闭已在等待保存时启动安装，关闭请求不能提前销毁窗口', async () => {
    desktopBoundary.enabled = true;
    desktopBoundary.updateCheck.mockResolvedValue({
      version: '0.1.0-alpha.2', currentVersion: '0.1.0-alpha.1',
      download: desktopBoundary.updateDownload, install: desktopBoundary.updateInstall, close: desktopBoundary.updateClose,
    });
    await start(['- [ ] 等待安全安装\n']);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id]).toBeDefined());
    button('更多操作').click(); await tick(); button('检查更新').click(); await tick();
    await vi.waitFor(() => expect(button('安装并重启')).toBeDefined());
    let releaseCloseConfig!: () => void;
    let releaseInstallConfig!: () => void;
    const closeConfigPending = new Promise<void>(resolve => { releaseCloseConfig = resolve; });
    const installConfigPending = new Promise<void>(resolve => { releaseInstallConfig = resolve; });
    const writeConfig = BrowserFilePort.prototype.saveConfig;
    const saveConfig = vi.spyOn(BrowserFilePort.prototype, 'saveConfig')
      .mockImplementationOnce(async config => { await closeConfigPending; await writeConfig.call(files, config); })
      .mockImplementationOnce(async config => { await installConfigPending; await writeConfig.call(files, config); });
    const close = desktopBoundary.close!({ preventDefault: vi.fn() });
    try {
      await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledOnce());
      button('安装并重启').click(); await tick();
      await vi.waitFor(() => expect(button('关闭对话框').disabled).toBe(true));
      pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!); await tick();
      expect(document.querySelector('[role="dialog"]')).not.toBeNull();
      releaseCloseConfig(); await close;
      await vi.waitFor(() => expect(saveConfig).toHaveBeenCalledTimes(2));
      expect(desktopBoundary.destroy).not.toHaveBeenCalled();
      expect(desktopBoundary.updateInstall).not.toHaveBeenCalled();
    } finally { releaseCloseConfig(); releaseInstallConfig(); await close; }
    await vi.waitFor(() => expect(desktopBoundary.updateInstall).toHaveBeenCalledOnce());
    expect(desktopBoundary.destroy).not.toHaveBeenCalled();
  });
  it('更新偏好可以持久化，关闭启动检查后重启不会请求更新', async () => {
    desktopBoundary.enabled = true;
    await start(['- [ ] 任务\n']);
    await vi.waitFor(() => expect(desktopBoundary.updateCheck).toHaveBeenCalledTimes(1));
    button('更多操作').click(); await tick(); button('检查更新').click(); await tick();
    expect(findButton('检查更新')).toBeDefined();
    button('返回').click(); await tick();
    expect(findButton('检查更新')).toBeUndefined();
    button(/^更新/).click(); await tick();
    expect(findButton('检查更新')).toBeDefined();
    const check = document.querySelector<HTMLInputElement>('[aria-label="启动时检查更新"]')!;
    expect(check.checked).toBe(true);
    check.click(); await tick();
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.autoCheckUpdates).toBe(false));
    await remount();
    await new Promise(resolve => setTimeout(resolve, 100));
    expect(desktopBoundary.updateCheck).toHaveBeenCalledTimes(1);
  });
});
interface TopicFixture { id: string; name: string }
const firstTopic: TopicFixture = { id: '10000000-0000-4000-8000-000000000001', name: '甲主题' };
const secondTopic: TopicFixture = { id: '10000000-0000-4000-8000-000000000002', name: '乙主题' };
let mounted: ReturnType<typeof mount> | undefined;
let container: HTMLDivElement;

async function clearTopicsDatabase(): Promise<void> {
  await topicStore.close();
  await new Promise<void>(resolve => {
    const request = indexedDB.deleteDatabase('taskrail-topics');
    request.onsuccess = () => resolve();
    request.onerror = () => resolve();
    request.onblocked = () => resolve();
  });
  topicStore = new BrowserTopicPort();
}

/** jsdom 没有排版引擎；只补充几何 API，不替换真实编辑器、保存器或 App 行为。 */
beforeEach(async () => {
  await clearTopicsDatabase();
  setLocalePreference('zh-CN');
  Object.defineProperty(window.navigator, 'languages', { configurable: true, value: ['zh-CN'] });
  desktopBoundary.enabled = false; desktopBoundary.close = null; desktopBoundary.destroy.mockClear();
  desktopBoundary.resized = null; desktopBoundary.focused = null; desktopBoundary.restored = null; desktopBoundary.maximized = false;
  delete document.documentElement.dataset.backdropVeil;
  desktopBoundary.invoke.mockReset().mockImplementation((...args: unknown[]) => dispatchNativeInvoke(String(args[0]), args[1] as Record<string, unknown> | undefined));
  desktopBoundary.minimize.mockClear();
  desktopBoundary.toggleMaximize.mockReset().mockImplementation(async () => {
    desktopBoundary.maximized = !desktopBoundary.maximized;
    desktopBoundary.resized?.();
  });
  desktopBoundary.requestClose.mockReset().mockImplementation(async () => {
    if (!desktopBoundary.close) throw new Error('窗口关闭监听尚未注册');
    await desktopBoundary.close({ preventDefault: vi.fn() });
  });
  desktopBoundary.save.mockReset().mockResolvedValue(null);
  desktopBoundary.openDialog.mockReset().mockResolvedValue(null);
  desktopBoundary.updateCheck.mockReset().mockResolvedValue(null);
  desktopBoundary.updateInstall.mockReset().mockResolvedValue(undefined);
  desktopBoundary.updateDownload.mockReset().mockResolvedValue(undefined);
  desktopBoundary.updateClose.mockReset().mockResolvedValue(undefined);
  desktopBoundary.enterCard.mockReset().mockResolvedValue(undefined);
  desktopBoundary.exitCard.mockReset().mockResolvedValue(undefined);
  const browserStorage = (globalThis as unknown as { jsdom: { window: { localStorage: Storage } } }).jsdom.window.localStorage;
  vi.stubGlobal('localStorage', browserStorage);
  localStorage.clear(); document.body.replaceChildren();
  vi.spyOn(HTMLCanvasElement.prototype, 'getContext').mockReturnValue(null);
  Range.prototype.getClientRects = () => [] as unknown as DOMRectList;
  Range.prototype.getBoundingClientRect = () => new DOMRect();
  if (!Element.prototype.scrollIntoView) Element.prototype.scrollIntoView = () => {};
  if (!Element.prototype.getAnimations) Element.prototype.getAnimations = () => [];
  if (!Element.prototype.animate) Element.prototype.animate = function () {
    const animation = { finished: Promise.resolve(), effect: null, playState: 'finished', cancel() {}, onfinish: null as null | (() => void), oncancel: null as null | (() => void) };
    queueMicrotask(() => animation.onfinish?.());
    return animation;
  } as unknown as typeof Element.prototype.animate;
  if (!window.matchMedia) window.matchMedia = (query: string) => ({ matches: false, media: query, onchange: null, addListener() {}, removeListener() {}, addEventListener() {}, removeEventListener() {}, dispatchEvent: () => false });
  container = document.createElement('div'); document.body.append(container);
});

afterEach(async () => {
  if (mounted) { await unmount(mounted); mounted = undefined; }
  await clearTopicsDatabase();
  setLocalePreference('zh-CN');
  document.body.replaceChildren(); localStorage.clear(); vi.restoreAllMocks(); vi.unstubAllGlobals();
});

async function start(texts: string[], views: Record<string, ProjectView> = {}): Promise<void> {
  const fixtures = [firstTopic, secondTopic].slice(0, texts.length);
  for (let index = 0; index < texts.length; index++) {
    await topicStore.create({
      id: fixtures[index].id,
      name: fixtures[index].name,
      text: texts[index],
      anchors: createTaskAnchors(parseDocument(texts[index])),
    });
  }
  const config: AppConfig = { projects: [], activeProjectId: null, activeTopicId: firstTopic.id, preferences: { ...defaultPreferences }, projectViews: views };
  await files.saveConfig(config);
  await remount();
}

async function remount(): Promise<void> {
  if (mounted) await unmount(mounted);
  mounted = mount(App, { target: container });
  await tick();
  await vi.waitFor(() => expect(document.querySelector('[aria-label="Markdown 任务文档"]')).not.toBeNull());
}

function findButton(name: string | RegExp, root: ParentNode = document): HTMLButtonElement | undefined {
  return [...root.querySelectorAll('button')].find(candidate => {
    const label = (candidate.getAttribute('aria-label') ?? candidate.textContent ?? '').replace(/\s+/g, ' ').trim();
    return typeof name === 'string' ? label === name : name.test(label);
  });
}

function button(name: string | RegExp): HTMLButtonElement {
  const result = findButton(name);
  if (!result) throw new Error(`找不到按钮：${String(name)}`);
  return result;
}

/** 弹窗由 window 捕获阶段的 pointerdown 关闭；element.click() 不派发 pointerdown，关闭交互需手动构造按下。 */
function pointerDown(target: Element): void {
  target.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 0 }));
}

function crumbName(): string | undefined {
  return document.querySelector('.breadcrumb .crumb-project, .breadcrumb strong')?.textContent;
}

async function switchTopic(topic: TopicFixture): Promise<void> {
  const control = document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${topic.id}"]`);
  if (!control) throw new Error(`找不到主题：${topic.name}`);
  control.click(); await tick();
  await vi.waitFor(() => expect(crumbName()).toBe(topic.name));
}

/** 返回具有公开无障碍名称的真实 CodeMirror 内容区域。 */
function documentInput(): HTMLElement {
  const element = document.querySelector<HTMLElement>('[aria-label="Markdown 任务文档"]');
  if (!element) throw new Error('编辑文档尚未挂载'); return element;
}

async function paste(text: string): Promise<void> {
  const event = new Event('paste', { bubbles: true, cancelable: true });
  Object.defineProperty(event, 'clipboardData', { value: { getData: (format: string) => format === 'text/plain' ? text : '', files: [], types: ['text/plain'] } });
  documentInput().dispatchEvent(event); await tick();
}

async function shortcut(key: string): Promise<void> {
  documentInput().dispatchEvent(new KeyboardEvent('keydown', { key, code: `Key${key.toUpperCase()}`, ctrlKey: true, bubbles: true, cancelable: true }));
  await tick();
}

async function insertTask(): Promise<void> {
  button('更多操作').click(); await tick();
  button(/^新增任务/).click(); await tick();
}

async function savedText(topic: TopicFixture, expected: string): Promise<void> {
  await vi.waitFor(async () => expect((await topicStore.read(topic.id)).text).toBe(expected), { timeout: 5000 });
}

describe('弹窗外部关闭', () => {
  it.each([
    ['更多操作', '[data-more-menu][role="menu"]'],
    ['搜索', '.search-panel'],
    ['切换主题', '.crumb-menu'],
  ])('%s 在正文阻止冒泡时仍关闭，内部按下保留', async (label, selector) => {
    await start(['# 清单\n\n- [ ] 任务\n']);
    (label === '搜索' ? document.querySelector<HTMLButtonElement>('.search-button')! : button(label)).click(); await tick();
    const popup = document.querySelector<HTMLElement>(selector)!;
    expect(popup).not.toBeNull();
    pointerDown(popup); await tick();
    expect(document.querySelector(selector)).toBe(popup);
    const content = documentInput();
    content.addEventListener('pointerdown', event => event.stopPropagation(), { once: true });
    pointerDown(content); await tick();
    expect(document.querySelector(selector)).toBeNull();
  });
  it('桌面标题栏未被遮罩覆盖的区域也能关闭弹窗并恢复焦点', async () => {
    desktopBoundary.enabled = true;
    await start(['# 清单\n']);
    const trigger = button('设置'); trigger.focus(); trigger.click(); await tick();
    pointerDown(document.querySelector<HTMLElement>('.crumb-label')!); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.activeElement).toBe(trigger);
  });
  it.each(['导入文档', '重命名主题', '删除主题', '查看归档主题', '设置', '检查更新', '快捷键'])('%s 内部按下保留，遮罩上按下关闭', async label => {
    await start(['# 清单\n']);
    if (label === '设置') {
      button('收起主题导航').click(); await tick();
    }
    button('更多操作').click(); await tick();
    const menuItems = document.querySelectorAll<HTMLButtonElement>('.dropdown [role="menuitem"]');
    [...menuItems].find(item => item.textContent?.trim() === label)!.click(); await tick();
    const modal = document.querySelector<HTMLElement>('[role="dialog"]')!;
    expect(modal).not.toBeNull();
    pointerDown(modal); await tick();
    pointerDown(modal.querySelector<HTMLElement>('h2')!); await tick();
    expect(document.querySelector('[role="dialog"]')).toBe(modal);
    pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect((await topicStore.read(firstTopic.id)).text).toBe('# 清单\n');
  });
  it('头像选择只在外部按下时取消并保留资料草稿', async () => {
    desktopBoundary.enabled = true;
    await start(['# 清单\n']);
    button('个人资料').click(); await tick();
    button(/ 更多操作$/).click(); await tick();
    button('编辑资料').click(); await tick();
    const name = document.querySelector<HTMLInputElement>('.tr-profile-form input[maxlength]')!;
    name.value = '未保存的姓名';
    name.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const trigger = button('更换头像');
    const original = trigger.textContent;
    trigger.focus(); trigger.click(); await tick();
    const picker = document.querySelector<HTMLDialogElement>('dialog[open]')!;
    vi.spyOn(picker, 'getBoundingClientRect').mockReturnValue(new DOMRect(100, 100, 400, 300));
    const glyph = picker.querySelector<HTMLInputElement>('input')!;
    glyph.value = '茶';
    glyph.dispatchEvent(new Event('input', { bubbles: true }));
    pointerDown(glyph);
    picker.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, clientX: 105, clientY: 105 }));
    picker.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true, button: 2 }));
    await tick();
    expect(picker.isConnected).toBe(true);
    pointerDown(picker); await tick();
    expect(picker.isConnected).toBe(false);
    expect(document.activeElement).toBe(trigger);
    expect(trigger.textContent).toBe(original);
    expect(name.value).toBe('未保存的姓名');
    pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!); await tick();
    expect(document.querySelector('.modal')).toBeNull();
  });
  it('弹窗内按下拖动选择、移出窗口松开时，弹窗外合成的 click 不关闭弹窗', async () => {
    await start(['# 清单\n']);
    button('更多操作').click(); await tick();
    button('设置').click(); await tick();
    const modal = document.querySelector<HTMLElement>('[role="dialog"]')!;
    pointerDown(modal); await tick();
    // 鼠标移出窗口松开后，浏览器会把 click 的落点合成到弹窗外（此处以遮罩为代表）。
    document.querySelector<HTMLElement>('.modal-backdrop')!.dispatchEvent(new MouseEvent('click', { bubbles: true }));
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBe(modal);
  });
});

describe('主题归档与删除', () => {
  function topicButton(topic: TopicFixture): HTMLButtonElement | undefined {
    return document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${topic.id}"]`) ?? undefined;
  }

  async function openTopicMenu(topic: TopicFixture): Promise<void> {
    const control = topicButton(topic);
    expect(control).toBeDefined();
    control!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 80, clientY: 140 }));
    await tick();
  }

  async function openArchivedTopics(): Promise<void> {
    button('更多操作').click(); await tick();
    button('查看归档主题').click(); await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('归档主题列表');
  }

  it('归档非当前主题保留当前编辑，重启隐藏并可恢复且排除全部待办', async () => {
    const secondText = '- [ ] 乙主题独有任务\n';
    await start(['- [ ] 甲主题任务\n', secondText]);
    await insertTask(); await paste('甲主题持续编辑');
    await openTopicMenu(secondTopic);
    expect(button('删除主题')).toBeDefined();
    button('归档主题').click(); await tick();
    await vi.waitFor(() => expect(topicButton(secondTopic)).toBeUndefined());
    expect(crumbName()).toBe(firstTopic.name);
    expect(documentInput().textContent).toContain('甲主题持续编辑');
    await vi.waitFor(async () => expect((await topicStore.read(secondTopic.id)).archived).toBe(true));
    expect((await topicStore.read(secondTopic.id)).text).toBe(secondText);
    await remount();
    expect(topicButton(secondTopic)).toBeUndefined();
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate')?.textContent).toContain('甲主题任务'));
    expect(document.querySelector('.aggregate')?.textContent).not.toContain('乙主题独有任务');
    await openArchivedTopics();
    button(/^恢复主题/).click(); await tick();
    await vi.waitFor(() => expect(topicButton(secondTopic)).toBeDefined());
    await vi.waitFor(async () => expect((await topicStore.read(secondTopic.id)).archived).toBe(false));
    if (document.querySelector('[role="dialog"]')) { button('关闭对话框').click(); await tick(); }
    await switchTopic(secondTopic);
    expect(documentInput().textContent).toContain('乙主题独有任务');
    await remount();
    expect(topicButton(secondTopic)).toBeDefined();
  });

  it('归档当前主题保存编辑并切换到可用主题', async () => {
    await start(['- [ ] 甲主题任务\n', '- [ ] 乙主题任务\n']);
    await insertTask(); await paste('归档前的新正文');
    await openTopicMenu(firstTopic); button('归档主题').click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    expect((await topicStore.read(firstTopic.id)).text).toContain('归档前的新正文');
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).archived).toBe(true));
    await remount();
    expect(crumbName()).toBe(secondTopic.name);
    expect(topicButton(firstTopic)).toBeUndefined();
  });

  it.each(['归档主题', '删除主题'])('%s当前主题后可恢复已缓存主题并继续编辑', async operation => {
    await start(['- [ ] 甲主题缓存任务\n', '- [ ] 乙主题任务\n']);
    await switchTopic(secondTopic);
    await openTopicMenu(secondTopic); button(operation).click(); await tick();
    if (operation === '删除主题') { button('删除主题').click(); await tick(); }
    await vi.waitFor(() => expect(crumbName()).toBe(firstTopic.name));
    expect(documentInput().textContent).toContain('甲主题缓存任务');
    await insertTask(); await paste('返回缓存主题后继续编辑');
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).text).toContain('返回缓存主题后继续编辑'));
  });

  it('归档最后主题后进入空白可写草稿，重启仍可通过更多操作恢复', async () => {
    await start(['- [ ] 归档后可找回\n']);
    await openTopicMenu(firstTopic); button('归档主题').click(); await tick();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).archived).toBe(true));
    expect(crumbName()).toBe('未命名主题');
    await remount();
    expect(topicButton(firstTopic)).toBeUndefined();
    await openArchivedTopics();
    await vi.waitFor(() => expect(button(/^恢复主题/)).toBeDefined());
    button(/^恢复主题/).click(); await tick();
    await vi.waitFor(() => expect(topicButton(firstTopic)).toBeDefined());
    await vi.waitFor(() => expect(documentInput().textContent).toContain('归档后可找回'));
  });

  it('正文与恢复数据保存失败时归档保留主题及唯一内存草稿', async () => {
    const original = '- [ ] 磁盘原文\n';
    await start([original]);
    vi.spyOn(BrowserFilePort.prototype, 'saveRecovery').mockRejectedValue(new Error('FILE_PERMISSION: 恢复目录不可写'));
    await insertTask(); await paste('归档不能丢失的草稿');
    await openTopicMenu(firstTopic); button('归档主题').click(); await tick();
    await new Promise(resolve => setTimeout(resolve, 0)); await tick();
    expect(topicButton(firstTopic)).toBeDefined();
    expect(documentInput().textContent).toContain('归档不能丢失的草稿');
    expect((await topicStore.read(firstTopic.id)).archived).toBe(false);
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
  });

  it('删除非当前主题只移除选中主题，删除最后主题进入空白可写草稿并从主题库移除', async () => {
    const firstText = '- [ ] 甲主题任务\n';
    const secondText = '- [ ] 乙主题任务\n';
    await start([firstText, secondText]);
    await openTopicMenu(secondTopic); button('删除主题').click(); await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('删除「乙主题」主题？');
    button('删除主题').click(); await tick();
    await vi.waitFor(() => expect(topicButton(secondTopic)).toBeUndefined());
    expect(crumbName()).toBe(firstTopic.name);
    expect(documentInput().textContent).toContain('甲主题任务');
    await expect(topicStore.read(secondTopic.id)).rejects.toMatchObject({ code: 'TOPIC_NOT_FOUND' });
    await openTopicMenu(firstTopic); button('删除主题').click(); await tick();
    button('删除主题').click(); await tick();
    await vi.waitFor(async () => expect(await topicStore.list()).toEqual([]));
    expect(crumbName()).toBe('未命名主题');
  });
});

describe('左栏主题拖动排序', () => {
  function topicButton(topic: TopicFixture): HTMLButtonElement {
    return document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${topic.id}"]`)!;
  }

  function topicOrder(): string[] {
    return [...document.querySelectorAll<HTMLButtonElement>('.project-list button')]
      .map(candidate => candidate.dataset.topicId ?? '');
  }

  /** jsdom 不提供 DragEvent；保留浏览器事件入口及坐标、传输数据契约。 */
  function dragEvent(type: string, clientY = 0): Event {
    const event = new Event(type, { bubbles: true, cancelable: true });
    Object.defineProperties(event, {
      clientY: { value: clientY },
      dataTransfer: { value: { effectAllowed: 'all', dropEffect: 'none', setData: vi.fn(), getData: () => '', types: [] } },
    });
    return event;
  }

  it.each([
    { name: '拖到主题下半部插入其后', source: firstTopic, target: secondTopic, clientY: 130 },
    { name: '拖到主题上半部插入其前', source: secondTopic, target: firstTopic, clientY: 110 },
  ])('$name，并保留活动主题及重启后的顺序', async ({ source, target, clientY }) => {
    await start(['- [ ] 甲任务\n', '- [ ] 乙任务\n']);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id]).toBeDefined());
    const sourceControl = topicButton(source);
    const targetControl = topicButton(target);
    expect(sourceControl.draggable).toBe(true);
    vi.spyOn(targetControl, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 140, height: 40 } as DOMRect);
    sourceControl.dispatchEvent(dragEvent('dragstart')); await tick();
    targetControl.dispatchEvent(dragEvent('dragover', clientY)); await tick();
    expect(topicOrder()).toEqual([firstTopic.id, secondTopic.id]);
    targetControl.dispatchEvent(dragEvent('drop', clientY)); await tick();
    sourceControl.dispatchEvent(dragEvent('dragend')); await tick();
    await vi.waitFor(async () => expect((await files.loadConfig())?.topicOrder).toEqual([secondTopic.id, firstTopic.id]));
    expect(topicOrder()).toEqual([secondTopic.id, firstTopic.id]);
    expect((await files.loadConfig())?.activeTopicId).toBe(firstTopic.id);
    expect(crumbName()).toBe(firstTopic.name);
    await remount();
    expect(topicOrder()).toEqual([secondTopic.id, firstTopic.id]);
    expect(crumbName()).toBe(firstTopic.name);
  });

  it('最近更新排序禁用拖动，重启保留设置，关闭后恢复手动顺序', async () => {
    await start(['甲', '乙']);
    const toggleSort = async () => {
      button('设置').click(); await tick();
      document.querySelector<HTMLInputElement>('#settings-topic-sort')!.click();
      await tick();
    };
    await toggleSort();
    expect(topicOrder()).toEqual([secondTopic.id, firstTopic.id]);
    expect(topicButton(firstTopic).draggable).toBe(false);
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.sortTopicsByUpdate).toBe(true));
    await remount();
    expect(topicOrder()).toEqual([secondTopic.id, firstTopic.id]);
    const view = EditorView.findFromDOM(documentInput())!;
    view.dispatch({ changes: { from: 0, insert: '更新' } });
    await tick();
    expect(topicOrder()).toEqual([firstTopic.id, secondTopic.id]);
    expect((await topicStore.read(firstTopic.id)).text).toBe('甲');
    await shortcut('s');
    await vi.waitFor(() => expect(topicOrder()).toEqual([firstTopic.id, secondTopic.id]));
    topicButton(secondTopic).click();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    EditorView.findFromDOM(documentInput())!.dispatch({ changes: { from: 0, insert: '再更新' } });
    await shortcut('s');
    await vi.waitFor(() => expect(topicOrder()).toEqual([secondTopic.id, firstTopic.id]));
    await toggleSort();
    expect(topicOrder()).toEqual([firstTopic.id, secondTopic.id]);
    expect(topicButton(firstTopic).draggable).toBe(true);
  });

  it('取消拖动及外部拖放不保存主题顺序', async () => {
    await start(['- [ ] 甲任务\n', '- [ ] 乙任务\n']);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id]).toBeDefined());
    const save = vi.spyOn(BrowserFilePort.prototype, 'saveConfig');
    const source = topicButton(firstTopic);
    const target = topicButton(secondTopic);
    vi.spyOn(target, 'getBoundingClientRect').mockReturnValue({ top: 100, bottom: 140, height: 40 } as DOMRect);
    source.dispatchEvent(dragEvent('dragstart')); await tick();
    target.dispatchEvent(dragEvent('dragover', 130)); await tick();
    source.dispatchEvent(dragEvent('dragend')); await tick();
    target.dispatchEvent(dragEvent('dragover', 130));
    target.dispatchEvent(dragEvent('drop', 130)); await tick();
    expect(save).not.toHaveBeenCalled();
    expect(topicOrder()).toEqual([firstTopic.id, secondTopic.id]);
    expect((await files.loadConfig())?.topicOrder).toBeUndefined();
  });
});

function themeControl(name: string): HTMLButtonElement {
  const label = [...document.querySelectorAll('label')].find(candidate => candidate.textContent?.trim() === name);
  const select = label ? document.getElementById(label.htmlFor) as HTMLButtonElement : null;
  if (!select) throw new Error(`找不到设置：${name}`);
  return select;
}

async function chooseMode(value: string): Promise<void> {
  document.querySelector<HTMLInputElement>(`#settings-mode input[value="${value}"]`)!.click();
  await tick();
  expect(document.querySelector<HTMLInputElement>('#settings-mode input:checked')?.value).toBe(value);
}

async function chooseThemeSetting(name: string, value: string): Promise<void> {
  const select = themeControl(name); select.click(); await tick();
  const popup = document.getElementById(select.getAttribute('aria-controls')!)!;
  const option = [...popup.querySelectorAll<HTMLButtonElement>('[role="option"]')].find(item => item.dataset.value === value);
  if (!option) throw new Error(`找不到选项：${name} / ${value}`);
  option.click(); await tick();
}

describe('主题图标', () => {
  it('默认显示通用标识，右键其他主题可选择图标且不切换当前主题', async () => {
    await start(['# 甲清单\n', '# 乙清单\n']);
    const row = (id: string) => document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${id}"]`)!;
    const firstRow = row(firstTopic.id);
    const secondRow = row(secondTopic.id);
    expect(firstRow.querySelector('.project-icon svg')).not.toBeNull();
    expect(secondRow.querySelector('.project-icon svg')).not.toBeNull();
    secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 100, clientY: 100 }));
    await tick();
    button('设置主题图标').click(); await tick();
    const dialog = document.querySelector('[role="dialog"]')!;
    expect(dialog.textContent).toContain(secondTopic.name);
    await vi.waitFor(() => expect(document.querySelector('.icon-choice[title="公文包"]')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('.icon-choice[title="公文包"]')!.click(); await tick();
    await vi.waitFor(async () => expect((await topicStore.read(secondTopic.id)).icon).toBe('emoji:💼'));
    expect(crumbName()).toBe(firstTopic.name);
    expect(row(secondTopic.id).querySelector('.project-icon-glyph')?.textContent).toBe('💼');
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await remount();
    expect(row(secondTopic.id).querySelector('.project-icon-glyph')?.textContent).toBe('💼');
  });

  it('可切换到 Lucide 图标、搜索并持久化，重启后恢复同一图标', async () => {
    await start(['# 甲清单\n']);
    button('更多操作').click(); await tick();
    button('设置主题图标').click(); await tick();
    button('图标').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.icon-choice[title="briefcase"]')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('.icon-choice[title="briefcase"]')!.click();
    await tick();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).icon).toBe('lucide:briefcase'));
    const row = () => document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${firstTopic.id}"]`)!;
    await vi.waitFor(() => expect(row().querySelector('.project-icon-lucide svg')).not.toBeNull());
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await remount();
    await vi.waitFor(() => expect(row().querySelector('.project-icon-lucide svg')).not.toBeNull());
    button('更多操作').click(); await tick();
    button('设置主题图标').click(); await tick();
    const iconTab = [...document.querySelectorAll<HTMLButtonElement>('.icon-picker-tab')].find(item => item.textContent?.trim() === '图标')!;
    expect(iconTab.getAttribute('aria-pressed')).toBe('true');
    await vi.waitFor(() => expect(document.querySelector('.icon-choice[title="briefcase"]')?.getAttribute('aria-pressed')).toBe('true'));
  });

  it('搜索可找到推荐之外的表情并写回主题库', async () => {
    await start(['# 甲清单\n']);
    button('更多操作').click(); await tick();
    button('设置主题图标').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.icon-picker-search')).not.toBeNull());
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索表情"]')!;
    search.value = '披萨'; search.dispatchEvent(new Event('input', { bubbles: true }));
    const pizza = () => [...document.querySelectorAll<HTMLButtonElement>('.icon-choice')].find(item => item.textContent?.trim() === '🍕');
    await vi.waitFor(() => expect(pizza()).toBeTruthy());
    expect(document.querySelector('.icon-picker-categories')).toBeNull();
    pizza()!.click();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).icon).toBe('emoji:🍕'));
  });

  it('可从更多菜单自定义图标、拒绝多字素输入并恢复默认', async () => {
    await start(['# 甲清单\n']);
    button('更多操作').click(); await tick();
    button('设置主题图标').click(); await tick();
    const input = document.querySelector<HTMLInputElement>('[aria-label="自定义图标"]')!;
    input.value = 'ab'; input.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    button('使用此图标').click(); await tick();
    expect(document.querySelector('.toast')?.textContent).toContain('请输入一个字符或表情');
    expect((await topicStore.read(firstTopic.id)).icon).toBeUndefined();
    input.value = '🦄'; input.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    button('使用此图标').click(); await tick();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).icon).toBe('emoji:🦄'));
    const row = () => document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${firstTopic.id}"]`)!;
    expect(row().querySelector('.project-icon-glyph')?.textContent).toBe('🦄');
    button('更多操作').click(); await tick();
    button('设置主题图标').click(); await tick();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('🦄');
    button('恢复默认图标').click(); await tick();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).icon).toBeUndefined());
    expect(row().querySelector('.project-icon svg')).not.toBeNull();
  });
});

describe('主题下拉菜单', () => {
  it('设置说明按需显示，Escape 先关闭帮助，主题管理收起时 Tab 不进入隐藏操作', async () => {
    await start(['# 设置交互\n']); button('设置').click(); await tick();
    const help = document.querySelector<HTMLDetailsElement>('.settings-help');
    const manager = document.querySelector<HTMLDetailsElement>('.settings-theme-manager');
    expect(help).not.toBeNull(); expect(manager).not.toBeNull();
    expect(help!.open).toBe(false); expect(manager!.open).toBe(false);
    expect(document.querySelector('#settings-keep-transparent-on-blur')?.getAttribute('role')).toBe('switch');
    const summary = help!.querySelector<HTMLElement>('summary')!;
    summary.click(); await tick(); expect(help!.open).toBe(true);
    summary.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true })); await tick();
    expect(help!.open).toBe(false); expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(summary);
    summary.click(); await tick();
    document.querySelector('#settings-theme')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); await tick();
    expect(help!.open).toBe(false);

    const managerSummary = manager!.querySelector<HTMLElement>('summary')!;
    managerSummary.focus();
    const tab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    managerSummary.dispatchEvent(tab); await tick();
    expect(tab.defaultPrevented).toBe(true); expect(document.activeElement).toBe(button('关闭对话框'));
    managerSummary.click(); await tick(); expect(manager!.open).toBe(true);
    const last = button('下载主题模板'); last.focus();
    const expandedTab = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    last.dispatchEvent(expandedTab); await tick();
    expect(expandedTab.defaultPrevented).toBe(true); expect(document.activeElement).toBe(button('关闭对话框'));
  });
  it('方向键只浏览，Escape 取消并保留设置弹窗，Enter 确认', async () => {
    await start(['- [ ] 原始任务\n']);
    button('设置').click(); await tick();
    expect(document.activeElement).toBe(themeControl('语言'));
    const control = themeControl('主题');
    const original = control.value;
    control.focus();
    const press = async (key: string) => {
      control.dispatchEvent(new KeyboardEvent('keydown', { key, bubbles: true, cancelable: true }));
      await tick();
    };
    await press('ArrowDown'); await press('End');
    expect(control.value).toBe(original);
    expect(document.getElementById(control.getAttribute('aria-activedescendant')!)?.textContent).toContain(builtInThemes.at(-1)!.name);
    await press('Escape');
    expect(control.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.activeElement).toBe(control);
    await press('End'); await press('Enter');
    expect(control.value).toBe(builtInThemes.at(-1)!.id);
    await chooseMode('dark');
    expect(document.documentElement.dataset.theme).toBe('dark');
    expect(control.getAttribute('aria-expanded')).toBe('false');
  });

  it('文字检索、Tab 和外点不会提前修改值，鼠标确认后恢复焦点', async () => {
    await start(['- [ ] 原始任务\n']);
    button('设置').click(); await tick();
    const control = themeControl('语言'); control.focus();
    control.dispatchEvent(new KeyboardEvent('keydown', { key: 'e', bubbles: true, cancelable: true })); await tick();
    expect(document.getElementById(control.getAttribute('aria-activedescendant')!)?.textContent).toContain('English');
    expect(control.value).toBe('zh-CN');
    const tabKey = new KeyboardEvent('keydown', { key: 'Tab', bubbles: true, cancelable: true });
    control.dispatchEvent(tabKey); await tick();
    expect(tabKey.defaultPrevented).toBe(false);
    expect(control.getAttribute('aria-expanded')).toBe('false');
    control.click(); await tick();
    document.querySelector('[role="dialog"]')!.dispatchEvent(new Event('pointerdown', { bubbles: true })); await tick();
    expect(control.getAttribute('aria-expanded')).toBe('false');
    await chooseThemeSetting('语言', 'en');
    expect(document.activeElement).toBe(control);
    expect(document.documentElement.lang).toBe('en');
  });
});

describe('界面语言设置', () => {
  it('切换英文即时更新界面和编辑器，重启恢复语言且正文不变', async () => {
    const original = '# 我的计划\n\n- [ ] 保留中文正文\n';
    await start([original]);
    button('设置').click(); await tick();
    await chooseThemeSetting('语言', 'en');
    expect(document.documentElement.lang).toBe('en');
    expect(button('Settings')).toBeDefined();
    expect(document.querySelector('[aria-label="Markdown task document"]')).not.toBeNull();
    expect(themeControl('Language').value).toBe('en');
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.locale).toBe('en'));
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
    await unmount(mounted!);
    mounted = mount(App, { target: container }); await tick();
    await vi.waitFor(() => expect(document.querySelector('[aria-label="Markdown task document"]')).not.toBeNull());
    expect(button('Settings')).toBeDefined();
    button('Settings').click(); await tick();
    expect(themeControl('Language').value).toBe('en');
    await chooseThemeSetting('Language', 'zh-CN');
    expect(button('设置')).toBeDefined();
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
  });
});

describe('正文段首缩进', () => {
  it('默认两字符，修改后立即写入阅读样式并持久化，重启恢复且不改写正文', async () => {
    const original = '# 阅读\n\n段落正文\n\n- [ ] 任务\n\n  任务正文\n';
    await start([original]);
    expect(document.documentElement.style.getPropertyValue('--paragraph-indent')).toBe('2em');
    expect([...document.querySelectorAll('.cm-line.fm-paragraph')].map(line => line.textContent)).toEqual(['段落正文']);
    button('设置').click(); await tick();
    const appearance = button('外观');
    appearance.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', bubbles: true }));
    await tick();
    expect(document.activeElement).toBe(button('编辑器'));
    expect(button('编辑器').getAttribute('aria-current')).toBe('page');
    const slider = document.querySelector<HTMLInputElement>('#settings-paragraph-indent')!;
    expect(slider.value).toBe('2');
    slider.value = '0'; slider.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    expect(document.documentElement.style.getPropertyValue('--paragraph-indent')).toBe('0em');
    expect(document.querySelector('#settings-paragraph-indent')!.nextElementSibling?.textContent).toBe('关闭');
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.paragraphIndent).toBe(0));
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
    await remount();
    expect(document.documentElement.style.getPropertyValue('--paragraph-indent')).toBe('0em');
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
  });
});

/** jsdom 的 File 缺少 text；只补文件读取边界，仍通过生产文件输入事件执行导入与校验。 */
async function importThemeFile(content: string): Promise<void> {
  await openThemeManager();
  const input = document.querySelector<HTMLInputElement>('[aria-label="导入主题文件"]')!;
  const file = new File([content], 'custom-theme.json', { type: 'application/json' });
  Object.defineProperty(file, 'text', { value: async () => content });
  Object.defineProperty(input, 'files', { configurable: true, value: [file] });
  input.dispatchEvent(new Event('change', { bubbles: true })); await tick();
  await vi.waitFor(() => expect(button('导入主题').disabled).toBe(false));
}

async function openThemeManager(): Promise<void> {
  const manager = document.querySelector<HTMLDetailsElement>('.settings-theme-manager')!;
  if (!manager.open) { manager.querySelector<HTMLElement>('summary')!.click(); await tick(); }
}

describe('App 更多操作菜单', () => {
  it('画布预览三档即时应用并持久化，重启与源码切换不修改正文', async () => {
    await start(['# 阅读\n\n- [ ] 保留正文\n']);
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.edit).not.toBeNull());
    button('收起画布').click(); await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    const original = (await topicStore.read(firstTopic.id)).text;
    button('设置').click(); await tick();
    button('编辑器').click(); await tick();
    expect(themeControl('画布预览').value).toBe('compact');
    for (const value of ['medium', 'spacious', 'compact', 'spacious']) {
      await chooseThemeSetting('画布预览', value);
      expect(document.documentElement.dataset.canvasPreview).toBe(value);
    }
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.canvasPreview).toBe('spacious'));
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
    await remount();
    expect(document.documentElement.dataset.canvasPreview).toBe('spacious');
    expect(document.querySelector('.fm-canvas-thumbnail')).not.toBeNull();
    button('查看源码').click(); await tick();
    expect(document.querySelector('.fm-canvas-card')).toBeNull();
    button('返回预览').click(); await tick();
    expect(document.querySelector('.fm-canvas-thumbnail')).not.toBeNull();
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
  });
  it('收起画布等待正文落盘时锁住引擎，保存失败恢复编辑且重试保留最新图形', async () => {
    await start(['# 画布退出\n\n- [ ] 任务\n']);
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.tryEdit).not.toBeNull());
    const first = { id: 'first-shape', type: 'rectangle', x: 0, y: 0, width: 80, height: 40 };
    const second = { id: 'second-shape', type: 'ellipse', x: 100, y: 0, width: 80, height: 40 };
    expect(canvasBoundary.tryEdit!([first])).toBe(true);
    const saveOriginal = BrowserTopicPort.prototype.save;
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    const saveSpy = vi.spyOn(BrowserTopicPort.prototype, 'save').mockImplementationOnce(async () => {
      await barrier; throw new Error('暂时无法写入');
    });
    try {
      button('收起画布').click();
      await vi.waitFor(() => expect(saveSpy).toHaveBeenCalledOnce());
      expect(document.querySelector<HTMLElement>('.canvas-page')?.inert).toBe(true);
      expect(canvasBoundary.tryEdit!([first, second])).toBe(false);
    } finally { release(); }
    await vi.waitFor(() => expect(button('收起画布').disabled).toBe(false));
    expect(document.querySelector('.canvas-page')).not.toBeNull();
    expect(document.querySelector<HTMLElement>('.canvas-page')?.inert).toBe(false);
    expect(canvasBoundary.tryEdit!([first, second])).toBe(true);
    saveSpy.mockImplementation(saveOriginal);
    button('收起画布').click();
    await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    expect(scanCanvasBlocks((await topicStore.read(firstTopic.id)).text)[0].document?.elements).toHaveLength(2);
  });

  it('桌面关闭等待画布正文落盘时锁住引擎，保存失败恢复编辑且成功后才销毁窗口', async () => {
    desktopBoundary.enabled = true;
    await start(['# 画布退出\n\n- [ ] 任务\n']);
    await vi.waitFor(() => expect(desktopBoundary.close).not.toBeNull());
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.tryEdit).not.toBeNull());
    const first = { id: 'window-first', type: 'rectangle', x: 0, y: 0, width: 80, height: 40 };
    const second = { id: 'window-second', type: 'ellipse', x: 100, y: 0, width: 80, height: 40 };
    expect(canvasBoundary.tryEdit!([first])).toBe(true);
    let release!: () => void;
    const barrier = new Promise<void>(resolve => { release = resolve; });
    let failOnce = true;
    const saveCalled = vi.fn();
    desktopBoundary.invoke.mockImplementation((...args: unknown[]) => {
      const cmd = String(args[0]);
      if (cmd === 'save_topic' && failOnce) {
        failOnce = false;
        saveCalled();
        return barrier.then(() => { throw { code: 'TOPIC_IO', message: '暂时无法写入' }; });
      }
      return dispatchNativeInvoke(cmd, args[1] as Record<string, unknown> | undefined);
    });
    const closing = desktopBoundary.close!({ preventDefault: vi.fn() });
    try {
      await vi.waitFor(() => expect(saveCalled).toHaveBeenCalledOnce());
      expect(document.querySelector<HTMLElement>('.canvas-page')?.inert).toBe(true);
      expect(canvasBoundary.tryEdit!([first, second])).toBe(false);
      expect(desktopBoundary.destroy).not.toHaveBeenCalled();
    } finally { release(); await closing; }
    expect(desktopBoundary.destroy).not.toHaveBeenCalled();
    expect(document.querySelector<HTMLElement>('.canvas-page')?.inert).toBe(false);
    expect(canvasBoundary.tryEdit!([first, second])).toBe(true);
    await desktopBoundary.close!({ preventDefault: vi.fn() });
    expect(desktopBoundary.destroy).toHaveBeenCalledOnce();
    expect(scanCanvasBlocks((await topicStore.read(firstTopic.id)).text)[0].document?.elements).toHaveLength(2);
  });

  it('正文 Ctrl+End 落到隐藏归档后插入画布，关闭和保存后卡片仍在正文可见区域', async () => {
    const source = '# 清单\n\n- [ ] 待办\n\n# 归档\n\n- [x] 旧任务\n';
    await start([source], { [firstTopic.id]: { mode: 'todo', cursor: source.length, scrollTop: 0, folded: [] } });
    documentInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'End', code: 'End', ctrlKey: true, bubbles: true, cancelable: true }));
    await tick();
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.edit).not.toBeNull());
    canvasBoundary.edit!([{ id: 'visible-shape', type: 'rectangle', x: 0, y: 0, width: 80, height: 40 }]);
    button('收起画布').click();
    await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    expect(document.querySelector('.fm-canvas-card')).not.toBeNull();
    const saved = (await topicStore.read(firstTopic.id)).text;
    expect(scanCanvasBlocks(saved)[0].to).toBeLessThan(saved.indexOf('# 归档'));
    expect(saved.slice(saved.indexOf('# 归档'))).toBe('# 归档\n\n- [x] 旧任务\n');
  });

  it('本机空白草稿首次插入画布图片时先建档，再按主题上传并保存引用', async () => {
    desktopBoundary.enabled = true;
    const uploads: string[] = [];
    desktopBoundary.invoke.mockImplementation(async (command, payload) => {
      const args = payload as Record<string, unknown>;
      if (command === 'topic_rpc') {
        const { action, params } = args.request as { action: string; params: { topic: string; id: string; base64: string } };
        if (action === 'put_topic_asset') {
          const doc = await topicStore.read(params.topic);
          expect(doc.text).not.toContain(params.id);
          expect(params.base64).toBe('/9j/AQ==');
          uploads.push(doc.id);
          return { nextOffset: 4, asset: { id: params.id, path: `.assets/${params.id}.jpg`, mimeType: 'image/jpeg', size: 4, created: 1 } };
        }
      }
      return dispatchNativeInvoke(String(command), args);
    });
    await remount();
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.addImage).not.toBeNull());
    canvasBoundary.addImage!();
    button('收起画布').click();
    await vi.waitFor(() => expect(uploads).toHaveLength(1));
    await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    const doc = await topicStore.read(uploads[0]);
    expect(scanCanvasBlocks(doc.text)[0].document?.files.image.mimeType).toBe('image/jpeg');
    expect(desktopBoundary.invoke.mock.calls.some(([cmd]) => cmd === 'put_canvas_asset')).toBe(false);
  });

  it('首次无配置空白草稿直接插入画布后自动建档并保存，关闭与重启保留图形', async () => {
    await remount();
    expect(await topicStore.list()).toEqual([]);
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.edit).not.toBeNull());
    expect(document.querySelector('.fm-canvas-card')).not.toBeNull();
    await vi.waitFor(async () => expect(await topicStore.list()).toHaveLength(1));
    const created = (await topicStore.list())[0];
    expect(scanCanvasBlocks((await topicStore.read(created.id)).text)).toHaveLength(1);
    canvasBoundary.edit!([{ id: 'welcome-shape', type: 'ellipse', x: 0, y: 0, width: 80, height: 40 }]);
    button('收起画布').click();
    await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    expect(document.querySelector('.fm-canvas-card')).not.toBeNull();
    expect(scanCanvasBlocks((await topicStore.read(created.id)).text)[0].document?.elements).toHaveLength(1);
  });

  it('插入画布后提交图形与标题，关闭、外部检查及重启都保留同一份正文', async () => {
    const source = '# 欢迎\n\n- [ ] 开始使用\n';
    await start([source]);
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.edit).not.toBeNull());
    expect(document.querySelector('.fm-canvas-card')).not.toBeNull();
    canvasBoundary.edit!([{ id: 'rectangle', type: 'rectangle', x: 0, y: 0, width: 80, height: 40 }]);
    const title = document.querySelector<HTMLInputElement>('[aria-label="画布标题"]')!;
    title.value = '保存的图'; title.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    button('收起画布').click();
    await vi.waitFor(() => expect(document.querySelector('.canvas-page')).toBeNull());
    await vi.waitFor(async () => {
      const blocks = scanCanvasBlocks((await topicStore.read(firstTopic.id)).text);
      expect(blocks).toHaveLength(1);
      expect(blocks[0].document?.title).toBe('保存的图');
      expect(blocks[0].document?.elements[0]).toMatchObject({ id: 'rectangle', width: 80 });
    });
    expect(document.querySelector('.fm-canvas-title')?.textContent).toBe('保存的图');
    const expected = (await topicStore.read(firstTopic.id)).text;
    await new Promise(resolve => setTimeout(resolve, 850));
    expect((await topicStore.read(firstTopic.id)).text).toBe(expected);
    await remount();
    expect(document.querySelector('.fm-canvas-title')?.textContent).toBe('保存的图');
    button('查看源码').click(); await tick();
    expect(documentInput().textContent).toContain('```canvas');
  });

  it('内部点击保留菜单，外部点击关闭，触发按钮仍能切换且菜单操作正常', async () => {
    await start(['# 菜单验收\n']);
    const trigger = button('更多操作');
    trigger.click(); await tick();
    const menu = document.querySelector<HTMLElement>('[role="menu"]')!;
    expect(menu).not.toBeNull();
    menu.click(); await tick();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');

    documentInput().click(); await tick();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('false');

    trigger.click(); await tick();
    trigger.click(); await tick();
    expect(document.querySelector('[role="menu"]')).toBeNull();
    trigger.click(); await tick();
    button('快捷键').click(); await tick();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    expect(document.querySelector('[role="menu"]')).toBeNull();
  });
});

describe('App 主题导入与持久化', () => {
  it('失焦透明开关立即传到原生边界，保存重启后恢复并可关闭', async () => {
    desktopBoundary.enabled = true;
    await start(['# 失焦透明\n']); button('设置').click(); await tick();
    await chooseThemeSetting('主题', 'frosted-glass');
    const checkbox = document.querySelector<HTMLInputElement>('#settings-keep-transparent-on-blur');
    expect(checkbox).not.toBeNull();
    expect(checkbox!.checked).toBe(false);
    checkbox!.click(); await tick();
    await vi.waitFor(() => expect(desktopBoundary.invoke).toHaveBeenLastCalledWith('set_window_material', { material: 'acrylic', theme: null, keepTransparentOnBlur: true }));
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.keepTransparentOnBlur).toBe(true));
    await remount(); button('设置').click(); await tick();
    const restored = document.querySelector<HTMLInputElement>('#settings-keep-transparent-on-blur')!;
    expect(restored.checked).toBe(true);
    await chooseMode('dark');
    await vi.waitFor(() => expect(desktopBoundary.invoke).toHaveBeenLastCalledWith('set_window_material', { material: 'acrylic', theme: 'dark', keepTransparentOnBlur: true }));
    await chooseThemeSetting('主题', 'paper');
    await vi.waitFor(() => expect(desktopBoundary.invoke).toHaveBeenLastCalledWith('set_window_material', { material: 'opaque', theme: 'dark', keepTransparentOnBlur: true }));
    expect(document.documentElement.dataset.windowTransparent).toBe('false');
    expect(restored.disabled).toBe(true);
    await chooseThemeSetting('主题', 'liquid-glass');
    expect(restored.disabled).toBe(false);
    restored.click(); await tick();
    await vi.waitFor(() => expect(desktopBoundary.invoke).toHaveBeenLastCalledWith('set_window_material', { material: 'acrylic', theme: 'dark', keepTransparentOnBlur: false }));
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.keepTransparentOnBlur).toBe(false));
  });
  it('桌面端以透明主题启动时不先切到实色，原生材质完成后才触发窗口显示就绪回调', async () => {
    desktopBoundary.enabled = true;
    await topicStore.create({ id: firstTopic.id, name: firstTopic.name, text: '# 启动透明\n', anchors: [] });
    await files.saveConfig({
      projects: [],
      activeProjectId: null,
      activeTopicId: firstTopic.id,
      preferences: { ...defaultPreferences, themeId: 'frosted-glass', theme: 'dark' },
      projectViews: {},
    });
    let resolveMaterial!: (value: boolean) => void;
    desktopBoundary.invoke.mockImplementation((...args: unknown[]) => {
      if (args[0] === 'set_window_material') {
        return new Promise<boolean>(resolve => { resolveMaterial = resolve; });
      }
      return dispatchNativeInvoke(String(args[0]), args[1] as Record<string, unknown> | undefined);
    });
    const events: string[] = [];
    mounted = mount(App, {
      target: container,
      props: {
        onready: () => {
          events.push(`ready:${document.documentElement.dataset.windowTransparent}:${document.querySelector('.app-shell')?.classList.contains('booted')}:${document.documentElement.dataset.backdropVeil}`);
        },
      },
    });
    await vi.waitFor(() => expect(desktopBoundary.invoke).toHaveBeenCalledWith('set_window_material', { material: 'acrylic', theme: 'dark', keepTransparentOnBlur: false }));
    expect(desktopBoundary.invoke.mock.calls.filter(call => (call as unknown[])[0] === 'set_window_material')).toEqual([
      ['set_window_material', { material: 'acrylic', theme: 'dark', keepTransparentOnBlur: false }],
    ]);
    await new Promise(resolve => setTimeout(resolve, 60));
    expect(events).toEqual([]);
    resolveMaterial(true);
    await vi.waitFor(() => expect(events).toEqual(['ready:true:true:active']));
    expect(document.documentElement.dataset.backdropVeil).toBe('fade-a');
    await vi.waitFor(() => expect(desktopBoundary.restored).not.toBeNull());
    desktopBoundary.restored!();
    expect(document.documentElement.dataset.backdropVeil).toBe('fade-b');
  });
  const customTheme: ThemeDefinition = {
    ...builtInThemes[0], id: 'custom-slate', name: '自制石板', corners: 'square',
    light: { ...builtInThemes[0].light, canvas: '#ABCDEF' }, dark: { ...builtInThemes[0].dark, canvas: '#123456' },
    appearance: {
      light: { 'control-shadow': '3px 3px 6px #123456', 'control-radius': 9 },
      dark: { 'control-shadow': '2px 2px 5px #102030', 'control-radius': 7 },
    },
  };

  it('设置中选择双色深色并保存，重新挂载恢复同一主题与完整配色', async () => {
    await start(['# 主题验收\n']); button('设置').click(); await tick();
    await chooseThemeSetting('主题', 'mono'); await chooseMode('dark');
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences).toMatchObject({ themeId: 'mono', theme: 'dark' }));
    await remount(); button('设置').click(); await tick();
    expect(themeControl('主题').value).toBe('mono'); expect(document.querySelector<HTMLInputElement>('#settings-mode input:checked')?.value).toBe('dark');
    expect(document.documentElement.dataset.monochrome).toBe('true');
    expect(document.documentElement.dataset.corners).toBe('square');
    for (const key of paletteKeys) expect(document.documentElement.style.getPropertyValue(`--${key}`)).toBe(builtInThemes[1].dark[key]);
  });

  it('文件输入导入双模式主题后自动选择，保存并重启恢复自制配色', async () => {
    await start(['# 导入主题\n']); button('设置').click(); await tick();
    await chooseMode('light'); await importThemeFile(JSON.stringify(customTheme));
    expect(themeControl('主题').value).toBe(customTheme.id);
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#ABCDEF');
    expect(document.documentElement.dataset.corners).toBe('square');
    expect(document.documentElement.style.getPropertyValue('--control-shadow')).toBe(customTheme.appearance!.light['control-shadow']);
    expect(document.documentElement.style.getPropertyValue('--control-radius')).toBe('9px');
    await vi.waitFor(async () => {
      const config = await files.loadConfig();
      expect(config?.preferences.themeId).toBe(customTheme.id); expect(config?.customThemes).toEqual([customTheme]);
    });
    await remount(); button('设置').click(); await tick();
    expect(themeControl('主题').value).toBe(customTheme.id);
    expect(document.documentElement.style.getPropertyValue('--control-shadow')).toBe(customTheme.appearance!.light['control-shadow']);
    expect(document.documentElement.style.getPropertyValue('--control-radius')).toBe('9px');
    await chooseMode('dark');
    expect(document.documentElement.dataset.corners).toBe('square');
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#123456');
    expect(document.documentElement.style.getPropertyValue('--control-shadow')).toBe(customTheme.appearance!.dark['control-shadow']);
    expect(document.documentElement.style.getPropertyValue('--control-radius')).toBe('7px');
  });

  it('内置包重复导入不覆盖已有主题', async () => {
    await start(['# 重复主题\n']); button('设置').click(); await tick();
    await importThemeFile(JSON.stringify(builtInThemes[1]));
    expect(document.querySelector('.toast')?.textContent).toContain('THEME_DUPLICATE');
    expect(themeControl('主题').value).toBe('paper');
    expect((await files.loadConfig())?.customThemes ?? []).toEqual([]);
  });

  it('非法文件显示错误，保留已选择的主题及持久化配置', async () => {
    await start(['# 非法导入\n']); button('设置').click(); await tick();
    await chooseThemeSetting('主题', 'mono'); await chooseMode('dark');
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.themeId).toBe('mono'));
    await importThemeFile(JSON.stringify({ ...customTheme, dark: { canvas: 'url(https://example.com)' } }));
    expect(document.querySelector('.toast')?.textContent).toContain('THEME_INVALID');
    expect(themeControl('主题').value).toBe('mono');
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#0A0A0A');
    const saved = await files.loadConfig();
    expect(saved?.preferences.themeId).toBe('mono'); expect(saved?.customThemes ?? []).toEqual([]);
  });

  it('移除自制主题回退纸面，重启后主题列表不再包含已移除项', async () => {
    await start(['# 移除主题\n']); button('设置').click(); await tick();
    await importThemeFile(JSON.stringify(customTheme)); button('移除主题').click(); await tick();
    expect(themeControl('主题').value).toBe('paper');
    expect(document.documentElement.style.getPropertyValue('--control-shadow')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--control-radius')).toBe('');
    await vi.waitFor(async () => {
      const config = await files.loadConfig();
      expect(config?.preferences.themeId).toBe('paper'); expect(config?.customThemes).toEqual([]);
    });
    await remount(); button('设置').click(); await tick();
    expect(themeControl('主题').value).toBe('paper');
    themeControl('主题').click(); await tick();
    expect([...document.querySelectorAll<HTMLElement>('[role="option"]')].some(option => option.dataset.value === customTheme.id)).toBe(false);
    themeControl('主题').click(); await tick();
    expect(document.documentElement.dataset.corners).toBe('rounded');
    expect(document.documentElement.style.getPropertyValue('--control-shadow')).toBe('');
    expect(document.documentElement.style.getPropertyValue('--control-radius')).toBe('');
  });

  it('跟随系统即时响应明暗事件，手动选择浅色后保持浅色', async () => {
    let systemDark = false;
    const events = new EventTarget();
    const preference = { get matches() { return systemDark; }, media: '(prefers-color-scheme: dark)', onchange: null, addListener() {}, removeListener() {}, addEventListener: events.addEventListener.bind(events), removeEventListener: events.removeEventListener.bind(events), dispatchEvent: events.dispatchEvent.bind(events) } as MediaQueryList;
    vi.spyOn(window, 'matchMedia').mockReturnValue(preference);
    await start(['# 系统主题\n']); button('设置').click(); await tick();
    await chooseThemeSetting('主题', 'mono'); await chooseMode('system');
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#F8FAFC');
    systemDark = true; events.dispatchEvent(new Event('change')); await tick();
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#0A0A0A');
    expect(document.querySelector<HTMLInputElement>('#settings-mode input:checked')?.value).toBe('system');
    await chooseMode('light');
    systemDark = false; events.dispatchEvent(new Event('change')); await tick();
    systemDark = true; events.dispatchEvent(new Event('change')); await tick();
    expect(document.documentElement.style.getPropertyValue('--canvas')).toBe('#F8FAFC');
  });
});

describe('App 卡片模式', () => {
  /** 用可控完成点验证可见性事务，避免真实计时或 jsdom 缺少 WAAPI 掩盖调用顺序。 */
  function controlledAnimation() {
    let finish!: () => void;
    let fail!: (error: Error) => void;
    const finished = new Promise<void>((resolve, reject) => { finish = resolve; fail = reject; });
    return { finished, finish, fail, cancel: vi.fn() };
  }

  it('淡出完成后才切换原生窗口，新布局在淡入完成前保持禁止交互', async () => {
    desktopBoundary.enabled = true;
    await start(['- [ ] 平滑切换\n']);
    const shell = document.querySelector<HTMLElement>('.app-shell')!;
    for (const entering of [true, false]) {
      const fadeOut = controlledAnimation();
      const fadeIn = controlledAnimation();
      const animate = vi.fn().mockReturnValueOnce(fadeOut).mockReturnValueOnce(fadeIn);
      Object.defineProperty(shell, 'animate', { value: animate, configurable: true });
      const native = entering ? desktopBoundary.enterCard : desktopBoundary.exitCard;
      const nativePending = controlledAnimation();
      native.mockReturnValueOnce(nativePending.finished);
      const control = button(entering ? '进入卡片模式' : '退出卡片模式');
      try {
        control.click(); control.click(); await tick();
        expect(animate).toHaveBeenCalledOnce();
        expect(native).not.toHaveBeenCalled();
        expect(shell.inert).toBe(true);
        expect(shell.classList.contains('card-mode')).toBe(!entering);

        fadeOut.finish();
        await vi.waitFor(() => expect(native).toHaveBeenCalledWith({ animate: true }));
        expect(native).toHaveBeenCalledOnce();
        expect(fadeOut.cancel).not.toHaveBeenCalled();
        expect(animate).toHaveBeenCalledOnce();
        expect(shell.classList.contains('card-mode')).toBe(!entering);

        nativePending.finish();
        await vi.waitFor(() => expect(animate).toHaveBeenCalledTimes(2));
        expect(fadeOut.cancel).toHaveBeenCalledOnce();
        expect(shell.classList.contains('card-mode')).toBe(entering);
        expect(shell.inert).toBe(true);
        expect(control.disabled).toBe(true);
        expect(fadeIn.cancel).not.toHaveBeenCalled();
      } finally { fadeOut.finish(); nativePending.finish(); fadeIn.finish(); }
      await vi.waitFor(() => expect(shell.inert).toBe(false));
      expect(control.disabled).toBe(false);
      expect(fadeIn.cancel).toHaveBeenCalledOnce();
    }
  });

  it.each(['淡出', '原生'] as const)('%s失败时清理透明动画并恢复交互，保留原模式', async stage => {
    desktopBoundary.enabled = true;
    await start(['- [ ] 可恢复的动画失败\n']);
    const shell = document.querySelector<HTMLElement>('.app-shell')!;
    const fadeOut = controlledAnimation();
    const animate = vi.fn().mockReturnValue(fadeOut);
    Object.defineProperty(shell, 'animate', { value: animate, configurable: true });
    if (stage === '原生') desktopBoundary.enterCard.mockRejectedValueOnce(new Error('原生切换失败'));
    button('进入卡片模式').click(); await tick();
    expect(shell.inert).toBe(true);
    if (stage === '淡出') fadeOut.fail(new Error('动画已取消'));
    else fadeOut.finish();
    await vi.waitFor(() => expect(shell.inert).toBe(false));
    expect(fadeOut.cancel).toHaveBeenCalledOnce();
    expect(animate).toHaveBeenCalledOnce();
    expect(shell.classList.contains('card-mode')).toBe(false);
    expect(button('进入卡片模式').disabled).toBe(false);
    expect(desktopBoundary.enterCard).toHaveBeenCalledTimes(stage === '原生' ? 1 : 0);
  });

  it('减少动态效果时跳过布局动画，并让原生进入和退出跳过动画', async () => {
    desktopBoundary.enabled = true;
    const media = window.matchMedia.bind(window);
    vi.spyOn(window, 'matchMedia').mockImplementation(query => ({ ...media(query), matches: query === '(prefers-reduced-motion: reduce)' }));
    await start(['- [ ] 减少动态效果\n']);
    const shell = document.querySelector<HTMLElement>('.app-shell')!;
    const animate = vi.fn();
    Object.defineProperty(shell, 'animate', { value: animate, configurable: true });
    button('进入卡片模式').click();
    await vi.waitFor(() => expect(button('退出卡片模式').disabled).toBe(false));
    expect(desktopBoundary.enterCard).toHaveBeenCalledWith({ animate: false });
    button('退出卡片模式').click();
    await vi.waitFor(() => expect(button('进入卡片模式').disabled).toBe(false));
    expect(desktopBoundary.exitCard).toHaveBeenCalledWith({ animate: false });
    expect(animate).not.toHaveBeenCalled();
    expect(shell.inert).toBe(false);
  });

  it('源码按钮右侧的同一按钮切换卡片布局，保留编辑器与编辑保存能力', async () => {
    await start(['- [ ] 原任务\n']);
    const editor = documentInput();
    const control = button('进入卡片模式');
    expect(control.closest('.statusbar-actions')).not.toBeNull();
    expect(button('查看源码').compareDocumentPosition(control) & Node.DOCUMENT_POSITION_FOLLOWING).not.toBe(0);
    expect(control.getAttribute('aria-pressed')).toBe('false');

    control.click(); await tick();
    await vi.waitFor(() => expect(button('退出卡片模式').getAttribute('aria-pressed')).toBe('true'));
    expect(document.querySelector('.app-shell.card-mode')).not.toBeNull();
    expect(document.querySelector('header.topbar')).toBeNull();
    await vi.waitFor(() => expect(document.querySelector('aside.sidebar')).toBeNull());
    expect(document.querySelector('.viewbar')).toBeNull();
    expect(button('退出卡片模式')).toBe(control);
    expect(documentInput()).toBe(editor);
    expect(editor.getAttribute('contenteditable')).toBe('true');
    expect(control.closest('footer')).not.toBeNull();
    await paste('卡片中新增正文');
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).text).toContain('卡片中新增正文'));

    control.click(); await tick();
    await vi.waitFor(() => expect(button('进入卡片模式').getAttribute('aria-pressed')).toBe('false'));
    expect(document.querySelector('.app-shell.card-mode')).toBeNull();
    expect(document.querySelector('header.topbar')).not.toBeNull();
    expect(document.querySelector('aside.sidebar')).not.toBeNull();
    expect(document.querySelector('.viewbar')).not.toBeNull();
    expect(documentInput()).toBe(editor);
    expect(editor.textContent).toContain('卡片中新增正文');
    expect(desktopBoundary.enterCard).not.toHaveBeenCalled();
    expect(desktopBoundary.exitCard).not.toHaveBeenCalled();
  });

  it('原生进入或退出失败保留原模式，并允许用户重试', async () => {
    desktopBoundary.enabled = true;
    await start(['- [ ] 桌面任务\n']);
    desktopBoundary.enterCard.mockRejectedValueOnce(new Error('进入卡片失败'));
    button('进入卡片模式').click();
    await vi.waitFor(() => expect(desktopBoundary.enterCard).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(button('进入卡片模式').disabled).toBe(false));
    expect(document.querySelector('.app-shell.card-mode')).toBeNull();

    button('进入卡片模式').click();
    await vi.waitFor(() => expect(button('退出卡片模式').disabled).toBe(false));
    expect(document.querySelector('.app-shell.card-mode')).not.toBeNull();
    desktopBoundary.exitCard.mockRejectedValueOnce(new Error('退出卡片失败'));
    button('退出卡片模式').click();
    await vi.waitFor(() => expect(desktopBoundary.exitCard).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(button('退出卡片模式').disabled).toBe(false));
    expect(document.querySelector('.app-shell.card-mode')).not.toBeNull();

    button('退出卡片模式').click();
    await vi.waitFor(() => expect(button('进入卡片模式').disabled).toBe(false));
    expect(document.querySelector('.app-shell.card-mode')).toBeNull();
    expect(desktopBoundary.enterCard).toHaveBeenCalledTimes(2);
    expect(desktopBoundary.exitCard).toHaveBeenCalledTimes(2);
  });

  it('窗口切换等待期间禁止重复点击，完成后才更新模式', async () => {
    desktopBoundary.enabled = true;
    await start(['- [ ] 异步窗口任务\n']);
    for (const entering of [true, false]) {
      let finish!: () => void;
      const pending = new Promise<void>(resolve => { finish = resolve; });
      const transition = entering ? desktopBoundary.enterCard : desktopBoundary.exitCard;
      transition.mockReturnValueOnce(pending);
      const control = button(entering ? '进入卡片模式' : '退出卡片模式');
      try {
        // 连续事件在 Svelte 刷新 disabled 前到达，也只能启动一次窗口事务。
        control.click(); control.click(); await tick();
        expect(transition).toHaveBeenCalledOnce();
        expect(control.disabled).toBe(true);
        expect(document.querySelector('.app-shell')?.classList.contains('card-mode')).toBe(!entering);
        control.click();
        expect(transition).toHaveBeenCalledOnce();
      } finally { finish(); }
      await vi.waitFor(() => expect(button(entering ? '退出卡片模式' : '进入卡片模式').disabled).toBe(false));
      expect(document.querySelector('.app-shell')?.classList.contains('card-mode')).toBe(entering);
    }
  });
});

describe('App 顶部工具栏窗口控制', () => {
  it('浏览器预览不展示桌面窗口控制', async () => {
    await start(['# 浏览器预览\n']);
    expect(document.querySelector('[aria-label="窗口控制"]')).toBeNull();
    expect(document.querySelector('[aria-label="关闭窗口"]')).toBeNull();
  });

  it('最小化与最大化按钮调用窗口边界，窗口状态变化后可还原', async () => {
    desktopBoundary.enabled = true;
    await start(['# 桌面窗口\n']);
    await vi.waitFor(() => expect(desktopBoundary.resized).not.toBeNull());
    const controls = document.querySelectorAll('[aria-label="窗口控制"]');
    expect(controls).toHaveLength(1);
    expect(button('更多操作').closest('header')?.contains(controls[0])).toBe(true);
    button('最小化').click();
    await vi.waitFor(() => expect(desktopBoundary.minimize).toHaveBeenCalledOnce());
    button('最大化').click();
    await vi.waitFor(() => expect(document.querySelector('[aria-label="还原"]')).not.toBeNull());
    button('还原').click();
    await vi.waitFor(() => expect(document.querySelector('[aria-label="最大化"]')).not.toBeNull());
    expect(desktopBoundary.toggleMaximize).toHaveBeenCalledTimes(2);
  });

  it('点击关闭先保存正文，保存失败保留草稿并允许重试退出', async () => {
    desktopBoundary.enabled = true;
    const original = '# 退出保存\n';
    await start([original]);
    await vi.waitFor(() => expect(desktopBoundary.close).not.toBeNull());
    const saveRecovery = vi.spyOn(BrowserFilePort.prototype, 'saveRecovery').mockRejectedValue(new Error('FILE_PERMISSION: 恢复目录不可写'));
    await insertTask(); await paste('关闭时不能丢失的草稿');
    button('关闭窗口').click();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('FILE_PERMISSION'));
    expect(button('重试保存')).toBeDefined();
    expect(button('另存副本')).toBeDefined();
    expect(desktopBoundary.requestClose).toHaveBeenCalledOnce();
    expect(desktopBoundary.destroy).not.toHaveBeenCalled();
    expect(documentInput().textContent).toContain('关闭时不能丢失的草稿');
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
    saveRecovery.mockRestore();
    button('关闭窗口').click();
    await vi.waitFor(() => expect(desktopBoundary.destroy).toHaveBeenCalledOnce());
    expect((await topicStore.read(firstTopic.id)).text).toBe(`${original}- [ ] 关闭时不能丢失的草稿`);
  });
});

describe('App 桌面主题模板下载', () => {
  const exportPath = '浏览器/custom-mono.json';

  beforeEach(() => {
    desktopBoundary.enabled = true;
    // 桌面下载必须经过保存对话框；拦截浏览器导航，避免旧实现的无关 jsdom 报错掩盖断言。
    vi.stubGlobal('URL', class extends URL {
      static createObjectURL(): string { return 'blob:theme-template'; }
      static revokeObjectURL(): void {}
    });
    vi.spyOn(HTMLAnchorElement.prototype, 'click').mockImplementation(() => {});
  });

  it.each(['mono', 'neumorphic'])('选择位置后落盘 %s 完整双模式模板，并反馈保存成功', async (themeId) => {
    const selected = builtInThemes.find(theme => theme.id === themeId)!;
    const templateId = `custom-${themeId}`;
    const selectedExportPath = `浏览器/${templateId}.json`;
    desktopBoundary.save.mockResolvedValue(selectedExportPath);
    await start(['# 下载模板\n']); button('设置').click(); await tick();
    await chooseThemeSetting('主题', themeId);
    await openThemeManager(); button('下载主题模板').click(); await tick();
    await vi.waitFor(() => expect(desktopBoundary.save).toHaveBeenCalledWith({
      title: '保存主题模板', defaultPath: `${templateId}.json`, filters: [{ name: 'JSON 主题', extensions: ['json'] }],
    }));
    await vi.waitFor(async () => {
      const template = parseTheme((await files.read(selectedExportPath)).text);
      expect(template.id).toBe(templateId);
      expect(template.light).toEqual(selected.light);
      expect(template.dark).toEqual(selected.dark);
      expect(template.appearance).toEqual(selected.appearance);
    });
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('主题模板已保存'));
  });

  it('取消保存不创建文件、不报成功，并允许重新下载', async () => {
    await start(['# 取消下载\n']); button('设置').click(); await tick();
    const create = vi.spyOn(BrowserFilePort.prototype, 'create');
    await openThemeManager(); button('下载主题模板').click(); await tick();
    await vi.waitFor(() => expect(desktopBoundary.save).toHaveBeenCalledOnce());
    await vi.waitFor(() => expect(button('下载主题模板').disabled).toBe(false));
    expect(create).not.toHaveBeenCalled();
    expect(document.querySelector('.toast')).toBeNull();
  });

  it('保存失败在设置中显示错误并保留已有文件', async () => {
    await files.create(exportPath, '原有内容');
    desktopBoundary.save.mockResolvedValue(exportPath);
    await start(['# 保存失败\n']); button('设置').click(); await tick();
    await openThemeManager(); button('下载主题模板').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('FILE_EXISTS'));
    expect((await files.read(exportPath)).text).toBe('原有内容');
    expect(button('下载主题模板').disabled).toBe(false);
  });

  it('系统保存对话框失败显示错误，并恢复下载按钮', async () => {
    desktopBoundary.save.mockRejectedValue(new Error('保存对话框不可用'));
    await start(['# 对话框失败\n']); button('设置').click(); await tick();
    await openThemeManager(); button('下载主题模板').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('保存对话框不可用'));
    expect(button('下载主题模板').disabled).toBe(false);
  });
});

describe('App 真实编辑与主题库闭环', () => {
  it.each(['menu', 'shortcut'])('%s 在当前任务后新增，失焦后仍保留插入位置', async entry => {
    const source = '- [ ] 甲\n- [ ] 乙\n- [ ] 丙';
    await start([source], { [firstTopic.id]: { mode: 'todo', cursor: source.indexOf('甲'), scrollTop: 0, folded: [] } });
    if (entry === 'menu') await insertTask();
    else await shortcut('n');
    await paste('新任务');
    await shortcut('s');
    await savedText(firstTopic, '- [ ] 甲\n- [ ] 新任务\n\n- [ ] 乙\n- [ ] 丙');
    expect(document.activeElement).toBe(documentInput());
  });

  it('状态栏当前页字数随编辑、撤销和主题切换更新，源码切换保留统计', async () => {
    await start(['中文 😀\n', '第二份\n']);
    const status = () => button('快捷键').textContent;
    expect(status()).toBe('3 字');
    button('查看源码').click(); await tick();
    expect(status()).toBe('3 字');
    await paste('新增');
    expect(status()).toBe('5 字');
    await shortcut('z');
    expect(status()).toBe('3 字');
    await switchTopic(secondTopic);
    expect(status()).toBe('3 字');
    button(/^全部待办/).click(); await tick();
    expect(status()).toBe('快捷键');
  });

  it('正文和归档各自计数，源码仅统计来源分区', async () => {
    await start(['# 清单\n\n- [ ] 待办\n\n# 归档\n\n- [x] 已完成\n']);
    const status = () => button('快捷键').textContent;
    expect(status()).toBe('4 字');
    button('查看源码').click(); await tick();
    expect(status()).toBe('4 字');
    button('返回预览').click(); await tick();
    button(/^归档/).click(); await tick();
    expect(status()).toBe('6 字');
    button('查看源码').click(); await tick();
    expect(status()).toBe('6 字');
    button('返回预览').click(); await tick();
    button(/^正文/).click(); await tick();
    expect(status()).toBe('4 字');
  });

  it('画布快照不计入当前页字数，预览与源码一致', async () => {
    await start(['# 画布字数\n\n- [ ] 任务\n']);
    const status = () => button('快捷键').textContent;
    expect(status()).toBe('6 字');
    button('更多操作').click(); await tick(); button('插入画布').click(); await tick();
    await vi.waitFor(() => expect(canvasBoundary.edit).not.toBeNull());
    canvasBoundary.edit!([{ id: 'rectangle', type: 'rectangle', x: 0, y: 0, width: 80, height: 40 }]);
    button('收起画布').click();
    await vi.waitFor(() => expect(document.querySelector('.fm-canvas-card')).not.toBeNull());
    expect(status()).toBe('6 字');
    button('查看源码').click(); await tick();
    expect(documentInput().textContent).toContain('```canvas');
    expect(status()).toBe('6 字');
  });

  it.each(['todo', 'source'] as const)('%s 视图通过 Ctrl N 新增任务并支持撤销', async mode => {
    await start(['# 清单\n']);
    if (mode === 'source') { button('查看源码').click(); await tick(); }
    await shortcut('n');
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n- [ ] ');
    expect(document.activeElement).toBe(documentInput());
    await shortcut('z');
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n');
  });

  it('新增任务支持 Command N，并忽略组合输入、长按和额外修饰键', async () => {
    await start(['# 清单\n']);
    for (const modifiers of [{ isComposing: true }, { repeat: true }, { altKey: true }, { shiftKey: true }]) {
      documentInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true, ...modifiers }));
    }
    button('查找主题').click(); await tick();
    document.getElementById('project-filter')!.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }));
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n');
    documentInput().click(); await tick();
    const event = new KeyboardEvent('keydown', { key: 'n', metaKey: true, bubbles: true, cancelable: true });
    documentInput().dispatchEvent(event); await tick();
    expect(event.defaultPrevented).toBe(true);
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n- [ ] ');
  });

  it('快捷键弹窗展示任务操作说明，打开时和全部待办中不新增任务', async () => {
    await start(['# 清单\n']);
    const help = button('快捷键');
    expect(help.closest('footer')).not.toBeNull();
    expect(help.textContent).toBe('2 字');
    help.click(); await tick();
    const modal = document.querySelector('[role="dialog"]')!;
    expect(modal.textContent).toMatch(/Ctrl N\s*新增任务/);
    expect(modal.textContent).toMatch(/Ctrl Alt D\s*[^\n]*委托.*默认 Agent/);
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }));
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape' })); await tick();
    button(/^全部待办/).click(); await tick();
    window.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true, cancelable: true }));
    await switchTopic(firstTopic);
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n');
  });

  it('主题搜索按需打开，搜索内部点击保留、外部点击关闭且清除隐藏筛选', async () => {
    await start(['# 甲\n', '# 乙\n']);
    expect(document.getElementById('project-filter')).toBeNull();
    button('查找主题').click(); await tick();
    const filter = document.getElementById('project-filter') as HTMLInputElement;
    expect(document.activeElement).toBe(filter);
    filter.value = '乙'; filter.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    expect(document.querySelectorAll('.project-list button')).toHaveLength(1);
    filter.click(); await tick();
    expect(document.getElementById('project-filter')).toBe(filter);
    await switchTopic(secondTopic);
    expect(document.getElementById('project-filter')).toBeNull();
    expect(document.querySelectorAll('.project-list button')).toHaveLength(2);
    await shortcut('p');
    expect(document.getElementById('project-filter')).not.toBeNull();
    button(/^搜索/).click(); await tick();
    expect(document.getElementById('project-filter')).toBeNull();
    const globalSearch = document.getElementById('global-search') as HTMLInputElement;
    globalSearch.click(); await tick();
    expect(document.getElementById('global-search')).toBe(globalSearch);
    documentInput().click(); await tick();
    expect(document.getElementById('global-search')).toBeNull();
  });

  it('顶部星号跟随正文保存，底部源码入口切换真实编辑视图', async () => {
    await start(['# 清单\n']);
    expect(document.querySelector('.unsaved-mark')).toBeNull();
    const sourceButton = button('查看源码');
    expect(sourceButton.closest('footer')).not.toBeNull();
    sourceButton.click(); await tick();
    expect(sourceButton.getAttribute('aria-pressed')).toBe('true');
    await insertTask();
    expect(document.querySelector('.breadcrumb [aria-label="未保存"]')).not.toBeNull();
    await shortcut('s');
    await savedText(firstTopic, '# 清单\n- [ ] ');
    await vi.waitFor(() => expect(document.querySelector('.unsaved-mark')).toBeNull());
    sourceButton.click(); await tick();
    expect(sourceButton.getAttribute('aria-pressed')).toBe('false');
    expect(button(/^正文/).classList.contains('tab-active')).toBe(true);
  });

  it('围栏回车补全和语言输入通过真实保存路径持久化', async () => {
    const source = '# 代码\n\n```';
    await start([source], { [firstTopic.id]: { mode: 'todo', cursor: source.length, scrollTop: 0, folded: [] } });
    documentInput().focus();
    documentInput().dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true, cancelable: true }));
    await tick(); await paste('console.log(1)');
    const input = document.querySelector<HTMLInputElement>('input[aria-label="代码块语言"]')!;
    expect(input).not.toBeNull();
    input.focus(); input.value = 'javascript';
    input.dispatchEvent(new InputEvent('input', { bubbles: true, inputType: 'insertText' }));
    const expected = '# 代码\n\n```javascript\nconsole.log(1)\n```\n\n';
    await savedText(firstTopic, expected);
    await remount();
    expect((await topicStore.read(firstTopic.id)).text).toBe(expected);
    expect(documentInput().textContent).toContain('console.log(1)');
  });

  it('新建直写主题的同名文档标题在全部待办只显示一次，定位和重启保留正文', async () => {
    await start(['- [ ] 原主题任务\n']);
    button('新建主题').click(); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(crumbName()).toBe('未命名主题');
    await paste('# 新主题\n\n- [ ] 新清单任务');
    await vi.waitFor(async () => expect(await topicStore.list()).toHaveLength(2));
    const created = (await topicStore.list()).find(item => item.id !== firstTopic.id)!;
    button('更多操作').click(); await tick();
    button('重命名主题').click(); await tick();
    const nameInput = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    nameInput.value = '新主题'; nameInput.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    button('保存名称').click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe('新主题'));
    await vi.waitFor(async () => expect((await topicStore.read(created.id)).text).toBe('# 新主题\n\n- [ ] 新清单任务'));
    const source = '# 新主题\n\n- [ ] 新清单任务';
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(2));
    const group = [...document.querySelectorAll('.aggregate-group')].find(node => node.querySelector('h2')?.textContent?.includes('新主题'))!;
    expect(group.querySelectorAll('h2')).toHaveLength(1);
    expect(group.querySelector('.aggregate-section-heading')).toBeNull();
    expect(group.querySelector('.aggregate-section-task')).toBeNull();
    group.querySelector<HTMLButtonElement>('.aggregate-jump')!.click(); await tick();
    await vi.waitFor(() => expect(documentInput().textContent).toContain('新清单任务'));
    expect(documentInput().textContent).toContain('新主题');
    await vi.waitFor(async () => {
      const config = (await files.loadConfig())!;
      expect(config.projectViews[created.id].cursor).toBe(source.indexOf('- [ ]'));
    });
    await remount();
    expect((await topicStore.read(created.id)).text).toBe(source);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(2));
    expect(document.querySelector('.aggregate-section-heading')).toBeNull();
  });

  it.each([`# ${secondTopic.name}`, `\n\n${secondTopic.name}\n===`])('全部待办隐藏一级标题，保留二级章节与未分组任务：%s', async title => {
    const source = `${title}\n\n- [ ] 文档任务\n\n## ${secondTopic.name}\n\n- [ ] 子章节任务\n\n# ${secondTopic.name}\n\n- [ ] 后续章节任务\n`;
    await start(['- [ ] 当前任务\n', source]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(4));
    const group = [...document.querySelectorAll('.aggregate-group')].find(node => node.querySelector('h2')?.textContent?.includes(secondTopic.name))!;
    expect([...group.querySelectorAll('.aggregate-section-heading, .aggregate-title')].map(node => node.textContent)).toEqual(['文档任务', secondTopic.name, '子章节任务', '后续章节任务']);
    expect(group.querySelector('.aggregate-task')?.classList.contains('aggregate-section-task')).toBe(false);
    expect((await topicStore.read(secondTopic.id)).text).toBe(source);
  });

  it.each([
    `# 不同文档标题\n\n- [ ] 保留章节任务\n`,
    `开场说明\n\n# ${firstTopic.name}\n\n- [ ] 保留章节任务\n`,
    `> # ${firstTopic.name}\n\n- [ ] 保留章节任务\n`,
  ])('全部待办不显示一级标题，任务直属主题分组：%s', async source => {
    await start([source]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(1));
    expect(document.querySelectorAll('.aggregate-section-heading')).toHaveLength(0);
    expect(document.querySelector('.aggregate-task')?.classList.contains('aggregate-section-task')).toBe(false);
  });

  it.each([
    `## ${firstTopic.name}\n\n- [ ] 保留章节任务\n`,
    `> ## ${firstTopic.name}\n\n- [ ] 保留章节任务\n`,
  ])('全部待办保留二级及以下标题章节：%s', async source => {
    await start([source]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(1));
    expect(document.querySelectorAll('.aggregate-section-heading')).toHaveLength(1);
    expect(document.querySelector('.aggregate-task')?.classList.contains('aggregate-section-task')).toBe(true);
  });

  it('全部待办按章节位置显示段首标题，同名章节不合并且任务保持原序', async () => {
    await start(['- [ ] 无章节任务\n\n## 清单\n\n- [ ] 第一项\n- [ ] 第二项\n\n## 清单\n\n- [ ] 第三项\n\n## 已完成章节\n\n- [x] 已完成\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(4));
    const content = [...document.querySelectorAll('.aggregate-section-heading, .aggregate-title')].map(node => node.textContent);
    expect(content).toEqual(['无章节任务', '清单', '第一项', '第二项', '清单', '第三项']);
    expect(document.querySelector('.aggregate-task small')).toBeNull();
  });

  it('全部待办按任务层级缩进并绘制父子连线，末行干线在分支处收尾', async () => {
    await start(['# 清单\n\n- [ ] 父任务\n  - [ ] 子任务一\n  - [ ] 子任务二\n    - [ ] 孙任务\n- [ ] 顶层任务\n\n## 章节\n\n- [ ] 章节任务\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(6));
    const rows = [...document.querySelectorAll<HTMLElement>('.aggregate-task')];
    const guides = (row: HTMLElement): string[] => [...row.querySelectorAll<HTMLElement>('.task-guide')]
      .map(guide => `${guide.style.getPropertyValue('--level')}${guide.classList.contains('task-guide-drop') ? '下延' : guide.classList.contains('task-guide-end') ? '收尾' : '延续'}`);
    expect(rows.map(row => row.style.getPropertyValue('--depth'))).toEqual(['0', '1', '1', '2', '0', '0']);
    expect(rows.slice(1, 4).map(row => row.classList.contains('aggregate-nested'))).toEqual([true, true, true]);
    expect(guides(rows[0])).toEqual(['1下延']);
    expect(guides(rows[3])).toEqual(['1收尾', '2收尾']);
    expect(guides(rows[4])).toEqual([]);
    expect(guides(rows[5])).toEqual(['0收尾']);
    rows[1].querySelector<HTMLButtonElement>('.aggregate-jump')!.click(); await tick();
    await vi.waitFor(() => expect(documentInput().textContent).toContain('子任务一'));
  });

  it('全部待办按标题层级分级显示章节链并缩进直属任务', async () => {
    await start(['## 章节甲\n\n- [ ] 任务一\n\n### 子章节乙\n\n- [ ] 任务二\n\n#### 深层丙\n\n- [ ] 任务三\n\n# 独立一级\n\n## 章节丁\n\n- [ ] 任务四\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(4));
    const headings = [...document.querySelectorAll<HTMLElement>('.aggregate-section-heading')];
    expect(headings.map(heading => `${heading.style.getPropertyValue('--depth')}:${heading.textContent}`)).toEqual(['0:章节甲', '1:子章节乙', '2:深层丙', '0:章节丁']);
    const rows = [...document.querySelectorAll<HTMLElement>('.aggregate-task')];
    expect(rows.map(row => row.style.getPropertyValue('--depth'))).toEqual(['0', '1', '2', '0']);
    const guides = (row: HTMLElement): string[] => [...row.querySelectorAll<HTMLElement>('.task-guide')]
      .map(guide => `${guide.style.getPropertyValue('--level')}${guide.classList.contains('task-guide-drop') ? '下延' : guide.classList.contains('task-guide-end') ? '收尾' : '延续'}`);
    expect(guides(rows[0])).toEqual(['0延续']);
    expect(guides(rows[1])).toEqual(['0延续', '1延续']);
    expect(guides(rows[2])).toEqual(['0收尾', '1收尾', '2收尾']);
    expect(guides(rows[3])).toEqual(['0收尾']);
  });

  it('全部待办中普通列表桥接的任务仍按任务父级缩进连线', async () => {
    await start(['- [ ] 父任务\n  - 普通说明\n    - [ ] 桥接子任务\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(2));
    const rows = [...document.querySelectorAll<HTMLElement>('.aggregate-task')];
    expect(rows.map(row => row.style.getPropertyValue('--depth'))).toEqual(['0', '1']);
    expect([...rows[1].querySelectorAll<HTMLElement>('.task-guide')].map(guide => guide.style.getPropertyValue('--level'))).toEqual(['1']);
  });

  async function checkOnFocus() {
    const check = vi.spyOn(SaveCoordinator.prototype, 'checkExternal');
    window.dispatchEvent(new Event('focus'));
    await check.mock.results.at(-1)!.value;
    check.mockRestore();
  }

  it.each([
    { mode: '正文', visible: '会议笔记', hidden: '旧版记录', remote: '另一人写入的归档记录' },
    { mode: '归档', visible: '旧版记录', hidden: '会议笔记', remote: '另一人写入的会议笔记' },
  ])('$mode源码编辑后关闭保留协作者更新的隐藏分区', async ({ mode, visible, hidden, remote }) => {
    desktopBoundary.enabled = true;
    await start(['会议笔记\n\n# 归档\n\n旧版记录']);
    if (mode === '归档') { button(/^归档/).click(); await tick(); }
    button('查看源码').click(); await tick();
    expect(documentInput().textContent).toContain(visible);
    expect(documentInput().textContent).not.toContain(hidden);
    const doc = await topicStore.read(firstTopic.id);
    const updated = await topicStore.save({
      ...doc, expectedRevision: doc.revision, operationId: crypto.randomUUID(), text: doc.text.replace(hidden, remote),
    });
    await checkOnFocus();
    expect(documentInput().textContent).not.toContain(remote);
    const view = EditorView.findFromDOM(documentInput())!;
    view.dispatch({ changes: { from: view.state.doc.toString().indexOf(visible), insert: '本地补充' } });
    await desktopBoundary.close!({ preventDefault: vi.fn() });
    expect(desktopBoundary.destroy).toHaveBeenCalledOnce();
    expect(await topicStore.read(firstTopic.id)).toMatchObject({
      revision: updated.revision + 1, text: updated.text.replace(visible, '本地补充' + visible),
    });
  });

  it('组合输入或事务被拒时保留旧基线，重试同文换位后撤销本人输入仍保留远端身份', async () => {
    desktopBoundary.enabled = true;
    const text = '原文\n\n# 归档\n\n- [x] 同名\n- [x] 同名\n';
    await start([text]);
    button('查看源码').click(); await tick();
    const view = EditorView.findFromDOM(documentInput())!;
    view.dispatch({ changes: { from: 0, insert: '本人' } });
    await shortcut('s');
    await savedText(firstTopic, '本人' + text);
    const doc = await topicStore.read(firstTopic.id);
    const [a, b] = doc.anchors;
    const swapped = [{ ...a, id: b.id }, { ...b, id: a.id }];
    await topicStore.save({ ...doc, expectedRevision: doc.revision, operationId: crypto.randomUUID(), anchors: swapped });
    const composing = vi.spyOn(view, 'composing', 'get').mockReturnValue(true);
    await checkOnFocus();
    expect(getTaskAnchors(view.state)).toEqual(doc.anchors);
    composing.mockRestore();
    let block = true;
    view.dispatch({ effects: StateEffect.appendConfig.of(EditorState.transactionFilter.of(tr =>
      block && tr.annotation(Transaction.remote) ? [] : tr)) });
    await checkOnFocus();
    expect(getTaskAnchors(view.state)).toEqual(doc.anchors);
    block = false;
    await checkOnFocus();
    expect(getTaskAnchors(view.state)).toEqual(swapped);
    await shortcut('z');
    await desktopBoundary.close!({ preventDefault: vi.fn() });
    const saved = await topicStore.read(firstTopic.id);
    expect(saved.text).toBe(text);
    expect(saved.anchors.map(anchor => anchor.id)).toEqual([b.id, a.id]);
  });

  it('归档源码仅显示归档分区，切换主题和重启后返回来源预览', async () => {
    const source = '- [ ] 待办独有文字\n\n# 归档\n\n- [x] 归档独有文字\n';
    await start([source, '- [ ] 第二主题\n']);
    button(/^归档/).click(); await tick();
    button('查看源码').click(); await tick();
    expect(button('返回预览').getAttribute('aria-pressed')).toBe('true');
    expect(button(/^归档/).classList.contains('tab-active')).toBe(true);
    expect(documentInput().textContent).toContain('[x] 归档独有文字');
    expect(documentInput().textContent).not.toContain('待办独有文字');
    await switchTopic(secondTopic); await switchTopic(firstTopic);
    expect(button('返回预览').getAttribute('aria-pressed')).toBe('true');
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id].sourceView).toBe('archive'));
    expect((await files.loadConfig())?.projectViews[firstTopic.id].sourceReturn).toEqual(expect.objectContaining({ cursor: expect.any(Number), scrollTop: expect.any(Number), anchor: expect.any(Number), offset: expect.any(Number) }));
    await remount();
    expect(button('返回预览').getAttribute('aria-pressed')).toBe('true');
    button('返回预览').click(); await tick();
    expect(button(/^归档/).classList.contains('tab-active')).toBe(true);
    expect(documentInput().textContent).toContain('归档独有文字');
    expect(documentInput().textContent).not.toContain('[x]');
    expect((await topicStore.read(firstTopic.id)).text).toBe(source);
  });

  it('旧源码配置默认显示正文源码，并可返回正文预览', async () => {
    await start(['- [ ] 待办原文\n\n# 归档\n\n- [x] 归档原文\n'], { [firstTopic.id]: { mode: 'source', cursor: 0, scrollTop: 0, folded: [] } });
    expect(documentInput().textContent).toContain('[ ] 待办原文');
    expect(documentInput().textContent).not.toContain('归档原文');
    button('返回预览').click(); await tick();
    expect(button(/^正文/).classList.contains('tab-active')).toBe(true);
  });

  it('全部待办隐藏未打开主题的系统归档标题，保留同名用户子章节', async () => {
    await start(['- [ ] 当前任务\n', '# 归档\n\n- [ ] 待恢复任务\n\n## 归档\n\n- [ ] 用户章节任务\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(3));
    const group = [...document.querySelectorAll('.aggregate-group')].find(node => node.querySelector('h2')?.textContent?.includes(secondTopic.name))!;
    expect([...group.querySelectorAll('.aggregate-section-heading, .aggregate-title')].map(node => node.textContent)).toEqual(['待恢复任务', '归档', '用户章节任务']);
    expect(group.querySelector('.aggregate-task')?.classList.contains('aggregate-section-task')).toBe(false);
  });

  it('全部待办渲染组合 Markdown 和文档引用，点击样式文字仍定位原文', async () => {
    const source = '# 清单\n\n- [ ] **粗体与 *斜体*** ~~删除~~ `代码` [链接][ref] $x^2$ ![示意](./image.png)\n\n[ref]: https://example.com\n';
    await start([source]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate-task strong')?.textContent).toBe('粗体与 斜体'));
    const row = document.querySelector<HTMLElement>('.aggregate-task')!;
    expect(row.querySelector('strong em')?.textContent).toBe('斜体');
    expect(row.querySelector('del')?.textContent).toBe('删除');
    expect(row.querySelector('code')?.textContent).toBe('代码');
    expect(row.querySelector('.fm-link')?.textContent).toBe('链接');
    expect(row.querySelector('.katex')).not.toBeNull();
    expect(row.querySelector('img')?.getAttribute('src')).toBe('/topics/image.png');
    expect(row.querySelector('.aggregate-title')?.querySelector('a, button, input')).toBeNull();
    row.querySelector('em')?.dispatchEvent(new MouseEvent('click', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(firstTopic.name));
    expect((await topicStore.read(firstTopic.id)).text).toBe(source);
  });
  it('聚合标题限制在首行，转义 HTML 且不激活危险链接和图片', async () => {
    await start(['- [ ] [首行\n  后续正文](https://example.com)\n- [ ] <img src=x onerror=alert(1)> [危险](javascript:alert) ![危险图片](javascript:alert)\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(2));
    const titles = [...document.querySelectorAll('.aggregate-title')];
    expect(titles[0].textContent).toBe('首行');
    expect(titles[1].textContent).toContain('<img src=x onerror=alert(1)>');
    expect(titles[1].querySelector('img, a, script')).toBeNull();
  });

  it('勾选和文本输入实际保存，重启后从主题库恢复任务与归档', async () => {
    const original = '# 甲清单\n\n- [ ] 完成并重开\n- [ ] 持续编辑\n';
    await start([original]);
    button('完成任务').click(); await tick();
    const completed = '# 甲清单\n\n- [ ] 持续编辑\n\n# 归档\n\n- [x] 完成并重开\n';
    await savedText(firstTopic, completed);

    await insertTask(); await paste('输入实际落盘');
    const finalText = '# 甲清单\n- [ ] 输入实际落盘\n\n- [ ] 持续编辑\n\n# 归档\n\n- [x] 完成并重开\n';
    await savedText(firstTopic, finalText);
    await remount();
    expect(documentInput().textContent).toContain('输入实际落盘');
    button(/^归档/).click(); await tick();
    expect(documentInput().textContent).toContain('完成并重开');
    expect(document.querySelector('[role="checkbox"][aria-checked="true"]')).not.toBeNull();
    expect((await topicStore.read(firstTopic.id)).text).toBe(finalText);
  });

  it('归档省略一级标题并持久化子标题路径，重启后恢复到原一级标题下唯一章节', async () => {
    await start(['# 工作\n\n## 开发\n\n### 本周\n\n- [ ] 保留路径\n  正文\n\n# 笔记\n\n- [ ] 留在待办\n']);
    button('完成任务').click(); await tick();
    await vi.waitFor(async () => {
      const text = (await topicStore.read(firstTopic.id)).text;
      expect(text).toContain('# 归档\n<!-- taskrail:archive -->\n\n## 开发\n\n### 本周\n\n- [x] 保留路径\n  正文');
      expect(text.slice(text.indexOf('# 归档'))).not.toContain('# 工作');
    });
    await remount();
    button(/^归档/).click(); await tick();
    expect(documentInput().textContent).not.toContain('工作');
    expect(documentInput().textContent).toContain('开发');
    expect(documentInput().textContent).toContain('本周');
    expect(documentInput().textContent).toContain('保留路径');
    expect(documentInput().textContent).not.toContain('笔记');
    button('恢复任务').click(); await tick();
    await vi.waitFor(async () => {
      const text = (await topicStore.read(firstTopic.id)).text;
      expect(text).toContain('### 本周\n\n- [ ] 保留路径\n  正文');
      expect(text.indexOf('保留路径')).toBeLessThan(text.indexOf('# 笔记'));
      const active = text.slice(0, text.indexOf('# 归档'));
      expect(active).toContain('# 工作\n\n## 开发\n\n### 本周\n\n- [ ] 保留路径\n  正文');
      expect(active.match(/^## 开发$/gm)).toHaveLength(1);
    });
    button(/^正文/).click(); await tick();
    expect(documentInput().textContent).toContain('保留路径');
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id].mode).toBe('todo'));
    await remount();
    expect(documentInput().textContent).toContain('工作');
    expect(documentInput().textContent).toContain('开发');
    expect(documentInput().textContent).toContain('保留路径');
  });

  it('子任务保存后仍保留拓扑，整体摘要和展开状态重启恢复，整树完成才前插归档', async () => {
    const original = '- [ ] 父\n  - [ ] 甲\n    甲正文\n  - [ ] 乙\n    乙正文\n\n# 归档\n\n- [x] 旧归档\n';
    await start([original]);
    const completeChild = () => (documentInput().querySelectorAll<HTMLButtonElement>('[role="checkbox"][aria-checked="false"]')[1]).click();
    completeChild(); await tick();
    const first = '- [ ] 父\n  - [ ] 乙\n    乙正文\n  - [x] 甲\n    甲正文\n\n# 归档\n\n- [x] 旧归档\n';
    await savedText(firstTopic, first);
    expect(documentInput().textContent).toMatch(/已完成\s*1\s*项/);
    expect(documentInput().textContent).not.toContain('甲');
    completeChild(); await tick();
    const completedChildren = '- [ ] 父\n  - [x] 乙\n    乙正文\n  - [x] 甲\n    甲正文\n\n# 归档\n\n- [x] 旧归档\n';
    await savedText(firstTopic, completedChildren);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id].folded).toHaveLength(0));
    expect((await topicStore.read(firstTopic.id)).text).toBe(completedChildren);
    await remount();
    expect((await topicStore.read(firstTopic.id)).text).toBe(completedChildren);
    expect(documentInput().textContent).toMatch(/已完成\s*2\s*项/);
    expect(documentInput().textContent).not.toContain('甲');
    expect(documentInput().textContent).not.toContain('乙');
    expect(documentInput().textContent).not.toContain('甲正文');
    expect(documentInput().textContent).not.toContain('乙正文');
    expect(button(/已完成\s*2\s*项/).getAttribute('aria-expanded')).toBe('false');
    await new Promise(resolve => setTimeout(resolve, 350));
    button(/已完成\s*2\s*项/).click(); await tick();
    expect(button(/已完成\s*2\s*项/).getAttribute('aria-expanded')).toBe('true');
    expect(documentInput().textContent).toContain('甲正文');
    expect(documentInput().textContent).toContain('乙正文');
    expect(documentInput().textContent!.indexOf('乙')).toBeLessThan(documentInput().textContent!.indexOf('甲'));
    expect(documentInput().querySelectorAll('[role="checkbox"][aria-checked="true"]')).toHaveLength(2);
    await vi.waitFor(async () => expect((await files.loadConfig())?.projectViews[firstTopic.id].expandedCompletedGroups).toHaveLength(1));
    await remount();
    expect(documentInput().textContent).toContain('甲正文');
    expect(documentInput().textContent).toContain('乙正文');
    button('完成任务').click(); await tick();
    await vi.waitFor(async () => {
      const text = (await topicStore.read(firstTopic.id)).text;
      expect(text.indexOf('# 归档')).toBeLessThan(text.indexOf('- [x] 父'));
      expect(text.indexOf('- [x] 父')).toBeLessThan(text.indexOf('旧归档'));
      expect(text).toContain('- [x] 父\n  - [x] 乙\n    乙正文\n  - [x] 甲\n    甲正文\n');
    });
    button(/^归档/).click(); await tick();
    expect(documentInput().textContent).toContain('父');
    expect(documentInput().textContent).toContain('甲正文');
  });

  it('打开旧布局和载入外部修改后，经保存器写回文末归档分区', async () => {
    await start(['- [x] 历史完成\n- [ ] 保留待办\n']);
    const normalized = '- [ ] 保留待办\n\n# 归档\n\n- [x] 历史完成\n';
    await savedText(firstTopic, normalized);
    const baseline = await topicStore.read(firstTopic.id);
    const external = '- [x] 外部完成\n- [ ] 新待办\n';
    await topicStore.save({
      id: firstTopic.id,
      expectedRevision: baseline.revision,
      operationId: crypto.randomUUID(),
      text: external,
      anchors: createTaskAnchors(parseDocument(external)),
    });
    window.dispatchEvent(new Event('focus'));
    await savedText(firstTopic, '- [ ] 新待办\n\n# 归档\n\n- [x] 外部完成\n');
    expect(documentInput().textContent).toContain('新待办');
  });

  it('从源码主题首次切入其他主题，归档整理仍经保存器落盘', async () => {
    await start(['- [ ] 源码主题\n', '- [x] 已完成\n- [ ] 待处理\n']);
    button('查看源码').click(); await tick();
    await switchTopic(secondTopic);
    await savedText(secondTopic, '- [ ] 待处理\n\n# 归档\n\n- [x] 已完成\n');
  });

  it('从归档视图搜索待办，定位后输入仍落在正文原文', async () => {
    const source = '- [ ] 定位待办\n\n# 归档\n\n- [x] 完成任务\n';
    await start([source]);
    button(/^归档/).click(); await tick();
    button(/^搜索/).click(); await tick();
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索所有主题"]')!;
    search.value = '定位待办'; search.dispatchEvent(new Event('input', { bubbles: true }));
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('定位待办'));
    button(/待办.*定位待办/).click(); await tick();
    await vi.waitFor(() => expect(button(/^正文/).classList.contains('tab-active')).toBe(true));
    await paste('定位证据\n'); await shortcut('s');
    await savedText(firstTopic, `定位证据\n${source}`);
  });

  it('保存前切换主题不丢草稿，撤销只影响当前主题', async () => {
    const first = '# 甲清单\n\n- [ ] 甲原始任务\n';
    const second = '# 乙清单\n\n- [ ] 乙原始任务\n';
    await start([first, second]);
    await insertTask(); await paste('甲的未保存草稿');
    await switchTopic(secondTopic);
    expect(documentInput().textContent).toContain('乙原始任务');
    expect(documentInput().textContent).not.toContain('甲的未保存草稿');
    await insertTask(); await paste('乙的未保存草稿');
    await shortcut('z');
    expect(documentInput().textContent).not.toContain('乙的未保存草稿');
    await shortcut('s');
    await savedText(secondTopic, '# 乙清单\n- [ ] \n\n- [ ] 乙原始任务\n');

    await switchTopic(firstTopic);
    expect(documentInput().textContent).toContain('甲的未保存草稿');
    await shortcut('z'); await shortcut('s');
    await savedText(firstTopic, '# 甲清单\n- [ ] \n\n- [ ] 甲原始任务\n');
    expect((await topicStore.read(secondTopic.id)).text).toBe('# 乙清单\n- [ ] \n\n- [ ] 乙原始任务\n');
    await switchTopic(secondTopic);
    expect(documentInput().textContent).toContain('乙原始任务');
    expect(documentInput().textContent).not.toContain('甲原始任务');
  });

  it('跨主题搜索定位可展开已持久化折叠，搜索默认排除归档', async () => {
    const first = '# 甲清单\n\n- [ ] 甲任务\n';
    const second = '# 乙章节\n\n- [ ] 父任务\n  - [ ] 独特检索目标\n- [x] 独特归档目标\n';
    const folded = 'item:- [ ] 父任务\n  - [ ] 独特检索目标';
    await start([first, second], { [secondTopic.id]: { mode: 'todo', cursor: 0, scrollTop: 0, folded: [folded] } });
    button(/^搜索/).click(); await tick();
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索所有主题"]')!;
    search.value = '独特'; search.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('独特检索目标'));
    expect(document.querySelector('.search-results')?.textContent).not.toContain('独特归档目标');
    button(/待办.*独特检索目标/).click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    expect(documentInput().textContent).toContain('独特检索目标');
    expect(document.querySelector('[aria-label="折叠条目"][aria-expanded="true"]')).not.toBeNull();
    expect(document.activeElement).toBe(documentInput());

    button(/^搜索/).click(); await tick();
    const include = [...document.querySelectorAll('label')].find(label => label.textContent?.includes('包含归档'))?.querySelector<HTMLInputElement>('input');
    expect(include).toBeDefined(); include!.click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('独特归档目标'));
    button(/已完成.*独特归档目标/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('[role="checkbox"][aria-checked="true"]')).not.toBeNull());
    expect(documentInput().getAttribute('contenteditable')).toBe('false');
    expect(documentInput().textContent).toContain('独特归档目标');
  });
});


describe('主题操作失败与聚合视图边界', () => {
  it('无可用服务时委托列表仍常驻并显示服务空状态', async () => {
    await start(['一条本机记录']);
    button('委托列表').click(); await tick();
    expect(document.querySelector('.main-pane .assignments')?.textContent).toContain('暂无可用服务');
    expect(button('委托列表').getAttribute('aria-current')).toBe('page');
  });

  it.each([false, true])('Android 原生端口删除主题，失败时保留主题和正文，成功时清理主题与恢复草稿（失败=%s）', async fail => {
    desktopBoundary.enabled = true;
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android');
    await start(['甲正文', '乙正文']);
    await files.saveRecovery({ path: topicRecoveryPath(firstTopic.id), text: '草稿', baseRevision: '1', savedAt: 1 });
    if (fail) {
      desktopBoundary.invoke.mockImplementation((...args: unknown[]) => {
        if (args[0] === 'delete_topic') return Promise.reject({ code: 'TOPIC_IO', message: '数据库删除失败' });
        return dispatchNativeInvoke(String(args[0]), args[1] as Record<string, unknown> | undefined);
      });
    }
    button('更多操作').click(); await tick(); button('删除主题').click(); await tick();
    expect(document.querySelector('.modal')?.textContent).toContain('将从本机主题库永久删除该主题及其编辑记录');
    button('删除主题').click();
    if (fail) {
      await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('数据库删除失败'));
      expect(document.querySelector('.modal')?.textContent).toContain('删除「甲主题」主题？');
      expect(document.querySelector('.modal')?.textContent).not.toContain('数据库删除失败');
      expect((await topicStore.read(firstTopic.id)).text).toBe('甲正文');
    } else {
      await vi.waitFor(async () => expect((await topicStore.list()).some(topic => topic.id === firstTopic.id)).toBe(false));
      expect(await files.loadRecovery(topicRecoveryPath(firstTopic.id))).toBeNull();
    }
    expect((await topicStore.read(secondTopic.id)).text).toBe('乙正文');
  });

  it('恢复数据与正文无法保存时，删除主题仍保留唯一内存草稿', async () => {
    const original = '# 甲清单\n\n- [ ] 原始任务\n';
    await start([original]);
    vi.spyOn(BrowserFilePort.prototype, 'saveRecovery').mockRejectedValue(new Error('FILE_PERMISSION: 恢复目录不可写'));
    await insertTask(); await paste('只能保存在内存中的草稿');
    button('更多操作').click(); await tick(); button('删除主题').click(); await tick();
    button('删除主题').click();
    await new Promise(resolve => setTimeout(resolve, 0)); await tick();
    expect(documentInput().textContent).toContain('只能保存在内存中的草稿');
    expect(document.querySelector(`.project-list button[data-topic-id="${firstTopic.id}"]`)).not.toBeNull();
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
  });

  it('全部待办的菜单不提供针对隐藏主题的编辑操作', async () => {
    const original = '# 甲清单\n\n- [ ] 原始任务\n';
    await start([original]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate h1')?.textContent).toContain('全部待办'));
    button('更多操作').click(); await tick();
    const actions = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent?.trim());
    expect(actions).not.toContain('新增任务');
    expect(actions).not.toContain('插入画布');
    expect((await topicStore.read(firstTopic.id)).text).toBe(original);
  });

  it('更多菜单只提供文档与主题操作，不重复列表项自身的折叠和排序入口，也不暴露旧版文件同步', async () => {
    await start(['# 甲清单\n\n- [ ] 原始任务\n']);
    button('更多操作').click(); await tick();
    const actions = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent ?? '');
    expect(actions.some(text => text.includes('新增任务'))).toBe(true);
    expect(actions).not.toContain('新建主题');
    expect(actions).not.toContain('设置');
    expect(actions.at(-1)).toBe('删除主题');
    expect(document.querySelector('[data-more-menu] button:last-child')?.previousElementSibling?.tagName).toBe('HR');
    for (const item of ['完成整组任务', '折叠 / 展开当前项', '同级上移', '同级下移', '设备同步']) expect(actions.some(text => text.includes(item))).toBe(false);
    button('更多操作').click(); await tick();
    button('收起主题导航').click(); await tick();
    button('更多操作').click(); await tick();
    const collapsed = [...document.querySelectorAll('[role="menuitem"]')].map(item => item.textContent);
    expect(collapsed).toEqual(expect.arrayContaining(['新建主题', '设置']));
  });

  it('较早打开请求失败时，不覆盖后来已选中的主题', async () => {
    await start(['# 甲清单\n\n- [ ] 当前保留任务\n', '# 乙清单\n\n- [ ] 延迟读取任务\n']);
    const read = BrowserTopicPort.prototype.read;
    let rejectEarlier!: (reason: Error) => void;
    vi.spyOn(BrowserTopicPort.prototype, 'read').mockImplementation(function (this: BrowserTopicPort, id: string) {
      if (id === secondTopic.id) return new Promise((_resolve, reject) => { rejectEarlier = reject; });
      return read.call(this, id);
    });
    const pending = document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${secondTopic.id}"]`)!;
    pending.click(); await tick();
    await switchTopic(firstTopic);
    rejectEarlier(new Error('TOPIC_NOT_FOUND: 过期的主题读取失败'));
    await new Promise(resolve => setTimeout(resolve, 0)); await tick();
    expect(crumbName()).toBe(firstTopic.name);
    expect(documentInput().textContent).toContain('当前保留任务');
    expect(document.querySelector('[role="alert"]')).toBeNull();
  });
});

describe('跨主题反馈和搜索范围', () => {
  it('旧主题的完成反馈不能撤销当前主题自己的编辑', async () => {
    const first = '# 甲清单\n\n- [ ] 完成甲任务\n';
    const second = '# 乙清单\n\n- [ ] 保留乙任务\n';
    await start([first, second]);
    await switchTopic(secondTopic);
    await insertTask(); await paste('乙主题必须保留的编辑');
    await shortcut('s');
    const savedSecond = '# 乙清单\n- [ ] 乙主题必须保留的编辑\n\n- [ ] 保留乙任务\n';
    await savedText(secondTopic, savedSecond);
    await switchTopic(firstTopic);
    button('完成任务').click(); await tick();
    await switchTopic(secondTopic);
    const undo = [...document.querySelectorAll<HTMLButtonElement>('.toast button')].find(candidate => candidate.textContent?.trim() === '撤销');
    undo?.click(); await tick(); await shortcut('s');
    await new Promise(resolve => setTimeout(resolve, 0));
    expect((await topicStore.read(secondTopic.id)).text).toBe(savedSecond);
  });

  it('在全部待办中打开全局搜索时，包含归档仍可检索已完成任务', async () => {
    await start(['# 甲清单\n\n- [ ] 普通待办\n- [x] 聚合页归档目标\n']);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate h1')?.textContent).toContain('全部待办'));
    button(/^搜索/).click(); await tick();
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索所有主题"]')!;
    search.value = '聚合页归档目标'; search.dispatchEvent(new Event('input', { bubbles: true }));
    const include = [...document.querySelectorAll('label')].find(label => label.textContent?.includes('包含归档'))!.querySelector<HTMLInputElement>('input')!;
    include.click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('聚合页归档目标'), { timeout: 3000 });
  });
});


describe('完整搜索结果、恢复草稿、冲突和退出保存', () => {
  it('损坏配置不会因初始化失败而被默认配置覆盖', async () => {
    const raw = '{ this is invalid config'; localStorage.setItem('taskrail:config', raw);
    const writes = vi.spyOn(BrowserFilePort.prototype, 'saveConfig');
    mounted = mount(App, { target: container }); await tick();
    await vi.waitFor(() => expect(document.querySelector('[role="alert"]')).not.toBeNull());
    await new Promise(resolve => setTimeout(resolve, 350));
    expect(writes).not.toHaveBeenCalled(); expect(localStorage.getItem('taskrail:config')).toBe(raw);
  });

  it('损坏恢复数据不会阻止完好的主题打开，并保留独立提示', async () => {
    vi.spyOn(BrowserFilePort.prototype, 'loadRecovery').mockRejectedValue(new Error('RECOVERY_INVALID: 原恢复文件已保留备份'));
    await start(['# 完好主题\n\n- [ ] 仍然可以查看\n']);
    expect(documentInput().textContent).toContain('仍然可以查看');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('RECOVERY_INVALID');
    await shortcut('s');
    expect(document.querySelector('[role="alert"]')?.textContent).toContain('RECOVERY_INVALID');
  });

  it.each(['暂不恢复', '点击外部'])('%s后正常保存和重新打开仍可找到草稿', async dismissal => {
    await start(['# 原主题\n\n- [ ] 主题库内容\n']);
    const disk = await topicStore.read(firstTopic.id);
    const draftPath = topicRecoveryPath(firstTopic.id);
    const draft = { path: draftPath, text: '# 未保存的恢复内容\n', anchors: [], baseRevision: String(disk.revision), savedAt: Date.now() };
    await files.saveRecovery(draft); await remount();
    expect(document.querySelector('[role="dialog"]')).not.toBeNull();
    if (dismissal === '暂不恢复') button('暂不恢复').click();
    else pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!);
    await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    await shortcut('s');
    expect((await files.loadRecovery(draftPath))?.text).toBe(draft.text);
    await remount();
    expect(document.querySelector('[role="dialog"]')?.textContent).toContain('未写入主题库的草稿');
  });

  it('旧布局存在待确认草稿时，不自动整理覆盖恢复文件', async () => {
    const source = '- [x] 尚未分区的完成任务\n- [ ] 待办\n';
    await topicStore.create({ id: firstTopic.id, name: firstTopic.name, text: source, anchors: createTaskAnchors(parseDocument(source)) });
    const disk = await topicStore.read(firstTopic.id);
    const draftPath = topicRecoveryPath(firstTopic.id);
    const draft = { path: draftPath, text: '- [ ] 唯一恢复内容\n', anchors: createTaskAnchors(parseDocument('- [ ] 唯一恢复内容\n')), baseRevision: String(disk.revision), savedAt: Date.now() };
    await files.saveRecovery(draft);
    await files.saveConfig({ projects: [], activeProjectId: null, activeTopicId: firstTopic.id, preferences: { ...defaultPreferences }, projectViews: {} });
    await remount();
    button('暂不恢复').click(); await tick(); await shortcut('s');
    expect((await topicStore.read(firstTopic.id)).text).toBe(source);
    expect((await files.loadRecovery(draftPath))?.text).toBe(draft.text);
  });

  it('恢复草稿可承载仅待办身份变更并完整恢复原待办 UUID', async () => {
    const text = '- [ ] 同名任务\n- [ ] 同名任务\n';
    const baseAnchors = createTaskAnchors(parseDocument(text));
    await topicStore.create({ id: firstTopic.id, name: firstTopic.name, text, anchors: baseAnchors });
    const swappedAnchors = [
      { ...baseAnchors[0], id: baseAnchors[1].id },
      { ...baseAnchors[1], id: baseAnchors[0].id },
    ];
    const draftPath = topicRecoveryPath(firstTopic.id);
    await files.saveRecovery({ path: draftPath, text, anchors: swappedAnchors, baseRevision: '1', savedAt: Date.now() });
    await files.saveConfig({ projects: [], activeProjectId: null, activeTopicId: firstTopic.id, preferences: { ...defaultPreferences }, projectViews: {} });
    await remount();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')?.textContent).toContain('未写入主题库的草稿'));
    button('恢复草稿继续编辑').click(); await tick();
    await shortcut('s');
    await vi.waitFor(async () => {
      const saved = await topicStore.read(firstTopic.id);
      expect(saved.revision).toBe(2);
      expect(saved.anchors.map(anchor => anchor.id)).toEqual([baseAnchors[1].id, baseAnchors[0].id]);
    });
  });

  it('选用最新版本后切换主题及源码视图，仍保留被替换的恢复草稿', async () => {
    await start(['- [ ] 原始任务\n', '- [ ] 第二主题\n']);
    await paste('本地草稿\n');
    const baseline = await topicStore.read(firstTopic.id);
    const external = '- [x] 外部完成\n- [ ] 外部待办\n';
    await topicStore.save({
      id: firstTopic.id,
      expectedRevision: baseline.revision,
      operationId: crypto.randomUUID(),
      text: external,
      anchors: createTaskAnchors(parseDocument(external)),
    });
    window.dispatchEvent(new Event('focus'));
    await vi.waitFor(() => expect(document.querySelector('.conflict-banner')).not.toBeNull());
    button('比较并处理').click(); await tick();
    pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('.conflict-banner')).not.toBeNull();
    expect(documentInput().textContent).toContain('本地草稿');
    expect((await topicStore.read(firstTopic.id)).text).toBe(external);
    button('比较并处理').click(); await tick();
    button('选用最新版本').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('[role="dialog"]')).toBeNull());
    const draftPath = topicRecoveryPath(firstTopic.id);
    const recoveryText = (await files.loadRecovery(draftPath))?.text;
    expect(recoveryText).toContain('本地草稿');
    await switchTopic(secondTopic); await switchTopic(firstTopic);
    button('查看源码').click(); await tick();
    button(/^正文/).click(); await tick(); await shortcut('s');
    expect((await topicStore.read(firstTopic.id)).text).toBe(external);
    expect((await files.loadRecovery(draftPath))?.text).toBe(recoveryText);
  });

  it('超过一百条同类搜索结果可继续加载并定位到末项原文', async () => {
    const original = '# 大清单\n\n' + Array.from({ length: 105 }, (_, index) => `- [ ] 同类检索任务 ${index+1}\n`).join('');
    await start([original]);
    button(/^搜索/).click(); await tick();
    const search = document.querySelector<HTMLInputElement>('[aria-label="搜索所有主题"]')!;
    search.value = '同类检索任务'; search.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.search-result')).toHaveLength(100));
    expect(document.querySelector('.search-results')?.textContent).not.toContain('同类检索任务 105');
    button(/显示更多/).click(); await tick();
    expect(document.querySelectorAll('.search-result')).toHaveLength(105);
    button(/待办.*同类检索任务 105/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('[aria-label="跨主题搜索"]')).toBeNull());
    await paste('定位证据\n'); await shortcut('s');
    const target = original.indexOf('- [ ] 同类检索任务 105');
    await savedText(firstTopic, original.slice(0, target) + '定位证据\n' + original.slice(target));
  });

  it('正文保存成功但配置保存失败时阻止桌面窗口退出，重试成功才销毁', async () => {
    desktopBoundary.enabled = true;
    await start(['# 甲清单\n\n- [ ] 保留主题\n']);
    await vi.waitFor(() => expect(desktopBoundary.close).not.toBeNull());
    const saveConfig = vi.spyOn(BrowserFilePort.prototype, 'saveConfig').mockRejectedValue(new Error('FILE_PERMISSION: 配置目录不可写'));
    const preventDefault = vi.fn();
    await desktopBoundary.close!({ preventDefault }); await tick();
    expect(preventDefault).toHaveBeenCalled();
    expect(desktopBoundary.destroy).not.toHaveBeenCalled();
    expect(documentInput().textContent).toContain('保留主题');
    saveConfig.mockRestore();
    await desktopBoundary.close!({ preventDefault });
    expect(desktopBoundary.destroy).toHaveBeenCalledTimes(1);
  });
});


describe('主界面任务讨论与委托', () => {
  const profile = { id: 'local', name: '本机用户', kind: 'user', avatar: null };
  const agent = { id: 'agent', name: '小墨', kind: 'agent', avatar: null };
  const guest = { id: 'guest', name: '小栗', kind: 'agent', avatar: null };
  const actions: { action: string; params: Record<string, unknown> }[] = [];
  const comments: Record<string, unknown>[] = [];
  let assignment: Record<string, unknown> | null;
  let notices: (Record<string, unknown> & { id: number })[];
  let available: boolean;
  let role: 'owner' | 'editor' | 'commenter';
  const invited = new Map<string, Set<string>>();

  beforeEach(() => {
    desktopBoundary.enabled = true;
    actions.length = 0;
    comments.length = 0;
    assignment = null;
    notices = [];
    available = true;
    role = 'owner';
    invited.clear();
    desktopBoundary.invoke.mockImplementation(async (command, payload) => {
      const args = payload as Record<string, unknown>;
      if (command !== 'topic_rpc') return dispatchNativeInvoke(String(command), args);
      expect(args.remote).toBeNull();
      const { action, params } = args.request as { action: string; params: Record<string, unknown> };
      actions.push({ action, params });
      if (action === 'task_activity') {
        const doc = await topicStore.read(String(params.topic));
        return doc.anchors.map(anchor => ({ task: anchor.id, commentCount: comments.length,
          assignment: assignment?.task === anchor.id ? assignment : null }));
      }
      if (action === 'role') return role;
      if (action === 'agents') return available ? [{ profile: agent, hasValidCredential: true, rights: { canUse: true, canManage: false } }] : [];
      if (action === 'members') return [{ profile, role }, ...(assignment ? [{ profile: agent, role: 'viewer' }] : [])];
      if (action === 'assignments') return assignment ? [assignment] : [];
      if (action === 'comments') return [...comments];
      if (action === 'discussion_agents') {
        const active = assignment?.task === params.task && assignment?.state === 'delivered' ? [agent.id] : [];
        const participants = [agent, guest].filter(person =>
          active.includes(person.id) || invited.get(String(params.task))?.has(person.id));
        return { participants, active, candidates: available && !assignment ? [agent, guest].filter(person => !participants.includes(person)) : [] };
      }
      if (action === 'remove_discussion_agent') {
        invited.get(String(params.task))?.delete(String(params.agent));
        return null;
      }
      if (action === 'like_comment') {
        const index = comments.findIndex(item => item.id === params.id);
        comments[index] = { ...comments[index], liked: params.liked, likes: params.liked ? 1 : 0 };
        return null;
      }
      if (action === 'edit_comment') {
        const index = comments.findIndex(item => item.id === params.id);
        const previous = comments[index];
        rememberInvites(previous.task, (params.mentions as string[]).filter(id => !(previous.mentions as string[]).includes(id)));
        comments[index] = { ...previous, ...params };
        return comments[index];
      }
      if (action === 'post_comment') {
        const comment = { ...params, id: 'reply', rootId: 'reply', author: profile, likes: 0, createdAt: Date.now(), updatedAt: Date.now() };
        rememberInvites(params.task, params.mentions as string[]);
        comments.push(comment);
        return comment;
      }
      if (action === 'delegate') {
        assignment = { ...params, id: 'delegation', agent, state: 'pending', delegator: profile, updatedAt: Date.now() };
        return assignment;
      }
      if (action === 'accept') {
        const doc = await topicStore.read(firstTopic.id);
        await topicStore.save({ ...doc, expectedRevision: doc.revision, operationId: crypto.randomUUID(), text: doc.text.replace('[ ]', '[x]') });
        assignment = null;
        return { id: params.id, state: 'completed' };
      }
      if (action === 'inbox') {
        const pending = notices.filter(item => item.id > Number(params.after ?? 0));
        if (params.newestFirst) pending.reverse();
        return pending.slice(0, Number(params.limit ?? 50));
      }
      if (action === 'ack') {
        notices = notices.filter(item => item.id > Number(params.through));
        return null;
      }
      return dispatchNativeInvoke(String(command), args);
    });
  });

  function rememberInvites(task: unknown, mentions: string[]) {
    if (role === 'commenter' || assignment) return;
    const ids = invited.get(String(task)) ?? new Set<string>();
    for (const id of mentions) ids.add(id);
    invited.set(String(task), ids);
  }

  async function openTaskDiscussion() {
    await vi.waitFor(() => expect(document.querySelector('.cm-line[data-task-id]')).not.toBeNull());
    document.querySelector('.fm-task-checkbox')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    button('评论').click();
    const selector = '.fm-task-comments textarea';
    await vi.waitFor(() => expect(document.querySelector(selector)).not.toBeNull());
    return document.querySelector<HTMLTextAreaElement>(selector)!;
  }

  it('新手引导直达讨论与委托，按实际操作完成并永久移除入口', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    const invoke = desktopBoundary.invoke.getMockImplementation()!;
    desktopBoundary.invoke.mockImplementation(async (command, args) => {
      if (command === 'cli_status') return { installation: 'ok', pathStatus: 'ok' };
      if (command === 'agent_skill') return { locations: [{ status: 'current' }] };
      return invoke(command, args);
    });
    await start(['- [ ] 讨论任务']);
    const step = (number: number) => document.querySelectorAll<HTMLButtonElement>('.guide .step')[number - 1];
    button(/^新手引导/).click();
    await vi.waitFor(() => expect(document.querySelector('.guide .count')?.textContent).toBe('3/6'));
    step(1).click();
    await vi.waitFor(() => expect(document.activeElement?.matches('.fm-task-comments textarea')).toBe(true));
    expect(step(1).classList.contains('done')).toBe(false);
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 40));
    step(5).click();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-comments [role=option]')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('.fm-task-comments [role=option]')!.click();
    await tick();
    expect(step(5).classList.contains('done')).toBe(false);
    button('发送').click();
    await vi.waitFor(() => expect(document.querySelector('.guide .count')?.textContent).toBe('5/6'));
    bounds.mockRestore();
    step(6).click();
    await vi.waitFor(() => expect(document.querySelector('.fm-delegation-menu [data-agent]')).not.toBeNull());
    const trigger = document.querySelector<HTMLButtonElement>('[data-submenu="delegate"]')!;
    const menu = trigger.closest('.fm-context-menu')!;
    expect(menu.textContent).toContain('评论');
    expect(menu.querySelector('[data-submenu="insert"]')).not.toBeNull();
    expect(trigger.getAttribute('aria-expanded')).toBe('true');
    document.activeElement!.dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true }));
    expect(document.activeElement).toBe(trigger);
    expect(trigger.getAttribute('aria-expanded')).toBe('false');
    trigger.click();
    expect(assignment).toBeNull();
    document.querySelector<HTMLButtonElement>('.fm-delegation-menu [data-agent]')!.click();
    await vi.waitFor(() => expect(document.querySelector('.guide')).toBeNull());
    await vi.waitFor(async () => expect((await files.loadConfig())?.onboarding?.completed).toHaveLength(6));
    await remount();
    expect(document.querySelector('.guide')).toBeNull();
  });

  it('待办委托子菜单在 Agent 名称旁显示头像', async () => {
    await start(['- [ ] 处理内容']);
    await vi.waitFor(() => expect(document.querySelector('.cm-line[data-task-id]')).not.toBeNull());
    document.querySelector('.fm-task-checkbox')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    document.querySelector<HTMLButtonElement>('[data-submenu="delegate"]')!.click();
    const item = document.querySelector('.fm-delegation-menu [data-agent="agent"]');
    expect(item?.querySelector('[aria-hidden="true"]')?.textContent).toBe('小');
    expect(item?.textContent).toContain('小墨');
  });

  it('输入提及后从头像菜单确认身份，编辑时保留所选位置', async () => {
    await start(['- [ ] 讨论任务']);
    const task = (await topicStore.read(firstTopic.id)).anchors[0].id;
    assignment = { id: 'delivered', topic: firstTopic.id, task, agent, delegator: profile, state: 'delivered' };
    await remount();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-activity')?.textContent).toContain('小墨'));
    document.querySelector('.fm-task-checkbox')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    button('评论').click();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-comments textarea')).not.toBeNull());
    const input = document.querySelector<HTMLTextAreaElement>('.fm-task-comments textarea')!;
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 40));
    input.value = '@小墨 @小';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    const menu = input.form!.querySelector('[role=listbox]')!;
    expect(menu.querySelectorAll('[role=option]')).toHaveLength(1);
    expect(menu.querySelector('[role=option] [aria-hidden=true]')?.textContent).toBe('小');
    const participants = document.querySelector('[aria-label="参与讨论的 Agent"]')!;
    expect(participants.querySelectorAll('li')).toHaveLength(1);
    expect(participants.querySelector('button')).toBeNull();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'Enter', bubbles: true }));
    await tick();
    bounds.mockRestore();
    expect(input.value).toBe('@小墨 @小墨 ');
    input.form!.requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.detail-comment-body mark')?.textContent).toBe('@小墨'));
    const mention = { id: agent.id, start: 4, text: '@小墨' };
    expect(comments[0].mentionSpans).toEqual([mention]);
    expect(comments[0].mentions).toEqual([agent.id]);
    button('编辑').click();
    await tick();
    const edit = document.querySelector<HTMLTextAreaElement>('.detail-comment-item textarea')!;
    expect(edit.form!.querySelector('mark')?.textContent).toBe('@小墨');
    edit.value += '补充';
    edit.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    edit.form!.requestSubmit();
    await vi.waitFor(() => expect(actions.find(item => item.action === 'edit_comment')?.params)
      .toEqual({ id: 'reply', body: '@小墨 @小墨 补充', mentions: [agent.id], mentionSpans: [mention] }));
  });

  it('评论按整楼热度或主评论时间倒序排列，切换与点赞刷新保留回复顺序和草稿', async () => {
    await start(['- [ ] 讨论任务']);
    const task = (await topicStore.read(firstTopic.id)).anchors[0].id;
    function add(id: string, likes: number, rootId = id, liked = false) {
      const createdAt = comments.length + 1;
      comments.push({
        id, rootId, replyTo: id === rootId ? null : rootId, task, topic: firstTopic.id,
        author: profile, body: id, mentions: [], likes, liked, createdAt, updatedAt: createdAt,
      });
    }
    add('old', 0);
    add('middle', 2);
    add('recent', 2);
    add('latest', 0);
    add('first', 1, 'old', true);
    add('second', 0, 'old');
    await openTaskDiscussion();
    const order = () => [...document.querySelectorAll<HTMLElement>('[data-comment-id]')]
      .map(entry => entry.dataset.commentId);
    expect(order()).toEqual(['old', 'first', 'second', 'recent', 'middle', 'latest']);
    button('回复').click();
    await tick();
    const draft = document.querySelector<HTMLTextAreaElement>('[data-comment-id="old"] textarea')!;
    draft.value = '未发送';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    button('最新').click();
    await tick();
    expect(order()).toEqual(['latest', 'recent', 'middle', 'old', 'first', 'second']);
    button('赞 1').click();
    await vi.waitFor(() => expect(findButton('赞 1')).toBeUndefined());
    expect(button('最新').getAttribute('aria-pressed')).toBe('true');
    expect(order()).toEqual(['latest', 'recent', 'middle', 'old', 'first', 'second']);
    button('最热').click();
    await tick();
    expect(order()).toEqual(['recent', 'middle', 'old', 'first', 'second', 'latest']);
    expect(document.querySelector<HTMLTextAreaElement>('[data-comment-id="old"] textarea')?.value).toBe('未发送');
  });

  it('未委托时可在评论与编辑中邀请 Agent，移除后刷新参与者和候选名单', async () => {
    await start(['- [ ] 讨论任务']);
    const topic = firstTopic.id;
    const task = (await topicStore.read(topic)).anchors[0].id;
    const input = await openTaskDiscussion();
    const state = () => [...document.querySelectorAll('[aria-label="参与讨论的 Agent"] li span[title]')]
      .map(item => item.textContent);
    const enter = (element: HTMLTextAreaElement, value: string) => {
      element.value = value;
      element.dispatchEvent(new Event('input', { bubbles: true }));
    };
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 40));
    try {
      expect(state()).toEqual([]);
      enter(input, '@小墨');
      await tick();
      const candidate = input.form!.querySelector<HTMLButtonElement>('[role=option]')!;
      expect(candidate.textContent).toContain('邀请');
      candidate.click();
      await tick();
      expect(state()).toEqual([]);
      input.form!.requestSubmit();
      await vi.waitFor(() => expect(state()).toEqual([agent.name]));
      expect(comments[0].mentions).toEqual([agent.id]);

      button('编辑').click();
      await tick();
      const edit = document.querySelector<HTMLTextAreaElement>('.detail-comment-item textarea')!;
      enter(edit, edit.value + '@小栗');
      await tick();
      const next = edit.form!.querySelector<HTMLButtonElement>('[role=option]')!;
      expect(next.textContent).toContain('邀请');
      next.click();
      await tick();
      edit.form!.requestSubmit();
      await vi.waitFor(() => expect(state()).toEqual([agent.name, guest.name]));
      expect(comments[0].mentions).toEqual([agent.id, guest.id]);

      enter(input, '保留草稿');
      button('移除 小墨').click();
      await vi.waitFor(() => expect(state()).toEqual([guest.name]));
      expect(input.value).toBe('保留草稿');
      expect(actions.filter(item => item.action === 'remove_discussion_agent'))
        .toEqual([{ action: 'remove_discussion_agent', params: { topic, task, agent: agent.id } }]);
      expect(actions.filter(item => item.action === 'discussion_agents').every(item => item.params.topic === topic && item.params.task === task)).toBe(true);
      enter(input, '@小墨');
      await tick();
      expect(input.form!.querySelector('[role=option]')?.textContent).toContain('邀请');
    } finally {
      bounds.mockRestore();
    }
  });

  it('评论者可提及已参与的 Agent，不能邀请或移除', async () => {
    role = 'commenter';
    await start(['- [ ] 讨论任务']);
    const task = (await topicStore.read(firstTopic.id)).anchors[0].id;
    invited.set(task, new Set([agent.id]));
    const input = await openTaskDiscussion();
    const participants = document.querySelector('[aria-label="参与讨论的 Agent"]')!;
    expect(participants.textContent).toContain(agent.name);
    expect(participants.querySelector('button')).toBeNull();
    const bounds = vi.spyOn(HTMLElement.prototype, 'getBoundingClientRect').mockReturnValue(new DOMRect(0, 0, 400, 40));
    try {
      button('提及').click();
      await tick();
      const options = input.form!.querySelectorAll<HTMLButtonElement>('[role=option]');
      expect(options).toHaveLength(1);
      expect(options[0].textContent).toContain(agent.name);
      expect(options[0].textContent).not.toContain('邀请');
      options[0].click();
      await tick();
      input.form!.requestSubmit();
      await vi.waitFor(() => expect(comments[0]?.mentions).toEqual([agent.id]));
    } finally {
      bounds.mockRestore();
    }
  });

  it('无 Agent 时仍能在原任务行评论，普通回复不会触发任何委托状态变化', async () => {
    available = false;
    await start(['- [ ] 讨论任务']);
    await vi.waitFor(() => expect(document.querySelector('.cm-line[data-task-id]')).not.toBeNull());
    document.querySelector('.fm-task-checkbox')!.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    await tick();
    expect(document.querySelector('.fm-context-menu')?.textContent).not.toContain('委托给');
    expect(document.querySelector('.all-nav + .assignment-nav')).toBe(button('委托列表'));
    button('评论').click();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-comments textarea')).not.toBeNull());
    const input = document.querySelector<HTMLTextAreaElement>('.fm-task-comments textarea')!;
    input.value = '谢谢';
    input.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    input.dispatchEvent(new KeyboardEvent('keydown', { key: 'n', ctrlKey: true, bubbles: true }));
    input.form!.requestSubmit();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-comment-count')?.textContent).toBe('1'));
    expect((await topicStore.read(firstTopic.id)).text).toBe('- [ ] 讨论任务');
    expect(actions.filter(item => ['delegate', 'accept', 'cancel', 'restore_todo', 'post_comment'].includes(item.action)))
      .toEqual([{ action: 'post_comment', params: { body: '谢谢', mentions: [], topic: firstTopic.id, task: (await topicStore.read(firstTopic.id)).anchors[0].id } }]);
    button('委托列表').click();
    await vi.waitFor(() => expect(document.querySelector('.assignments .assignment-empty')?.textContent).toBe('暂无委托'));
  });

  it('无可用 Agent 时仍能从常驻入口查看已结束的委托', async () => {
    available = false;
    await start(['- [ ] 已取消的任务']);
    const doc = await topicStore.read(firstTopic.id);
    assignment = {
      id: 'past', topic: doc.id, task: doc.anchors[0].id, agent, delegator: profile,
      state: 'cancelled', updatedAt: Date.now(),
    };
    await vi.waitFor(() => expect(document.querySelector('.cm-line[data-task-id]')).not.toBeNull());
    button('委托列表').click();
    await vi.waitFor(() => expect(document.querySelector('.assignments h2')?.textContent).toContain('已结束'));
    const ended = document.querySelector<HTMLButtonElement>('.assignments h2 button')!;
    expect(ended.getAttribute('aria-expanded')).toBe('false');
    expect(document.querySelector('.assignments .assignment-link')).toBeNull();
    ended.click();
    await tick();
    expect(document.querySelector('.assignments .assignment-link')?.textContent).toContain('已取消的任务');
    ended.click();
    await tick();
    expect(document.querySelector('.assignments .assignment-link')).toBeNull();
  });

  it('默认 Agent 快捷键先保存正文，再按稳定待办身份与已保存版本委托', async () => {
    await start(['- [ ] 处理内容']);
    await vi.waitFor(() => expect(document.querySelector('.cm-line[data-task-id]')).not.toBeNull());
    button('更多操作').click(); await tick();
    button('委托设置').click(); await tick();
    const select = document.querySelector<HTMLButtonElement>('#assignment-default')!;
    select.click(); await tick();
    const option = document.querySelector<HTMLButtonElement>('#assignment-default-listbox [data-value="agent"]')!;
    expect(option.querySelector('[aria-hidden="true"]')?.textContent).toBe('小');
    option.click(); await tick();
    expect(select.textContent).toContain('小墨');
    expect(document.querySelector('#assignment-executor .agent')?.textContent).toContain('小墨');
    expect(document.querySelector<HTMLButtonElement>('#assignment-reviewer-listbox [data-value="agent"]')?.disabled).toBe(true);
    const autoComplete = document.querySelector<HTMLInputElement>('.assignment-settings [role=switch]')!;
    expect(autoComplete.checked).toBe(false);
    autoComplete.click();
    await tick();
    expect(document.querySelector<HTMLButtonElement>('#assignment-reviewer')!.disabled).toBe(true);
    autoComplete.click();
    await tick();
    const path = document.querySelector<HTMLInputElement>('#assignment-path')!;
    desktopBoundary.openDialog.mockResolvedValueOnce('D:/project');
    button('浏览').click();
    await vi.waitFor(() => expect(path.value).toBe('D:/project'));
    expect(desktopBoundary.openDialog).toHaveBeenCalledWith({ directory: true, multiple: false });
    path.value = 'D:/project/src';
    path.dispatchEvent(new Event('input', { bubbles: true }));
    button('浏览').click();
    await tick();
    await vi.waitFor(() => expect(button('浏览').disabled).toBe(false));
    expect(path.value).toBe('D:/project/src');
    const submit = document.querySelector<HTMLButtonElement>('.assignment-settings button[type=submit]')!;
    submit.click();
    await vi.waitFor(() => expect(submit.disabled).toBe(true));
    button('关闭对话框').click(); await tick();
    const view = EditorView.findFromDOM(documentInput())!;
    view.dispatch({ changes: { from: view.state.doc.length, insert: '补充' }, selection: { anchor: 7 } });
    view.contentDOM.dispatchEvent(new KeyboardEvent('keydown', { bubbles: true, cancelable: true, key: 'd', ctrlKey: true, altKey: true }));
    await vi.waitFor(() => expect(actions.some(item => item.action === 'delegate')).toBe(true));
    const saved = await topicStore.read(firstTopic.id);
    expect(saved.text).toContain('补充');
    expect(actions.find(item => item.action === 'delegate')?.params).toEqual({
      agent: agent.id, topic: firstTopic.id, task: saved.anchors[0].id, expectedRevision: saved.revision,
      includeHistory: true, context: [], autoComplete: false, workDir: 'D:/project/src',
    });
    button('委托列表').click(); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(button('委托列表').getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('.main-pane .assignment-panel')).not.toBeNull();
    await vi.waitFor(() => expect(document.querySelector('.assignment-panel')?.textContent).toContain('小墨'));
    document.querySelector<HTMLButtonElement>('.assignments .assignment-link')!.click();
    await vi.waitFor(() => expect(document.querySelector('.editor-region.offscreen')).toBeNull());
    await vi.waitFor(() => expect(document.activeElement).toBe(documentInput()));
    expect(documentInput().textContent).toContain('补充');
    expect(actions.filter(item => item.action === 'delegate')).toHaveLength(1);
  });

  it('受托子树锁定后，全部待办不能绕过锁勾选其父项或子项', async () => {
    await start(['- [ ] 父\n  - [ ] 受托\n    - [ ] 子\n- [ ] 其他']);
    const doc = await topicStore.read(firstTopic.id);
    assignment = { id: 'running', topic: firstTopic.id, task: doc.anchors[1].id, agent, delegator: profile, state: 'running' };
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(button('完成任务：受托').disabled).toBe(true));
    expect(button('完成任务：父').disabled).toBe(true);
    expect(button('完成任务：子').disabled).toBe(true);
    expect(button('完成任务：其他').disabled).toBe(false);
  });

  it('交付验收发给准确的委托，重读正文并归档，任务身份保持不变', async () => {
    await start(['- [ ] 原任务']);
    const task = (await topicStore.read(firstTopic.id)).anchors[0].id;
    assignment = { id: 'delivered', topic: firstTopic.id, task, agent, delegator: profile, state: 'delivered' };
    await remount();
    await vi.waitFor(() => expect(document.querySelector('.fm-task-activity')?.textContent).toContain('小墨'));
    document.querySelector<HTMLButtonElement>('.fm-task-checkbox')!.click();
    await vi.waitFor(async () => expect((await topicStore.read(firstTopic.id)).text).toContain('# 归档'), { timeout: 4000 });
    expect(actions.filter(item => item.action === 'accept')).toEqual([{ action: 'accept', params: { id: 'delivered' } }]);
    expect((await topicStore.read(firstTopic.id)).anchors[0].id).toBe(task);
  });

  it('乱序标为已读与跳转成功的通知立即移除且重开不再显示', async () => {
    await start(['- [ ] 待办', '- [ ] 目标']);
    const task = (await topicStore.read(secondTopic.id)).anchors[0].id;
    const event = { topic: secondTopic.id, task, createdAt: Date.now(), comments: [] };
    notices = [
      { ...event, id: 3, kind: 'timeout' },
      { ...event, id: 7, kind: 'delivery' },
      { ...event, id: 9, kind: 'mention' },
    ];
    const rows = () => [...document.querySelectorAll('.notification .headline')].map(row => row.textContent?.trim());
    button('通知').click();
    await vi.waitFor(() => expect(rows()).toEqual(['委托已超时', '已交付，待验收', '提及了你']));
    document.querySelectorAll<HTMLButtonElement>('.notification .ack')[2].click();
    await tick();
    expect(rows()).toEqual(['委托已超时', '已交付，待验收']);
    document.querySelectorAll<HTMLButtonElement>('.notification .assignment-link')[1].click();
    await vi.waitFor(() => expect(document.querySelector('.inbox-modal')).toBeNull());
    expect(crumbName()).toBe(secondTopic.name);
    button('通知').click();
    await vi.waitFor(() => expect(rows()).toEqual(['委托已超时']));
    expect(actions.some(item => item.action === 'ack')).toBe(false);
    button('标为已读').click();
    await vi.waitFor(() => expect(document.querySelector('.assignment-empty')?.textContent).toBe('暂无通知'));
    expect(actions.filter(item => item.action === 'ack')).toEqual([{ action: 'ack', params: { through: 9 } }]);
  });

  it('全部已读跨页确认并保留刷新后到达的通知', async () => {
    await start(['- [ ] 待办']);
    const event = { kind: 'timeout', topic: firstTopic.id, task: 'task', createdAt: Date.now(), comments: [] };
    notices = Array.from({ length: 53 }, (_, index) => ({ ...event, id: 2 * (index + 1) }));
    button('通知').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.notification')).toHaveLength(50));
    document.querySelectorAll<HTMLButtonElement>('.notification .ack')[1].click();
    await tick();
    expect(actions.some(item => item.action === 'ack')).toBe(false);
    notices.push({ ...event, id: 109 });
    button('全部已读').click();
    await vi.waitFor(() => expect(document.querySelectorAll('.notification')).toHaveLength(1));
    expect(actions.filter(item => item.action === 'ack')).toEqual([{ action: 'ack', params: { through: 106 } }]);
    expect(notices.map(item => item.id)).toEqual([109]);
    button('全部已读').click();
    await vi.waitFor(() => expect(document.querySelector('.assignment-empty')?.textContent).toBe('暂无通知'));
    expect(document.querySelector('.ack-all')).toBeNull();
    expect(document.querySelector('.notification-button.unread')).toBeNull();
  });

  it('从通知切换到另一主题的同名待办，原位展开评论并确认已读', async () => {
    await start(['- [ ] 同名', '- [ ] 同名']);
    const task = (await topicStore.read(secondTopic.id)).anchors[0].id;
    const comment = { id: 'c1', rootId: 'c1', task, topic: secondTopic.id, author: profile, body: '通知内容', createdAt: Date.now(), likes: 0, mentions: [] };
    comments.push(comment);
    notices.push({ id: 7, kind: 'mention', topic: secondTopic.id, task, createdAt: Date.now(), comments: [comment], commentId: 'c1' });
    button('通知').click();
    await vi.waitFor(() => expect(document.querySelector('.notification .assignment-link')).not.toBeNull());
    document.querySelector<HTMLButtonElement>('.notification .assignment-link')!.click();
    await vi.waitFor(() => expect(document.querySelector(`.fm-task-comments[data-task-id="${task}"]`)?.textContent).toContain('通知内容'));
    expect(crumbName()).toBe(secondTopic.name);
    const target = document.querySelector('[data-comment-id="c1"]')!;
    await vi.waitFor(() => expect(target.querySelector('.highlighted')).not.toBeNull());
    const like = target.querySelector<HTMLButtonElement>('button[aria-pressed]')!;
    expect(like.getAttribute('aria-label')).toBe('赞');
    like.click();
    await vi.waitFor(() => expect(like.getAttribute('aria-pressed')).toBe('true'));
    expect(like.textContent?.trim()).toBe('1');
    like.click();
    await vi.waitFor(() => expect(like.getAttribute('aria-pressed')).toBe('false'));
    expect(actions.filter(item => item.action === 'ack')).toEqual([{ action: 'ack', params: { through: 7 } }]);
  });
});

describe('主界面多服务接线', () => {
  const profile = { id: 'local', name: '远端用户', kind: 'user', avatar: null };
  const url = 'https://service.example';
  const token = 'device-token';
  const remoteId = serviceScopeKey({ url }, profile.id);
  const secondUser = { ...profile, id: 'other-user', name: '同服务第二账户' };
  let remote: BrowserTopicPort;
  let role: string;
  let grantId: string;
  let delayRead: Promise<void> | undefined;
  let offline: boolean;
  let stored: ServiceConnection[];
  let registrationService: string;
  let registrationSettings: Set<string>;
  let finishConnection: Promise<void> | undefined;
  let saveVault: () => Promise<void>;
  let rejectRegistration: boolean;
  let rejectRegistrationRead: boolean;
  let agents: AgentGrant[];
  let localAgentReads: number;
  let loadingList: Promise<void> | undefined;
  let savedDirectory: ServiceDirectory | null;
  let topicScopes: Record<string, string>;
  let pull: ((value: unknown) => void) | undefined;
  const requests: string[] = [];

  beforeEach(async () => {
    desktopBoundary.enabled = true;
    requests.length = 0;
    role = 'owner';
    grantId = 'owner';
    delayRead = undefined;
    offline = false;
    stored = [];
    registrationService = 'local';
    registrationSettings = new Set();
    finishConnection = undefined;
    saveVault = async () => {};
    rejectRegistration = false;
    rejectRegistrationRead = false;
    agents = [];
    localAgentReads = 0;
    loadingList = undefined;
    savedDirectory = null;
    topicScopes = {};
    pull = undefined;
    remote = new BrowserTopicPort({ dbName: crypto.randomUUID() });
    const text = '- [ ] 远端待办\n';
    await remote.create({ ...firstTopic, name: '远端主题', text, anchors: createTaskAnchors(parseDocument(text)) });
    desktopBoundary.invoke.mockImplementation(async (command, payload) => {
      const args = payload as Record<string, unknown>;
      if (command === 'read_topic_connections') return stored;
      if (command === 'read_service_directory') return { directory: savedDirectory, topicScopes };
      if (command === 'write_topic_connections') {
        await saveVault();
        savedDirectory = args.directory as ServiceDirectory;
        registrationService = savedDirectory.entries.find(entry => entry.id === savedDirectory?.current)!.account ?? '';
        stored = args.connections as ServiceConnection[];
        const retained = (serviceId: string) => serviceId === 'local' || stored.some(item => item.id === serviceId);
        for (const serviceId of registrationSettings) if (!retained(serviceId)) registrationSettings.delete(serviceId);
        if (registrationService && !retained(registrationService)) {
          registrationService = 'local';
          registrationSettings.delete('local');
        }
        return { serviceId: registrationService, enabled: registrationSettings.has(registrationService) };
      }
      if (command === 'read_agent_registration' || command === 'set_agent_registration') {
        if (command === 'read_agent_registration' && rejectRegistrationRead) throw new Error('read failed');
        if (command === 'set_agent_registration') {
          if (rejectRegistration) throw new Error('write failed');
          const { serviceId, enabled } = args as { serviceId: string; enabled?: boolean };
          expect(serviceId === 'local' || stored.some(item => item.id === serviceId)).toBe(true);
          if (enabled === undefined) registrationService = serviceId;
          else {
            expect(serviceId).toBe(registrationService);
            if (enabled) registrationSettings.add(serviceId);
            else registrationSettings.delete(serviceId);
          }
        }
        return { serviceId: registrationService, enabled: registrationSettings.has(registrationService) };
      }
      if (command === 'topic_rpc' && !args.remote && (args.request as { action: string }).action === 'agents') {
        localAgentReads++;
        return agents;
      }
      if (command !== 'topic_rpc' || !args.remote) return dispatchNativeInvoke(String(command), args);
      const { action, params } = args.request as { action: string; params: Record<string, unknown> };
      if ((args.remote as { url: string }).url === 'taskrail://embedded') return dispatchNativeInvoke(String(command), args);
      requests.push(action);
      if (action === 'service_info') {
        await finishConnection;
        if (offline) throw { code: 'TOPIC_NETWORK', message: '断网' };
        return { serviceId: '80cf1066-9cf5-4914-93e9-ea09d08cc16d', registration: 'invite' };
      }
      if (action === 'login') {
        expect(args.remote).toEqual({ url });
        if (params.name === secondUser.name) {
          return { profile: secondUser, session: { token: 'second-token', id: 'other', purpose: 'session', expires: Date.now() / 1000 + 3600 } };
        }
        return { profile, session: { token, id: 'device', purpose: 'session', expires: Date.now() / 1000 + 3600 } };
      }
      if ((args.remote as { token?: string }).token === 'second-token') {
        expect(args.remote).toEqual({ url, token: 'second-token' });
        if (action === 'account_info') return { owner: false, hasPassword: true };
        if (action === 'profile') return secondUser;
        if (action === 'list_topics') return [{ ...firstTopic, name: '第二账户的主题', revision: 1, archived: false }];
        if (action === 'inbox' || action === 'credentials') return [];
        throw new Error(action);
      }
      expect(args.remote).toEqual({ url, token });
      if (offline) throw { code: 'TOPIC_NETWORK', message: '断网' };
      if (action === 'logout') return null;
      if (action === 'collab_pull') return new Promise(resolve => { pull = resolve; });
      if (action === 'collab_leave') return null;
      if (action === 'account_info') return { owner: true, hasPassword: true };
      if (action === 'inbox' || action === 'credentials') return [];
      if (action === 'task_activity' || action === 'agents') return [];
      if (action === 'list_topics') { await loadingList; return remote.list(); }
      if (action === 'role') return role;
      if (action === 'profile') return profile;
      if (action === 'members') return [{ profile, role }];
      if (action === 'read_topic') {
        await delayRead;
        return { ...await remote.read(String(params.id)), role, grantId };
      }
      if (action === 'save_topic') {
        expect(params.expectedGrantId).toBe(grantId);
        return remote.save(params.input as SaveTopicInput);
      }
      if (action === 'create_topic') return remote.create(params.input as CreateTopicInput);
      throw new Error(action);
    });
    await start(['- [ ] 本机待办\n']);
  });

  afterEach(async () => { await remote.close(); });

  async function openServices() {
    button('设置').click(); await tick();
    await vi.waitFor(() => expect(button('服务')).toBeDefined());
    button('服务').click(); await tick();
  }

  async function addService() {
    button('添加服务').click(); await tick();
    const address = document.querySelector<HTMLTextAreaElement>('.tr-subpage textarea')!;
    address.value = JSON.stringify({ url });
    address.dispatchEvent(new Event('input', { bubbles: true }));
    await tick();
    button('连接').click();
  }

  async function signIn(name: string = profile.name) {
    await vi.waitFor(() => expect(document.querySelector('.tr-auth-form input[type=password]')).not.toBeNull());
    const form = document.querySelector<HTMLFormElement>('.tr-auth-form')!;
    for (const [type, value] of [['text', name], ['password', 'test password']]) {
      const input = form.querySelector<HTMLInputElement>(`input[type=${type}]`)!;
      input.value = value;
      input.dispatchEvent(new Event('input', { bubbles: true }));
    }
    await tick();
    form.querySelector<HTMLButtonElement>('button[type=submit]')!.click();
  }

  async function connect() {
    await openServices();
    await addService();
    await signIn();
    await vi.waitFor(() => expect(document.querySelector('.project-list button[data-topic-id^="r_"]')).not.toBeNull());
    expect(document.querySelectorAll('.project-list button')).toHaveLength(1);
    button('关闭对话框').click(); await tick();
    const row = document.querySelector<HTMLButtonElement>('.project-list button')!;
    return { id: row.dataset.topicId!, name: '远端主题' };
  }

  async function removeRemote() {
    button('service.example 更多操作').click(); await tick();
    button('移除服务').click(); await tick();
    button('确认移除').click();
    await waitForLocalTopics();
  }

  async function disconnect() {
    await openServices();
    await removeRemote();
    button('关闭对话框').click(); await tick();
  }

  async function waitForLocalTopics() {
    await vi.waitFor(() => expect([...document.querySelectorAll<HTMLButtonElement>('.project-list button')]
      .map(row => row.dataset.topicId)).toEqual([firstTopic.id]));
  }

  async function switchToLocal() {
    await openServices();
    button('切换').click();
    await waitForLocalTopics();
    button('关闭对话框').click(); await tick();
  }

  function registrationSwitch(): HTMLInputElement {
    const control = document.querySelector<HTMLInputElement>('#agent-auto-registration')!;
    const registration = control.closest('details')!;
    if (!registration.open) registration.querySelector('summary')!.click();
    return control;
  }

  function currentServiceRow(): string | undefined {
    return document.querySelector('.tr-connections .tr-collab-row-active')?.textContent;
  }

  it('Android 切到本机后从头像重进服务页仍选中本机', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Android 15');
    await remount();
    button('展开主题导航').click(); await tick();
    const topic = await connect();
    await switchTopic(topic);
    button('展开主题导航').click(); await tick();
    await openServices();
    expect(currentServiceRow()).toContain('service.example');
    button('切换').click();
    await vi.waitFor(() => expect(currentServiceRow()).toContain('本机内嵌'));
    button('关闭对话框').click(); await tick();
    button('个人资料').click(); await tick();
    button('服务').click(); await tick();
    expect(currentServiceRow()).toContain('本机内嵌');
    await waitForLocalTopics();
    expect(documentInput().textContent).not.toContain('远端');
    requests.length = 0;
    await remount();
    button('展开主题导航').click(); await tick();
    await waitForLocalTopics();
    await openServices();
    expect(currentServiceRow()).toContain('本机内嵌');
    expect(stored.map(item => item.id)).toEqual([remoteId]);
    expect(requests).toEqual([]);
  });

  it('添加服务不登录，不混入本机身份，重启后仍只保存服务地址', async () => {
    await openServices();
    await addService();
    await vi.waitFor(() => expect(document.querySelector('.tr-auth-form input[type=password]')).not.toBeNull());
    expect(stored).toEqual([]);
    expect(savedDirectory?.entries).toHaveLength(2);
    expect(registrationService).toBe('');
    expect(requests).not.toContain('list_topics');
    expect(document.querySelector('.project-list button')).toBeNull();
    expect(document.querySelector('.tr-auth-form input[type=url]')).toBeNull();
    await unmount(mounted!);
    mounted = mount(App, { target: container });
    await vi.waitFor(() => expect(document.querySelector('.tr-auth-form')).not.toBeNull());
    expect(document.querySelector('[aria-label="Markdown 任务文档"]')).toBeNull();
    expect(document.querySelector('.project-list button')).toBeNull();
    await signIn();
    await vi.waitFor(() => expect(registrationService).toBe(remoteId));
  });

  it('同服务免密切换账户，重启恢复上次账户且同 UUID 主题隔离', async () => {
    const first = await connect();
    await switchTopic(first);
    button('个人资料').click(); await tick();
    button('添加账户').click(); await tick();
    await signIn(secondUser.name);
    await vi.waitFor(() => expect(document.querySelector('.project-list')?.textContent).toContain('第二账户的主题'));
    expect(document.querySelector(`[data-topic-id="${first.id}"]`)).toBeNull();
    expect(documentInput().textContent).not.toContain('远端待办');
    expect(stored).toHaveLength(2);
    await remount();
    await vi.waitFor(() => expect(document.querySelector('.project-list')?.textContent).toContain('第二账户的主题'));
    button('个人资料').click(); await tick();
    expect(document.querySelector('.tr-current-account')?.textContent).toContain(secondUser.name);
    button('切换').click();
    await vi.waitFor(() => expect(document.querySelector(`[data-topic-id="${first.id}"]`)).not.toBeNull());
    button('关闭对话框').click();
    await vi.waitFor(() => expect(documentInput().textContent).toContain('远端待办'));
    expect(requests.filter(action => action === 'login')).toHaveLength(2);
  });

  it('服务和账户原子切换，保存失败仍使用原身份，通知与委托只用当前账户', async () => {
    await openServices();
    registrationSwitch().click();
    await vi.waitFor(() => expect(registrationSwitch().checked).toBe(true));
    let finishSaving!: () => void;
    const saving = new Promise<void>(resolve => { finishSaving = resolve; });
    saveVault = () => saving;
    try {
      await addService();
      await vi.waitFor(() => expect(desktopBoundary.invoke.mock.calls.some(([command]) => command === 'write_topic_connections')).toBe(true));
      expect(registrationService).toBe('local');
      await waitForLocalTopics();
    } finally { finishSaving(); }
    await signIn();
    await vi.waitFor(() => expect(registrationService).toBe(remoteId));
    button('服务').click(); await tick();
    await vi.waitFor(() => expect(currentServiceRow()).toContain('service.example'));
    expect(registrationSwitch().checked).toBe(false);
    registrationSwitch().click();
    await vi.waitFor(() => expect(registrationSwitch().checked).toBe(true));
    saveVault = async () => { throw new Error('write failed'); };
    button('切换').click();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('连接未能保存'));
    expect(currentServiceRow()).toContain('service.example');
    expect(registrationSwitch().checked).toBe(true);
    saveVault = async () => {};
    button('切换').click();
    await waitForLocalTopics();
    expect(registrationSwitch().checked).toBe(true);
    button('切换').click();
    await vi.waitFor(() => expect(currentServiceRow()).toContain('service.example'));
    button('关闭对话框').click(); await tick();
    button('通知').click(); await tick();
    expect(document.querySelector('select[aria-label="服务与连接"]')).toBeNull();
    expect(registrationService).toBe(remoteId);

    await remount();
    await openServices();
    expect(currentServiceRow()).toContain('service.example');
    expect(registrationSwitch().checked).toBe(true);
    await removeRemote();
    expect(currentServiceRow()).toContain('本机内嵌');
    expect(registrationSettings.has(remoteId)).toBe(false);
    expect(savedDirectory?.entries).toHaveLength(1);
  });

  it('重启时即使自动注册状态读取失败也按凭据库指定的缓存加载主题', async () => {
    const topic = await connect();
    topicScopes[remoteId] = 'c'.repeat(64);
    rejectRegistrationRead = true;
    await remount();
    const expected = 'r_' + topicScopes[remoteId] + '_' + firstTopic.id;
    await vi.waitFor(() => expect(document.querySelector(`[data-topic-id="${expected}"]`)).not.toBeNull());
    expect(document.querySelector(`[data-topic-id="${topic.id}"]`)).toBeNull();
  });

  it('自动注册读取失败时不覆盖，连接和开关保存失败时保留原先状态', async () => {
    rejectRegistrationRead = true;
    await remount();
    await openServices();
    expect(registrationSwitch().disabled).toBe(true);
    expect(desktopBoundary.invoke.mock.calls.some(([command]) => command === 'set_agent_registration')).toBe(false);
    rejectRegistrationRead = false;
    button('关闭对话框').click(); await tick();
    await remount();

    await openServices();
    rejectRegistration = true;
    registrationSwitch().click();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('无法保存 Agent 自动注册设置'));
    expect(registrationSwitch().checked).toBe(false);
    rejectRegistration = false;
    saveVault = async () => { throw new Error('vault write failed'); };
    await addService();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('连接未能保存到此设备'));
    expect(registrationService).toBe('local');
    expect(desktopBoundary.invoke.mock.calls).not.toContainEqual(['set_agent_registration', { serviceId: remoteId }]);
  });

  it('取消添加服务忽略迟到响应，注销保存失败后重连先清除旧授权', async () => {
    let releaseConnection!: () => void;
    finishConnection = new Promise<void>(resolve => { releaseConnection = resolve; });
    try {
      await openServices();
      await addService();
      await vi.waitFor(() => expect(requests).toContain('service_info'));
      button('关闭对话框').click(); await tick();
    } finally { releaseConnection(); }
    await tick();
    expect(desktopBoundary.invoke.mock.calls.some(([command]) => command === 'write_topic_connections')).toBe(false);

    const topic = await connect();
    await openServices();
    registrationSwitch().click();
    await vi.waitFor(() => expect(registrationSwitch().checked).toBe(true));
    button('关闭对话框').click(); await tick();
    await switchTopic(topic);
    button('个人资料').click(); await tick();
    saveVault = async () => { throw new Error('vault write failed'); };
    button(/ 更多操作$/).click(); await tick();
    button('退出登录').click(); await tick();
    button('确认退出').click();
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain('连接未能保存到此设备'));
    expect(document.querySelector('.tr-current-account')).toBeNull();
    expect(registrationSettings.has(remoteId)).toBe(true);
    saveVault = async () => {};
    await signIn();
    await vi.waitFor(() => expect(registrationSettings.has(remoteId)).toBe(false));
    button('服务').click(); await tick();
    expect(registrationService).toBe(remoteId);
    expect(registrationSwitch().checked).toBe(false);
  });

  it('注册通知只刷新对应服务，保留编辑并重读刚注册的凭证', async () => {
    const topic = await connect();
    await switchTopic(topic);
    button('设置').click(); await tick();
    button('Agent').click();
    await vi.waitFor(() => expect(document.querySelector('.tr-agent-empty')).not.toBeNull());
    const priorRemoteReads = requests.filter(action => action === 'agents').length;
    const priorLocalReads = localAgentReads;
    const registered = { serviceId: 'local', agentId: 'auto', name: '自动接入' };
    desktopBoundary.agentRegistered!({ payload: registered });
    await vi.waitFor(() => expect(document.querySelector('.toast')?.textContent).toContain(registered.name));
    expect(requests.filter(action => action === 'agents')).toHaveLength(priorRemoteReads);
    expect(localAgentReads).toBe(priorLocalReads);

    expect(document.querySelector('#agent-service')).toBeNull();
    button('服务').click(); await tick();
    button('切换').click();
    await waitForLocalTopics();
    button('Agent').click(); await tick();
    await vi.waitFor(() => expect(localAgentReads).toBe(priorLocalReads + 1));
    button('新建 Agent').click(); await tick();
    const draft = document.querySelector<HTMLInputElement>('.tr-subpage input[type="text"]')!;
    draft.value = '草稿';
    draft.dispatchEvent(new Event('input', { bubbles: true }));
    const newcomer: AgentGrant = { profile: { id: 'new', name: '新 Agent', avatar: null, kind: 'agent' },
      rights: { canManage: false, canUse: true }, hasValidCredential: false };
    agents = [newcomer];
    desktopBoundary.agentRegistered!({ payload: { serviceId: 'local', agentId: 'new', name: '新 Agent' } });
    await tick();
    expect(draft.value).toBe('草稿');
    expect(localAgentReads).toBe(priorLocalReads + 1);
    button('返回').click();
    await vi.waitFor(() => expect(localAgentReads).toBe(priorLocalReads + 2));
    agents = [{ ...newcomer, hasValidCredential: true }];
    await vi.waitFor(() => expect(localAgentReads).toBe(priorLocalReads + 3), { timeout: 1500 });
    await vi.waitFor(() => expect(button(/^新 Agent（/)).toBeDefined());
    expect(registrationService).toBe('local');
  });

  it('头像直达当前账户，登录无需地址且不显示其他服务账户', async () => {
    await connect();
    button('个人资料').click(); await tick();
    const labels = [...document.querySelectorAll('.settings-nav button')].map(item => item.getAttribute('aria-label'));
    expect(labels).toEqual(['外观', '编辑器', '账户', '服务', 'Agent', '系统']);
    expect(button('账户').getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('.tr-current-account')?.textContent).toContain(profile.name);
    button('服务').click(); await tick();
    expect(currentServiceRow()).toContain('service.example');
    button('账户').click(); await tick();
    expect(document.querySelector('.tr-current-account')?.textContent).toContain(profile.name);
    expect(findButton('切换')).toBeUndefined();
    button('添加账户').click(); await tick();
    expect(document.querySelector('.settings-content input[type=password]')).not.toBeNull();
    button('返回').dispatchEvent(new KeyboardEvent('keydown', { key: 'Escape', bubbles: true, cancelable: true }));
    await tick();
    expect(button('账户').getAttribute('aria-current')).toBe('page');
    expect(document.querySelector('.tr-subpage')).toBeNull();
    button('添加账户').click(); await tick();
    expect(document.querySelector('.settings-content')?.textContent).not.toContain('服务地址');
    button('服务').click(); await tick();
    expect(document.querySelector('.settings-content input[type=password]')).toBeNull();
    expect(document.querySelector('.settings-content')?.textContent).not.toContain('退出登录');
    expect(button('添加服务')).toBeDefined();
    button('账户').click(); await tick();
    expect(document.querySelector('.tr-current-account')?.textContent).toContain(profile.name);
  });

  it.each(['viewer', 'commenter'])('%s 同 UUID 可搜索和阅读，正文、源码、快捷键与聚合均不可写', async nextRole => {
    role = nextRole;
    const topic = await connect();
    expect(requests.filter(action => ['login', 'read_topic', 'list_topics'].includes(action))).toEqual(['login', 'list_topics']);
    expect(topic.id).toMatch(/^r_[0-9a-f]{64}_[0-9a-f-]{36}$/);
    await switchTopic(topic);
    expect(documentInput().getAttribute('contenteditable')).toBe('false');
    await shortcut('n');
    button('查看源码').click(); await tick();
    expect(documentInput().getAttribute('contenteditable')).toBe('false');
    await paste('不允许写入');
    await shortcut('s');
    button('更多操作').click(); await tick();
    expect(document.querySelector('.dropdown')?.textContent).not.toMatch(/删除主题|共享成员|重命名主题/);
    button('更多操作').click(); await tick();
    button(/全部待办/).click();
    await vi.waitFor(() => expect(button('完成任务：远端待办').disabled).toBe(true));
    expect(findButton('完成任务：本机待办')).toBeUndefined();
    expect(requests).not.toContain('save_topic');
    await switchToLocal();
    await switchTopic(firstTopic);
    expect(documentInput().getAttribute('contenteditable')).toBe('true');
  });

  it('编辑者只写绑定服务，断开后清除活动正文，重登恢复相同的个人主题标识', async () => {
    role = 'editor';
    const topic = await connect();
    await switchTopic(topic);
    await paste('远端改动');
    await disconnect();
    expect(documentInput().textContent).not.toContain('远端');
    expect((await remote.read(firstTopic.id)).text).toContain('远端改动');
    expect((await topicStore.read(firstTopic.id)).text).toBe('- [ ] 本机待办\n');
    expect((await connect()).id).toBe(topic.id);
    expect(JSON.stringify(await files.loadConfig())).not.toMatch(/service\.example|device-token/);
    expect(desktopBoundary.invoke.mock.calls).toContainEqual(['write_topic_connections', { connections: [], directory: expect.any(Object) }]);
  });

  it.each(['editor', 'viewer'])('交付自动完成后仅可写成员持久化归档（%s）', async nextRole => {
    role = nextRole;
    const topic = await connect();
    await switchTopic(topic);
    await vi.waitFor(() => expect(pull).toBeDefined());
    const doc = await remote.read(firstTopic.id);
    const completed = await remote.save({
      ...doc, expectedRevision: doc.revision, operationId: crypto.randomUUID(), text: doc.text.replace('[ ]', '[x]'),
    });
    pull!({ role, document: completed, revision: completed.revision, event: 1, presence: [] });
    const view = EditorView.findFromDOM(documentInput())!;
    await vi.waitFor(() => expect(view.state.doc.toString()).toContain('[x] 远端待办'));
    if (role === 'editor') {
      await vi.waitFor(async () => expect((await remote.read(firstTopic.id)).text).toContain('# 归档'), { timeout: 4000 });
    } else {
      await shortcut('s');
      expect(requests).not.toContain('save_topic');
      expect(await remote.read(firstTopic.id)).toEqual(completed);
    }
    expect((await remote.read(firstTopic.id)).anchors[0].id).toBe(doc.anchors[0].id);
  });

  it('活动主题接收远端事务后只撤销本人的历史，降为只读后禁止重做', async () => {
    const topic = await connect();
    await switchTopic(topic);
    await vi.waitFor(() => expect(pull).toBeDefined());
    await paste('自己输入\n');
    await shortcut('s');
    await vi.waitFor(async () => expect((await remote.read(firstTopic.id)).text).toContain('自己输入'));
    const saved = await remote.read(firstTopic.id);
    const updated = await remote.save({
      ...saved, expectedRevision: saved.revision, operationId: crypto.randomUUID(), text: saved.text + '\n同事输入',
    });
    const first = pull;
    first!({ role, revision: saved.revision, event: 1, presence: [] });
    await vi.waitFor(() => expect(pull).not.toBe(first));
    const previous = pull;
    pull!({ role, document: updated, revision: updated.revision, event: 2, presence: [] });
    await vi.waitFor(() => expect(documentInput().textContent).toContain('同事输入'));
    await shortcut('z');
    expect(documentInput().textContent).not.toContain('自己输入');
    expect(documentInput().textContent).toContain('同事输入');
    await vi.waitFor(() => expect(pull).not.toBe(previous));
    role = 'viewer';
    pull!({ role, revision: updated.revision, event: 2, presence: [] });
    await vi.waitFor(() => expect(documentInput().getAttribute('contenteditable')).toBe('false'));
    await shortcut('y');
    expect(documentInput().textContent).not.toContain('自己输入');
  });

  it('断网自动保存为待同步草稿，上线重放并保留远端非重叠编辑', async () => {
    const topic = await connect();
    await switchTopic(topic);
    offline = true;
    await paste('离线添加\n');
    await shortcut('s');
    await vi.waitFor(() => expect(document.querySelector('footer [role="status"]')?.textContent).toContain('等待同步'));
    expect(registrationService).toBe(remoteId);
    const before = await remote.read(firstTopic.id);
    expect(before.text).not.toContain('离线添加');
    await remote.save({ ...before, text: before.text + '\n另一端', expectedRevision: before.revision, operationId: crypto.randomUUID() });
    offline = false;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(async () => expect((await remote.read(firstTopic.id)).text).toBe('离线添加\n' + before.text + '\n另一端'));
    await vi.waitFor(() => expect(documentInput().textContent).toContain('另一端'));
  });

  it('切到本机后联网、聚焦和重启都不重放远端草稿，切回后恢复同步', async () => {
    const topic = await connect();
    await switchTopic(topic);
    offline = true;
    await paste('等待切回');
    await switchToLocal();
    expect(documentInput().textContent).not.toContain('等待切回');
    offline = false;
    requests.length = 0;
    window.dispatchEvent(new Event('online'));
    window.dispatchEvent(new Event('focus'));
    await remount();
    await waitForLocalTopics();
    await openServices();
    expect(currentServiceRow()).toContain('本机内嵌');
    expect(requests).toEqual([]);
    expect((await remote.read(firstTopic.id)).text).not.toContain('等待切回');
    button('切换').click();
    await vi.waitFor(async () => expect((await remote.read(firstTopic.id)).text).toContain('等待切回'));
    expect(requests).not.toContain('login');
    expect(document.querySelector(`[data-topic-id="${topic.id}"]`)).not.toBeNull();
  });

  it('离线编辑期间权限恢复，重开后显示两份异段修改，确认保留当前编辑才提交', async () => {
    role = 'editor';
    grantId = 'initial';
    const topic = await connect();
    await switchTopic(topic);
    await vi.waitFor(async () => expect((await files.loadConfig())?.activeTopicId).toBe(topic.id));
    offline = true;
    await paste('我的离线改动\n');
    await shortcut('s');
    await vi.waitFor(() => expect(document.querySelector('footer [role="status"]')?.textContent).toContain('等待同步'));
    const before = await remote.read(firstTopic.id);
    const changed = await remote.save({
      ...before, text: before.text + '\n团队补充', expectedRevision: before.revision, operationId: crypto.randomUUID(),
    });
    grantId = 'restored';
    offline = false;
    await remount();
    const compare = await vi.waitFor(() => button('比较并处理'));
    expect(await remote.read(firstTopic.id)).toEqual(changed);
    expect(requests).not.toContain('save_topic');
    compare.click(); await tick();
    const versions = [...document.querySelectorAll<HTMLTextAreaElement>('.compare textarea')].map(input => input.value);
    expect(versions[0]).toContain('我的离线改动');
    expect(versions[1]).toContain('团队补充');
    button('保留当前编辑').click();
    await vi.waitFor(async () => expect((await remote.read(firstTopic.id)).text).toBe(versions[0]));
  });

  it('断网期间同处改动保留双方，经明确选择采用远端', async () => {
    const topic = await connect();
    await switchTopic(topic);
    offline = true;
    const view = EditorView.findFromDOM(documentInput())!;
    view.dispatch({ changes: { from: 0, to: view.state.doc.length, insert: '我的版本' } });
    await shortcut('s');
    await vi.waitFor(() => expect(document.querySelector('footer [role="status"]')?.textContent).toContain('等待同步'));
    const before = await remote.read(firstTopic.id);
    const text = '团队版本';
    await remote.save({ ...before, text, anchors: createTaskAnchors(parseDocument(text)), expectedRevision: before.revision, operationId: crypto.randomUUID() });
    offline = false;
    window.dispatchEvent(new Event('online'));
    await vi.waitFor(() => expect(button('比较并处理')).toBeDefined());
    button('比较并处理').click(); await tick();
    const versions = [...document.querySelectorAll<HTMLTextAreaElement>('.compare textarea')].map(input => input.value);
    expect(versions[0]).toContain('我的版本');
    expect(versions[1]).toContain('团队版本');
    button('选用最新版本').click();
    await vi.waitFor(() => expect(documentInput().textContent).toContain('团队版本'));
    expect((await remote.read(firstTopic.id)).text).toBe(text);
  });

  it.each([true, false])('重启按凭据恢复列表和远端身份，本机输入优先（已输入=%s）', async typed => {
    const topic = await connect();
    await switchTopic(topic);
    await vi.waitFor(async () => expect((await files.loadConfig())?.activeTopicId).toBe(topic.id));
    savedDirectory = null;
    let release!: () => void;
    loadingList = new Promise<void>(resolve => { release = resolve; });
    try {
      await remount();
      expect(documentInput().getAttribute('contenteditable')).toBe('true');
      expect(document.querySelectorAll('.project-list button')).toHaveLength(0);
      if (typed) await paste('新输入');
    } finally { release(); }
    await vi.waitFor(() => expect(document.querySelector(`[data-topic-id="${topic.id}"]`)).not.toBeNull());
    await vi.waitFor(() => expect(savedDirectory?.current).toBe('80cf1066-9cf5-4914-93e9-ea09d08cc16d'));
    if (typed) {
      await vi.waitFor(async () => expect(await remote.list()).toHaveLength(2));
      expect(await topicStore.list()).toHaveLength(1);
      expect(documentInput().textContent).toContain('新输入');
    } else {
      await vi.waitFor(() => expect(crumbName()).toBe('远端主题'));
      expect(documentInput().textContent).toContain('远端待办');
    }
    expect(requests.filter(action => action === 'login')).toHaveLength(1);
  });

  it('断开后忽略迟到的文档读取', async () => {
    const topic = await connect();
    let release!: () => void;
    delayRead = new Promise<void>(resolve => { release = resolve; });
    document.querySelector<HTMLButtonElement>(`[data-topic-id="${topic.id}"]`)!.click();
    await vi.waitFor(() => expect(requests).toContain('read_topic'));
    try {
      await disconnect();
    } finally { release(); }
    await remote.list(); await tick();
    await waitForLocalTopics();
    expect(documentInput().textContent).not.toContain('远端');
  });

  it('主动选择迁移目标后才复制正文并分配新任务身份，保留本机原件', async () => {
    await connect();
    await switchToLocal();
    await switchTopic(firstTopic);
    const original = await topicStore.read(firstTopic.id);
    button('更多操作').click(); await tick();
    button('迁移主题').click(); await tick();
    expect(button('迁移主题').disabled).toBe(true);
    const select = document.querySelector<HTMLSelectElement>('.modal select')!;
    select.selectedIndex = 1;
    select.dispatchEvent(new Event('change', { bubbles: true })); await tick();
    button('迁移主题').click();
    await vi.waitFor(async () => expect(await remote.list()).toHaveLength(2));
    const created = (await remote.list()).find(item => item.id !== firstTopic.id)!;
    const copy = await remote.read(created.id);
    expect(copy.text).toBe(original.text);
    expect(copy.anchors).toHaveLength(1);
    expect(copy.anchors[0].id).not.toBe(original.anchors[0].id);
    expect(await topicStore.read(firstTopic.id)).toEqual(original);
    expect(requests.filter(name => name === 'create_topic')).toHaveLength(1);
  });

  it('选择远程服务但不可达时展示不可达页，可快捷跳转服务设置、切回本机或重试恢复', async () => {
    await connect();
    offline = true;
    await remount();
    await vi.waitFor(() => expect(document.querySelector('.service-unreachable')).not.toBeNull());
    const unreachable = document.querySelector('.service-unreachable')!;
    expect(unreachable.textContent).toContain('service.example');
    expect(unreachable.textContent).toContain(url);
    expect(document.querySelector('.viewbar')).toBeNull();
    expect(document.querySelector('.editor-region')?.classList.contains('offscreen')).toBe(true);

    button('前往服务设置').click(); await tick();
    expect(button('服务').getAttribute('aria-current')).toBe('page');
    expect(currentServiceRow()).toContain('service.example');
    button('切换').click();
    await waitForLocalTopics();
    button('关闭对话框').click(); await tick();
    expect(document.querySelector('.service-unreachable')).toBeNull();
    expect(document.querySelector('.editor-region')?.classList.contains('offscreen')).toBe(false);

    await openServices();
    button('切换').click();
    await vi.waitFor(() => expect(currentServiceRow()).toContain('service.example'));
    button('关闭对话框').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.service-unreachable')).not.toBeNull());

    offline = false;
    button('重新连接').click();
    await vi.waitFor(() => expect(document.querySelector('.service-unreachable')).toBeNull());
    await vi.waitFor(() => expect(document.querySelector('.project-list button[data-topic-id^="r_"]')).not.toBeNull());
  });

  it('未登录远端服务不可达时展示不可达页而非弹出登录表单，并可快捷前往服务设置', async () => {
    await openServices();
    await addService();
    await vi.waitFor(() => expect(document.querySelector('.tr-auth-form input[type=password]')).not.toBeNull());
    offline = true;
    await unmount(mounted!);
    mounted = mount(App, { target: container });
    await vi.waitFor(() => expect(document.querySelector('.service-unreachable')).not.toBeNull());
    expect(document.querySelector('.tr-auth-form')).toBeNull();
    expect(document.querySelector('.service-unreachable')?.textContent).toContain(url);
    button('前往服务设置').click(); await tick();
    expect(button('服务').getAttribute('aria-current')).toBe('page');
  });
});

it('原生设置取消恢复不触发写入，备份等待正文与配置保存并阻断退出回写', async () => {
  desktopBoundary.enabled = true;
  const snapshot = { id: 'snapshot', createdAt: Date.now(), automatic: false, size: 120 };
  let release!: () => void;
  const pending = new Promise<void>(resolve => { release = resolve; });
  const createBackup = vi.fn(async () => { await pending; return snapshot; });
  desktopBoundary.invoke.mockImplementation(async (command, args) => {
    if (command === 'list_topic_backups') return [snapshot];
    if (command === 'create_topic_backup') return createBackup();
    return dispatchNativeInvoke(String(command), args as Record<string, unknown>);
  });
  await start(['原文']);
  await paste('本地编辑');
  button('设置').click(); await tick();
  button('系统').click(); await tick();
  button(/^数据备份/).click();
  await vi.waitFor(() => expect(button(/^恢复 .* 的备份/)).toBeDefined());
  button(/^恢复 .* 的备份/).click(); await tick();
  button('取消').click(); await tick();
  button(/^恢复 .* 的备份/).click(); await tick();
  pointerDown(button('确认恢复')); await tick();
  expect(document.querySelector('[role="alertdialog"]')).not.toBeNull();
  pointerDown(document.querySelector<HTMLElement>('.modal-backdrop')!); await tick();
  expect(document.querySelector('[role="alertdialog"]')).toBeNull();
  expect(document.querySelector('.settings-modal')).not.toBeNull();
  expect(desktopBoundary.invoke.mock.calls.some(([command]) => command === 'restore_topic_backup')).toBe(false);
  const saveConfig = vi.spyOn(BrowserFilePort.prototype, 'saveConfig');
  button('立即备份').click();
  try {
    await vi.waitFor(() => expect(createBackup).toHaveBeenCalledOnce());
    expect((await topicStore.read(firstTopic.id)).text).toContain('本地编辑');
    expect(saveConfig).toHaveBeenCalled();
    saveConfig.mockClear();
    expect(button('关闭对话框').disabled).toBe(true);
    await desktopBoundary.close!({ preventDefault: vi.fn() });
    window.dispatchEvent(new Event('beforeunload'));
    await tick();
    expect(saveConfig).not.toHaveBeenCalled();
    expect(desktopBoundary.destroy).not.toHaveBeenCalled();
  } finally { release(); }
  await vi.waitFor(() => expect(button('关闭对话框').disabled).toBe(false));
  expect(document.querySelector('.toast')).toBeNull();
});

describe('首开直写、空白丢弃、置顶、元数据并发与旧版批量迁入', () => {
  it('首次打开直接聚焦空编辑器无弹窗，首个输入自动创建未命名主题且不写入 localStorage，空白新建切走直接丢弃', async () => {
    await remount();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(document.querySelector('.inspiration-nav')).toBeNull();
    expect(crumbName()).toBe('未命名主题');
    expect(document.activeElement).toBe(documentInput());
    expect(await topicStore.list()).toEqual([]);

    await paste('- [ ] 第一条随手记');
    await vi.waitFor(async () => expect(await topicStore.list()).toHaveLength(1));
    const created = (await topicStore.list())[0];
    expect(created.name).toBe('未命名主题');
    await savedText(created, '- [ ] 第一条随手记');
    expect(Object.keys(localStorage).some(key => key.startsWith('taskrail:file:'))).toBe(false);

    button('新建主题').click(); await tick();
    expect(document.querySelector('[role="dialog"]')).toBeNull();
    expect(crumbName()).toBe('未命名主题');
    await switchTopic(created);
    expect(await topicStore.list()).toHaveLength(1);

    await remount();
    expect(documentInput().textContent).toContain('第一条随手记');
  });

  it('置顶主题置顶显示并持久化为个人偏好，改名与改图标不与未保存正文冲突或丢内容', async () => {
    await start(['- [ ] 甲初始\n', '- [ ] 乙初始\n']);
    const secondRow = document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${secondTopic.id}"]`)!;
    secondRow.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 60, clientY: 120 }));
    await tick();
    button('置顶主题').click(); await tick();
    await vi.waitFor(async () => expect((await files.loadConfig())?.pinnedTopicIds).toEqual([secondTopic.id]));
    const order = () => [...document.querySelectorAll<HTMLButtonElement>('.project-list button')].map(el => el.dataset.topicId);
    expect(order()).toEqual([secondTopic.id, firstTopic.id]);
    expect((await topicStore.read(secondTopic.id)).revision).toBe(1);

    await insertTask(); await paste('改名期间未落盘的新任务');
    button('更多操作').click(); await tick();
    button('重命名主题').click(); await tick();
    const input = document.querySelector<HTMLInputElement>('[role="dialog"] input')!;
    input.value = '甲重命名'; input.dispatchEvent(new Event('input', { bubbles: true })); await tick();
    button('保存名称').click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe('甲重命名'));
    await shortcut('s');
    await vi.waitFor(async () => {
      const saved = await topicStore.read(firstTopic.id);
      expect(saved.name).toBe('甲重命名');
      expect(saved.text).toContain('改名期间未落盘的新任务');
    });
    expect(document.querySelector('.conflict-banner')).toBeNull();

    await remount();
    expect(order()).toEqual([secondTopic.id, firstTopic.id]);
    expect(crumbName()).toBe('甲重命名');
  });

  it('全部待办支持直接勾选独立待办与父子整组确认，并持久化回主题库', async () => {
    await start([
      '- [ ] 独立待办\n- [ ] 父级待办\n  - [ ] 子级待办\n',
      '- [ ] 未打开主题待办\n',
    ]);
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(4));

    button('完成任务：未打开主题待办').click(); await tick();
    await vi.waitFor(async () => expect((await topicStore.read(secondTopic.id)).text).toContain('- [x] 未打开主题待办'));
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(3));

    button('完成任务：父级待办').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate-group-prompt')).not.toBeNull());
    button('完成整组').click(); await tick();
    await vi.waitFor(async () => {
      const saved = (await topicStore.read(firstTopic.id)).text;
      expect(saved).toContain('- [x] 父级待办');
      expect(saved).toContain('- [x] 子级待办');
    });
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-task')).toHaveLength(1));
  });

  it('聚合列表展示后同文待办换位，勾选仍命中原待办身份', async () => {
    await start(['正文', '- [ ] 采购\n- [ ] 采购']);
    button(/全部待办/).click();
    await vi.waitFor(() => expect(document.querySelectorAll('.aggregate-checkbox')).toHaveLength(2));
    const doc = await topicStore.read(secondTopic.id);
    const [first, second] = doc.anchors;
    await topicStore.save({
      id: doc.id, expectedRevision: doc.revision, operationId: crypto.randomUUID(), text: doc.text,
      anchors: [{ ...first, id: second.id }, { ...second, id: first.id }],
    });
    button('完成任务：采购').click();
    await vi.waitFor(async () => {
      const saved = await topicStore.read(doc.id);
      const completed = saved.anchors.find(anchor => anchor.id === first.id)!;
      expect(saved.text.slice(completed.marker, completed.marker + 3)).toBe('[x]');
      expect(saved.anchors[0].id).toBe(second.id);
    });
  });

  it('同文待办在编辑器内换位后，正文不变但锚点 UUID 顺序变更仍落盘并在重启后保持', async () => {
    const identical = '- [ ] 买牛奶\n- [ ] 买牛奶\n';
    await start([identical]);
    const initial = await topicStore.read(firstTopic.id);
    expect(initial.revision).toBe(1);
    expect(initial.anchors).toHaveLength(2);
    const [firstAnchorId, secondAnchorId] = initial.anchors.map(anchor => anchor.id);

    const firstBox = documentInput().querySelectorAll<HTMLButtonElement>('[role="checkbox"]')[0];
    firstBox.dispatchEvent(new KeyboardEvent('keydown', { key: 'ArrowDown', altKey: true, bubbles: true, cancelable: true }));
    await tick();
    await shortcut('s');

    await vi.waitFor(async () => {
      const saved = await topicStore.read(firstTopic.id);
      expect(saved.revision).toBe(2);
      expect(saved.text).toBe(identical);
      expect(saved.anchors.map(anchor => anchor.id)).toEqual([secondAnchorId, firstAnchorId]);
    });

    await remount();
    const afterRemount = await topicStore.read(firstTopic.id);
    expect(afterRemount.anchors.map(anchor => anchor.id)).toEqual([secondAnchorId, firstAnchorId]);
  });

  it('Android 选择无扩展名的内容 URI 时识别 ZIP 并与 Markdown 批量导入', async () => {
    desktopBoundary.enabled = true;
    vi.spyOn(window.navigator, 'userAgent', 'get').mockReturnValue('Android 15');
    const { readFile } = await import('@tauri-apps/plugin-fs');
    const zip = await exportTopicZip({
      text: '- [ ] 包中任务', topicId: crypto.randomUUID(), topicsDir: 'topics', canvasAssets: createCanvasAssetPort(false),
    });
    desktopBoundary.openDialog.mockResolvedValue(['content://documents/58', 'content://documents/64']);
    vi.mocked(readFile).mockResolvedValueOnce(new Uint8Array(zip)).mockResolvedValueOnce(new TextEncoder().encode('普通笔记'));
    await remount();
    button('更多操作').click(); await tick();
    button('导入文档').click(); await tick();
    button('选择 Markdown 或 ZIP 文件').click();
    await vi.waitFor(() => expect(button('导入所选（2）')).toBeDefined());
    button('导入所选（2）').click();
    await vi.waitFor(async () => expect(await topicStore.list()).toHaveLength(2));
    const docs = await Promise.all((await topicStore.list()).map(topic => topicStore.read(topic.id)));
    expect(docs.map(doc => doc.text).sort()).toEqual(['- [ ] 包中任务', '普通笔记']);
    expect(docs.find(doc => doc.text.includes('包中任务'))?.anchors).toHaveLength(1);
  });

  it('删除旧版项目和灵感来源后保留原文件并同步选择与启动提示', async () => {
    await files.create('旧项目.md', '项目原文');
    await files.create('灵感.md', '灵感原文');
    await files.saveConfig({
      projects: [{ id: 'old', name: '旧项目', path: '旧项目.md' }],
      inspiration: { path: '灵感.md' },
      activeProjectId: 'old', excludedProjectIds: ['old'], preferences: { ...defaultPreferences }, projectViews: {},
    });
    await remount();
    button('导入旧版文档').click(); await tick();
    button('删除旧版来源 旧项目').click(); await tick();
    expect(button('导入所选（1）').disabled).toBe(false);
    expect(button('取消全选')).toBeDefined();
    button('删除旧版来源 灵感').click(); await tick();
    expect(button('导入所选（0）').disabled).toBe(true);
    expect(document.querySelector('.modal')?.textContent).not.toContain('旧版来源');
    await vi.waitFor(async () => expect((await files.loadConfig())?.inspiration).toBeUndefined());
    expect(await files.loadConfig()).toMatchObject({ projects: [], activeProjectId: null, excludedProjectIds: [] });
    await remount();
    expect(document.querySelector('.legacy-banner')).toBeNull();
    expect((await files.read('旧项目.md')).text).toBe('项目原文');
    expect((await files.read('灵感.md')).text).toBe('灵感原文');
  });

  it('旧版横幅和默认勾选跳过缺失文件，恢复后重新提示', async () => {
    const archivedPath = '旧目录/已归档.md';
    const inspirationPath = '旧目录/灵感.md';
    await files.create(inspirationPath, '一条灵感');
    await files.saveConfig({
      projects: [{ id: 'archived', name: '已归档项目', path: archivedPath, archived: true }],
      inspiration: { path: inspirationPath, active: true },
      activeProjectId: null, preferences: { ...defaultPreferences }, projectViews: {},
    });

    await remount();
    button('导入旧版文档').click(); await tick();
    const selections = () => [...document.querySelectorAll<HTMLInputElement>('.import-item input')].map(input => input.checked);
    expect(selections()).toEqual([false, true]);
    button('导入所选（1）').click();
    await vi.waitFor(() => expect(document.querySelector('.import-section')).toBeNull());
    expect(document.querySelector('.legacy-banner')).toBeNull();
    expect((await files.loadConfig())?.importedLegacyKeys).toEqual([inspirationPath]);

    await remount();
    expect(document.querySelector('.legacy-banner')).toBeNull();
    button('更多操作').click(); await tick();
    button('导入文档').click(); await tick();
    expect(selections()).toEqual([false]);

    await files.create(archivedPath, '已恢复');
    let finishCheck!: (missing: boolean) => void;
    const checking = new Promise<boolean>(resolve => { finishCheck = resolve; });
    vi.spyOn(BrowserFilePort.prototype, 'isMissing').mockReturnValueOnce(checking);
    await remount();
    expect(document.querySelector('.legacy-banner')).toBeNull();
    button('更多操作').click(); await tick();
    button('导入文档').click(); await tick();
    expect(selections()).toEqual([false]);
    button('全选').click(); await tick();
    finishCheck(false);
    await vi.waitFor(() => expect(document.querySelector('.legacy-banner')).not.toBeNull());
    expect(selections()).toEqual([true]);

    await remount();
    button('导入旧版文档').click(); await tick();
    expect(selections()).toEqual([true]);
    button('导入所选（1）').click();
    await vi.waitFor(() => expect(document.querySelector('.import-section')).toBeNull());
    button('更多操作').click(); await tick();
    button('导入文档').click(); await tick();
    expect(document.querySelector('.modal')?.textContent).not.toContain('旧版来源');
    expect(button('选择 Markdown 或 ZIP 文件')).toBeDefined();
  });

  it('升级首次打开保留旧版配置与用户主题偏好，支持新旧来源批量导入并托管画布附件且不改写原文件', async () => {
    const legacyPath = '旧目录/旧项目.md';
    const inspirationPath = '旧目录/灵感.md';
    const png = new Uint8Array(24);
    png.set([137, 80, 78, 71, 13, 10, 26, 10]);
    const canvasAssets = createCanvasAssetPort(false);
    const asset = await canvasAssets.put(legacyPath, png, 'image/png');
    const canvasJson = serializeCanvasDocument({
      version: 1, id: 'legacy-canvas', title: '旧白板',
      elements: [{ id: 'img-1', type: 'image', fileId: asset.id, x: 0, y: 0, width: 64, height: 64 }],
      files: { [asset.id]: asset },
    });
    const legacyText = `# 旧项目\n\n- [ ] 旧任务\n\n\`\`\`canvas\n${canvasJson}\n\`\`\`\n`;
    const inspirationText = '# 灵感\n\n- [ ] 旧灵感条目\n';
    await files.create(legacyPath, legacyText);
    await files.create(inspirationPath, inspirationText);
    await files.saveConfig({
      projects: [{ id: 'legacy-proj-1', name: '旧项目', path: legacyPath, icon: 'emoji:📦' }],
      activeProjectId: 'legacy-proj-1',
      preferences: { ...defaultPreferences, themeId: 'mono', fontSize: 18 },
      projectViews: {},
      inspiration: { path: inspirationPath, active: true },
    });

    await remount();
    expect(document.documentElement.style.getPropertyValue('--document-size')).toBe('18px');
    expect(document.querySelector('.inspiration-nav')).toBeNull();
    expect(document.querySelector('.legacy-banner')).not.toBeNull();
    expect((await files.loadConfig())?.projects).toHaveLength(1);
    expect((await files.loadConfig())?.inspiration?.path).toBe(inspirationPath);

    button('导入旧版文档').click(); await tick();
    const zipSourceId = crypto.randomUUID();
    await canvasAssets.put(`topics/${zipSourceId}.md`, png, 'image/png');
    const zipBytes = await exportTopicZip({ text: legacyText, topicId: zipSourceId, topicsDir: 'topics', canvasAssets });
    const zipFile = new File([zipBytes as BlobPart], '外部包.zip', { type: 'application/zip' });
    Object.defineProperty(zipFile, 'arrayBuffer', { value: async () => zipBytes.buffer.slice(zipBytes.byteOffset, zipBytes.byteOffset + zipBytes.byteLength) });
    const fileInput = document.querySelector<HTMLInputElement>('.canvas-bundle-input')!;
    Object.defineProperty(fileInput, 'files', { configurable: true, value: [zipFile] });
    fileInput.dispatchEvent(new Event('change', { bubbles: true })); await tick();

    button('导入所选（3）').click(); await tick();
    await vi.waitFor(async () => expect(await topicStore.list()).toHaveLength(3));
    const list = await topicStore.list();
    expect(list.map(item => item.name).sort()).toEqual(['外部包', '旧项目', '灵感']);
    const migrated = list.find(item => item.name === '旧项目')!;
    expect(migrated.icon).toBe('emoji:📦');
    expect(await canvasAssets.read(`topics/${migrated.id}.md`, asset)).toEqual(png);
    expect((await files.read(legacyPath)).text).toBe(legacyText);
    expect((await files.read(inspirationPath)).text).toBe(inspirationText);
    expect((await files.loadConfig())?.projects).toHaveLength(1);
    expect((await files.loadConfig())?.inspiration?.path).toBe(inspirationPath);
  });
});

describe('侧栏大纲目录', () => {
  const outlineTexts = (): string[] => [...document.querySelectorAll('.outline-item')].map(item => item.textContent ?? '');

  it('底栏按钮在导航和大纲之间切换，大纲只列当前分区的标题', async () => {
    await start(['# 工作\n\n- [ ] 甲\n\n# 归档\n\n## 旧事\n\n- [x] 旧任务\n\n## 杂项\n']);
    expect(document.querySelector('.outline-list')).toBeNull();
    button('大纲目录').click(); await tick();
    expect(outlineTexts()).toEqual(['工作']);
    await vi.waitFor(() => expect(document.querySelector('.outline-item.outline-active')?.textContent).toBe('工作'));
    button(/^归档/).click(); await tick();
    const disabled = outlineTexts();
    expect(disabled).toEqual(['归档', '旧事', '杂项']);
    const items = [...document.querySelectorAll<HTMLButtonElement>('.outline-item')];
    expect(items.at(-1)!.disabled).toBe(true);
    expect(items[0]!.disabled).toBe(false);
    await vi.waitFor(() => expect(document.querySelector('.outline-item.outline-active')?.textContent).toBe('旧事'));
    button('返回导航').click(); await tick();
    expect(document.querySelector('.outline-list')).toBeNull();
    expect(document.querySelector('.project-list')).not.toBeNull();
  });

  it('从收起状态进入大纲是临时展开，切回导航恢复收起且不写入展开偏好', async () => {
    await start(['# 工作\n\n- [ ] 甲\n']);
    button('收起主题导航').click();
    await vi.waitFor(() => expect(document.querySelector('.sidebar')).toBeNull());
    button('大纲目录').click(); await tick();
    expect(document.querySelector('.outline-list')).not.toBeNull();
    button('返回导航').click();
    await vi.waitFor(() => expect(document.querySelector('.sidebar')).toBeNull());
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.sidebarOpen).toBe(false));
    button('展开主题导航').click(); await tick();
    expect(document.querySelector('.project-list')).not.toBeNull();
  });

  it('大纲视图与展开状态持久化，重启按偏好恢复', async () => {
    await start(['# 工作\n\n## 细分\n\n- [ ] 甲\n']);
    button('大纲目录').click();
    await vi.waitFor(async () => expect((await files.loadConfig())?.preferences.sidebarView).toBe('outline'));
    await remount();
    expect(outlineTexts()).toEqual(['工作', '细分']);
    button('返回导航').click(); await tick();
    expect(document.querySelector('.project-list')).not.toBeNull();
  });

  it('面包屑主题名打开切换列表，可跳转其他主题或新建主题', async () => {
    await start(['# 甲\n\n- [ ] 任务\n', '# 乙\n']);
    button('切换主题').click(); await tick();
    const menu = document.querySelector('.crumb-menu');
    expect(menu).not.toBeNull();
    const items = [...menu!.querySelectorAll<HTMLButtonElement>('button')];
    expect(items.map(item => item.textContent?.trim())).toEqual(['甲主题', '乙主题', '新建主题']);
    items.find(item => item.textContent?.trim() === '乙主题')!.click();
    await vi.waitFor(() => expect(crumbName()).toBe('乙主题'));
  });
});

describe('主题全文搜索与聚合排除', () => {
  async function openMenuFor(topic: TopicFixture): Promise<void> {
    const item = document.querySelector<HTMLButtonElement>(`.project-list button[data-topic-id="${topic.id}"]`);
    if (!item) throw new Error(`找不到侧栏主题：${topic.name}`);
    item.dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true, clientX: 40, clientY: 60 }));
    await tick();
  }

  function searchInput(): HTMLInputElement {
    return document.querySelector<HTMLInputElement>('[aria-label="搜索所有主题"]')!;
  }

  function filterCheckbox(labelText: string): HTMLInputElement {
    const box = [...document.querySelectorAll('.search-filters label')]
      .find(label => label.textContent?.includes(labelText))
      ?.querySelector<HTMLInputElement>('input');
    if (!box) throw new Error(`找不到搜索筛选：${labelText}`);
    return box;
  }

  it('全文搜索覆盖主题名、标题、段落、列表与待办续行，支持只搜待办并展开折叠内容', async () => {
    const first = '# 甲主题\n\n- [ ] 起始任务\n';
    const second = [
      '# 研发蓝图',
      '',
      '## 架构章节 独有词',
      '',
      '段落正文 独有词',
      '',
      '- 普通列表项 独有词',
      '- [ ] 折叠父待办',
      '  折叠续行 独有词',
      '',
      '```canvas',
      '{"version":1,"id":"独有词-canvas","title":"画布","elements":[],"files":{}}',
      '```',
      '',
      '<!-- 独有词-comment -->',
      '',
    ].join('\n');
    const folded = 'item:- [ ] 折叠父待办\n  折叠续行 独有词';
    await start([first, second], { [secondTopic.id]: { mode: 'todo', cursor: 0, scrollTop: 0, folded: [folded] } });

    button(/^搜索/).click(); await tick();
    searchInput().value = secondTopic.name;
    searchInput().dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('主题名'));
    expect(document.querySelector('.search-results')?.textContent).toContain(secondTopic.name);

    searchInput().value = '独有词';
    searchInput().dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.search-result')).toHaveLength(4));
    const fullText = document.querySelector('.search-results')?.textContent ?? '';
    expect(fullText).toContain('架构章节 独有词');
    expect(fullText).toContain('段落正文 独有词');
    expect(fullText).toContain('普通列表项 独有词');
    expect(fullText).toContain('折叠父待办');
    expect(fullText).not.toContain('独有词-canvas');
    expect(fullText).not.toContain('独有词-comment');

    filterCheckbox('只搜待办').click(); await tick();
    await vi.waitFor(() => expect(document.querySelectorAll('.search-result')).toHaveLength(1));
    expect(document.querySelector('.search-results')?.textContent).toContain('折叠父待办');

    document.querySelector<HTMLButtonElement>('.search-result')!.click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    expect(documentInput().textContent).toContain('折叠续行 独有词');
    expect(document.querySelector('[aria-label="折叠条目"][aria-expanded="true"]')).not.toBeNull();
  });

  it('包含归档可检索并定位已归档主题和归档分区非任务备注，不改写默认活跃主题', async () => {
    const first = '# 甲主题\n\n- [ ] 活跃待办\n\n# 归档\n<!-- taskrail:archive -->\n\n历史归档独有备注\n\n- [x] 已完成归档任务\n';
    const archivedSecond = '# 封存蓝图\n\n旧主题独有段落\n\n- [ ] 旧主题待办\n';
    await topicStore.create({ id: firstTopic.id, name: firstTopic.name, text: first, anchors: createTaskAnchors(parseDocument(first)) });
    const createdSecond = await topicStore.create({ id: secondTopic.id, name: secondTopic.name, text: archivedSecond, anchors: createTaskAnchors(parseDocument(archivedSecond)) });
    await topicStore.update({ id: secondTopic.id, expectedRevision: createdSecond.revision, name: secondTopic.name, icon: null, archived: true });
    await files.saveConfig({
      projects: [],
      activeProjectId: null,
      activeTopicId: firstTopic.id,
      preferences: { ...defaultPreferences },
      projectViews: {},
    });
    await remount();

    button(/^搜索/).click(); await tick();
    searchInput().value = '旧主题独有段落';
    searchInput().dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('没有匹配的内容'));

    filterCheckbox('包含归档').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('旧主题独有段落'));
    expect(document.querySelector('.search-results')?.textContent).toContain('已归档');
    document.querySelector<HTMLButtonElement>('.search-result')!.click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    expect(documentInput().textContent).toContain('旧主题独有段落');
    expect((await files.loadConfig())?.activeTopicId).toBe(firstTopic.id);

    button(/^搜索/).click(); await tick();
    searchInput().value = '历史归档独有备注';
    searchInput().dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('历史归档独有备注'));
    document.querySelector<HTMLButtonElement>('.search-result')!.click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(firstTopic.name));
    await vi.waitFor(() => expect(documentInput().textContent).toContain('历史归档独有备注'));
  });

  it('按主题退出全部待办持久化为个人偏好，仅影响聚合不影响全文搜索与正常打开', async () => {
    await start(['- [ ] 甲聚合任务\n', '- [ ] 乙独立任务\n']);

    await openMenuFor(secondTopic);
    button('退出全部待办').click(); await tick();
    await vi.waitFor(async () => expect((await files.loadConfig())?.excludedProjectIds).toEqual([secondTopic.id]));
    expect((await topicStore.read(secondTopic.id)).revision).toBe(1);

    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate')?.textContent).toContain('甲聚合任务'));
    expect(document.querySelector('.aggregate')?.textContent).not.toContain('乙独立任务');

    button(/^搜索/).click(); await tick();
    searchInput().value = '乙独立任务';
    searchInput().dispatchEvent(new Event('input', { bubbles: true })); await tick();
    await vi.waitFor(() => expect(document.querySelector('.search-results')?.textContent).toContain('乙独立任务'));
    document.querySelector<HTMLButtonElement>('.search-result')!.click(); await tick();
    await vi.waitFor(() => expect(crumbName()).toBe(secondTopic.name));
    expect(documentInput().textContent).toContain('乙独立任务');

    await remount();
    button(/全部待办/).click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate')?.textContent).toContain('甲聚合任务'));
    expect(document.querySelector('.aggregate')?.textContent).not.toContain('乙独立任务');

    await openMenuFor(secondTopic);
    button('加入全部待办').click(); await tick();
    await vi.waitFor(() => expect(document.querySelector('.aggregate')?.textContent).toContain('乙独立任务'));
    await vi.waitFor(async () => expect((await files.loadConfig())?.excludedProjectIds).toBeUndefined());
  });
});
