import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { flushSync, mount, unmount } from 'svelte';
import { fromStore, writable } from 'svelte/store';
import { createRemoteConnection, EMBEDDED_URL, type ConnectionChange, type ServiceConnection } from './connections';
import { embeddedService, selectService, type ServiceDirectory } from './directory';
import QRCode from 'qrcode';
import { webcrypto } from 'node:crypto';
import { invoke, isTauri } from '@tauri-apps/api/core';
import { clipboard } from '../clipboard';
import { AgentPanel, ServicePanel, SharePanel, serviceScopeKey, type Profile, type RemoteService } from './index';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn() }));
vi.mock('../clipboard', () => ({ clipboard: { writeText: vi.fn() } }));
vi.mock('qrcode', () => ({ default: { toDataURL: vi.fn(async () => 'data:image/png;base64,AA==') } }));

const target = document.body;
const owner: Profile = { id: 'u', name: '小满', avatar: null, kind: 'user' };
const local = { ...owner, id: 'local', name: '本机用户' };
const guest = { ...owner, id: 'v', name: '小林' };
const agent = { ...owner, id: 'a', name: '小墨', kind: 'agent' };
const remote = { url: 'https://one.test', certificate: 'YQ==', token: 'session' };
const other = { url: 'https://two.test', token: 'other' };
const session = { id: 's', token: 'session', purpose: 'session', expires: 1900000000 };
const topic = { topicId: 't', topicName: '速记', topicServiceKey: serviceScopeKey(remote, owner.id) };
const grant = { profile: agent, hasValidCredential: true, rights: { canManage: true, canUse: true } };
const pair = { url: remote.url, certificate: 'sha256:ypeBEsobvcr6wjGzmiPcTaeG7/gUfE5yuYB3ha/uSLs=' };
const unbound = { state: 'none', bindingId: null, expires: null };
const httpBinding = { ...unbound, state: 'http' };
const bindingId = '313a1a23-4567-4890-8123-456789123456';
const replacementId = '767a1a23-4567-4890-8123-456789123456';

let component: Record<string, unknown>;
let replies: Record<string, unknown>;
const requests: { action: string; params: object; remote: RemoteService | null }[] = [];

beforeEach(() => {
  requests.length = 0;
  replies = { profile: owner, agents: [grant], agent_grants: [], agent_binding: unbound, role: 'owner', members: [{ profile: owner, role: 'owner' }] };
  vi.mocked(isTauri).mockReturnValue(true);
  vi.mocked(clipboard.writeText).mockResolvedValue(undefined);
  vi.mocked(invoke).mockImplementation(async (command, args) => {
    if (command !== 'topic_rpc') return replies[command];
    const { request, remote } = args as { request: { action: string; params: object }; remote: RemoteService | null };
    requests.push({ ...request, remote });
    const reply = replies[request.action];
    return typeof reply === 'function' ? reply(request.params) : reply;
  });
});

afterEach(async () => {
  await unmount(component);
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  vi.useRealTimers();
  vi.clearAllMocks();
  target.replaceChildren();
});

function findButton(text: string, root: ParentNode = target) {
  return Array.from(root.querySelectorAll('button')).find(node => node.textContent?.trim() === text);
}

function button(text: string): HTMLButtonElement {
  const found = findButton(text);
  if (!found) throw new Error('找不到按钮 ' + text);
  return found;
}

function click(text: string): void {
  const control = button(text);
  expect(control.disabled).toBe(false);
  flushSync(() => control.click());
}

async function openAccountMenu() {
  const trigger = () => target.querySelector<HTMLButtonElement>('.tr-current-account [aria-haspopup="menu"]');
  await vi.waitFor(() => expect(trigger()?.disabled).toBe(false));
  flushSync(() => trigger()!.click());
}

function clickDialog(text: string): void {
  const control = findButton(text, target.querySelector('dialog[open]')!);
  expect(control?.disabled).toBe(false);
  flushSync(() => control!.click());
}

async function copyAndClose(token: string) {
  await displayed(token);
  const dialog = target.querySelector('dialog')!;
  flushSync(() => dialog.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true })));
  const cancel = new Event('cancel', { cancelable: true });
  flushSync(() => dialog.dispatchEvent(cancel));
  expect(cancel.defaultPrevented).toBe(true);
  expect(target.querySelector('dialog[open][data-block-back]')).toBe(dialog);
  expect(dialog.querySelector('code')?.textContent).toBe(token);
  expect(dialog.querySelectorAll('.tr-dialog-actions > button')).toHaveLength(1);
  click('复制并关闭');
  await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
  expect(clipboard.writeText).toHaveBeenLastCalledWith(token);
  expect(target.textContent).not.toContain(token);
}

function fill(selector: string, value: string): void {
  const input = target.querySelector<HTMLInputElement>(selector)!;
  input.value = value;
  flushSync(() => input.dispatchEvent(new Event('input', { bubbles: true })));
}

function displayed(text: string): Promise<void> {
  return vi.waitFor(() => { expect(target.textContent).toContain(text); });
}

describe('服务与连接', () => {
  const service = { id: bindingId, url: remote.url, label: '工作室', certificate: remote.certificate };
  const alice = createRemoteConnection(remote, { profile: owner, session });
  const bob = createRemoteConnection(remote, { profile: guest, session: { ...session, token: 'bob' } });
  const unrelated = createRemoteConnection(other, { profile: owner, session: { ...session, token: other.token } });
  const home = { current: 'local', entries: [embeddedService()] };
  const directory = selectService(home, service);
  const invite = 'input[placeholder*="邀请码"]';
  const name = '.tr-auth-form input[placeholder="输入姓名"]';
  const password = '.tr-auth-form input[type=password]';

  function serviceProps() {
    return {
      desktop: false, localProfile: local, directory: home, activeConnectionId: 'local', connections: [],
      onUseService: vi.fn(), onRenameService: vi.fn(), onRemoveService: vi.fn(), onUseConnection: vi.fn(), onConnectionsChange: vi.fn(),
    };
  }

  function expand(title: string) {
    const summary = Array.from(target.querySelectorAll('summary')).find(node => node.textContent?.trim() === title);
    if (!summary) throw new Error('找不到分组 ' + title);
    flushSync(() => summary.click());
  }

  beforeEach(() => {
    replies.service_info = { serviceId: bindingId, registration: 'invite', verifiedCertificate: remote.certificate };
    replies.account_info = { owner: true, hasPassword: false };
  });

  it('预览不伪造本机账户', () => {
    vi.mocked(isTauri).mockReturnValue(false);
    component = mount(ServicePanel, { target, props: serviceProps() });
    flushSync();
    expect(target.textContent).not.toContain('本机用户');
    expect(invoke).not.toHaveBeenCalled();
  });

  it('本机服务仅在状态查询失败时显示重试', async () => {
    vi.mocked(invoke).mockRejectedValueOnce(new Error('查询失败'));
    replies.topic_service_info = { running: true, lan: false, urls: ['http://127.0.0.1'] };
    component = mount(ServicePanel, { target, props: { ...serviceProps(), desktop: true } });
    flushSync();
    expect(findButton('重试')).toBeUndefined();
    await vi.waitFor(() => button('重试'));
    expect(findButton('仅本机')).toBeUndefined();
    click('重试');
    expect(findButton('重试')).toBeUndefined();
    await vi.waitFor(() => expect(button('仅本机').getAttribute('aria-pressed')).toBe('true'));
    expect(findButton('重试')).toBeUndefined();
  });

  it('局域网二维码与复制内容只含 HTTPS 地址、证书指纹', async () => {
    vi.stubGlobal('crypto', webcrypto);
    replies.topic_service_info = { running: true, lan: false, urls: ['http://127.0.0.1'] };
    const alternate = 'https://192.168.52.1:8421';
    replies.start_topic_service = { running: true, lan: true, urls: [pair.url, alternate, 'http://127.0.0.1'], certificate: remote.certificate };
    replies.stop_topic_service = { running: false, lan: false, urls: [] };
    component = mount(ServicePanel, { target, props: { ...serviceProps(), desktop: true } });
    const selectedMode = (label: string) => vi.waitFor(() => {
      const selected = target.querySelectorAll('.tr-service-modes[aria-label="本机服务"] [aria-pressed="true"]');
      expect(selected).toHaveLength(1);
      expect(selected[0].textContent?.trim()).toBe(label);
    });
    await selectedMode('仅本机');
    expect(findButton('服务二维码')).toBeUndefined();
    click('局域网');
    await selectedMode('局域网');
    expect(invoke).toHaveBeenCalledWith('start_topic_service', { lan: true });
    await displayed('服务二维码');
    expect(target.textContent).not.toContain(pair.url);
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-connections .icon-button')!.click());
    expect(target.textContent).toContain(pair.url);
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-service-address button')!.click());
    await vi.waitFor(() => expect(button('复制证书').disabled).toBe(false));
    expect(target.querySelector('.toast')).toBeNull();
    expect(clipboard.writeText).toHaveBeenCalledWith(pair.url);
    click('复制证书');
    await vi.waitFor(() => expect(button('服务二维码').disabled).toBe(false));
    expect(clipboard.writeText).toHaveBeenCalledWith(remote.certificate);
    click('服务二维码');
    await vi.waitFor(() => expect(button('复制服务信息').disabled).toBe(false));
    click('复制服务信息');
    await vi.waitFor(() => expect(button('复制服务信息').disabled).toBe(false));
    expect(target.querySelector('.toast')).toBeNull();
    expect(clipboard.writeText).toHaveBeenCalledWith(JSON.stringify(pair));
    const address = target.querySelector<HTMLSelectElement>('dialog select')!;
    expect(address.value).toBe(pair.url);
    address.value = alternate;
    flushSync(() => address.dispatchEvent(new Event('change', { bubbles: true })));
    const refreshed = JSON.stringify({ ...pair, url: alternate });
    await vi.waitFor(() => expect(button('复制服务信息').disabled).toBe(false));
    expect(QRCode.toDataURL).toHaveBeenLastCalledWith(refreshed, expect.anything());
    click('复制服务信息');
    await vi.waitFor(() => expect(button('复制服务信息').disabled).toBe(false));
    expect(clipboard.writeText).toHaveBeenLastCalledWith(refreshed);
    flushSync(() => target.querySelector<HTMLButtonElement>('[aria-label="放大二维码"]')!.click());
    expect(target.querySelector('.tr-collab-qr-zoom img')).not.toBeNull();
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-collab-qr-zoom')!.click());
    vi.mocked(clipboard.writeText).mockRejectedValueOnce(new Error('剪贴板暂不可用'));
    click('复制服务信息');
    await vi.waitFor(() => expect(target.querySelector('dialog .toast > span')?.textContent).toBe('剪贴板暂不可用'));
    flushSync(() => target.querySelector<HTMLButtonElement>('dialog .toast button')!.click());
    expect(target.querySelector('.toast')).toBeNull();
    expect(target.querySelector('dialog[open] img')).not.toBeNull();
    flushSync(() => target.querySelector<HTMLButtonElement>('dialog [data-settings-back]')!.click());
    click('停用');
    await selectedMode('停用');
    expect(invoke).toHaveBeenCalledWith('stop_topic_service');
    expect(target.querySelector('.tr-service-address')).toBeNull();
    expect(target.querySelector('img')).toBeNull();
    replies.start_topic_service = replies.topic_service_info;
    click('仅本机');
    await selectedMode('仅本机');
    expect(invoke).toHaveBeenCalledWith('start_topic_service', { lan: false });
  });

  it('扫码和粘贴只提交通过探测的服务，邀请码单独传递，手填支持备注', async () => {
    const props = serviceProps();
    replies['plugin:taskrail-mobile|scan'] = { content: JSON.stringify({ ...pair, invite: 'once' }) };
    component = mount(ServicePanel, { target, props });
    flushSync();
    click('添加服务');
    click('扫描二维码');
    await vi.waitFor(() => expect(props.onUseService).toHaveBeenCalledOnce());
    expect(invoke).toHaveBeenCalledWith('plugin:taskrail-mobile|prepare');
    expect(requests.at(-1)).toEqual({ action: 'service_info', params: {}, remote: pair });
    expect(props.onUseService).toHaveBeenCalledWith({ ...service, label: 'one.test' }, 'once');
    expect(target.querySelector('.tr-subpage')).toBeNull();
    click('添加服务');
    fill('textarea', JSON.stringify({ url: other.url, code: 'old' }));
    click('连接');
    await displayed('服务信息格式无效');
    expect(props.onUseService).toHaveBeenCalledOnce();
    replies.service_info = { serviceId: replacementId, registration: 'open' };
    fill('textarea', JSON.stringify({ url: other.url }));
    click('连接');
    await vi.waitFor(() => expect(props.onUseService).toHaveBeenCalledTimes(2));
    expect(props.onUseService).toHaveBeenLastCalledWith({ id: replacementId, url: other.url, label: 'two.test' }, undefined);
    click('添加服务');
    fill('input[type=url]', 'https://TWO.test/');
    fill('.tr-collab-field input[type=text]', '  新服务  ');
    click('连接');
    await vi.waitFor(() => expect(props.onUseService).toHaveBeenCalledTimes(3));
    expect(props.onUseService).toHaveBeenLastCalledWith({ id: replacementId, url: other.url, label: '新服务' }, undefined);
    expect(props.onConnectionsChange).not.toHaveBeenCalled();
  });

  it('已有服务换址需确认，同端点拒绝其他服务标识，失败保留表单', async () => {
    const props = serviceProps();
    const existing = { ...service, account: alice.id };
    component = mount(ServicePanel, { target, props: {
      ...props, directory: selectService(home, existing), activeConnectionId: alice.id, connections: [alice],
    } });
    flushSync();
    click('添加服务');
    fill('textarea', JSON.stringify({ url: other.url, invite: 'once' }));
    replies.service_info = { serviceId: bindingId, registration: 'invite' };
    click('连接');
    await displayed('确认更换');
    expect(props.onUseService).not.toHaveBeenCalled();
    click('取消');
    click('连接');
    await displayed('确认更换');
    props.onUseService.mockRejectedValueOnce(new Error('保存失败'));
    click('确认更换');
    await displayed('保存失败');
    expect(props.onUseService).toHaveBeenCalledWith({ ...existing, url: other.url, certificate: undefined }, 'once');
    click('取消');
    expect(target.querySelector('textarea')?.value).toContain('once');
    replies.service_info = { serviceId: replacementId, registration: 'invite', verifiedCertificate: remote.certificate };
    fill('textarea', JSON.stringify(pair));
    click('连接');
    await displayed('此地址的服务标识与已保存的记录不符。');
    expect(props.onUseService).toHaveBeenCalledOnce();
  });

  it('目录每个服务只显示一次，切换、编辑和移除通过父组件提交', async () => {
    const props = serviceProps();
    const entry = { ...service, account: bob.id };
    component = mount(ServicePanel, { target, props: {
      ...props, directory: { ...home, entries: [...home.entries, entry] }, connections: [alice, bob],
    } });
    flushSync();
    expect(target.querySelectorAll('.tr-connections .tr-collab-row')).toHaveLength(2);
    expect(target.textContent).not.toContain(owner.name);
    click('切换');
    expect(props.onUseService).toHaveBeenCalledWith(entry);
    await vi.waitFor(() => expect(button('切换').disabled).toBe(false));
    expect(target.querySelector('.tr-collab-row-active')?.textContent).toContain('本机内嵌');
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-connections .icon-button')!.click());
    click('编辑备注');
    fill('dialog input', '新版');
    click('保存');
    await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
    expect(props.onRenameService).toHaveBeenCalledWith(entry, '新版');
    expect(props.onUseService).toHaveBeenCalledOnce();
    click('移除服务');
    expect(props.onRemoveService).not.toHaveBeenCalled();
    click('确认移除');
    expect(props.onRemoveService).toHaveBeenCalledWith(entry);
  });

  it('仅列出同端点账户，切换只通过父组件，退出登录只撤销当前会话', async () => {
    const props = serviceProps();
    replies.account_info = { owner: false, hasPassword: true };
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', directory, activeConnectionId: alice.id, connections: [alice, bob, unrelated],
    } });
    flushSync();
    expect(target.querySelector('.tr-current-account')?.textContent).toContain('工作室');
    expect(target.textContent).not.toContain('本机用户');
    expect(target.querySelectorAll('.tr-account-list [role=listitem]')).toHaveLength(1);
    click('切换');
    expect(props.onUseConnection).toHaveBeenCalledWith(bob);
    await openAccountMenu();
    await vi.waitFor(() => expect(button('退出登录').disabled).toBe(false));
    expect(findButton('签发邀请码')).toBeUndefined();
    click('退出登录');
    click('取消');
    const pressBackdrop = () => flushSync(() => {
      target.querySelector('dialog[open]')!.dispatchEvent(new MouseEvent('pointerdown', { bubbles: true }));
    });
    await openAccountMenu();
    click('退出登录');
    pressBackdrop();
    expect(target.querySelector('dialog')).toBeNull();
    expect(props.onConnectionsChange).not.toHaveBeenCalled();
    await openAccountMenu();
    click('退出登录');
    click('确认退出');
    pressBackdrop();
    expect(button('确认退出').disabled).toBe(true);
    await vi.waitFor(() => expect(props.onConnectionsChange).toHaveBeenCalledWith({ type: 'logout', connection: alice }));
    expect(requests.at(-1)).toEqual({ action: 'logout', params: {}, remote });
  });

  it('修改本机资料并签发独立邀请，撤销后清除邀请码', async () => {
    const onProfileUpdated = vi.fn();
    const updated = { ...local, name: '新名字', avatar: 'emoji:茶' };
    const invitation = { ...session, id: 'inv', purpose: 'invite', token: 'invite-only' };
    replies.update_profile = updated;
    replies.credentials = [];
    replies.invite = invitation;
    component = mount(ServicePanel, { target, props: { ...serviceProps(), page: 'account', onProfileUpdated } });
    flushSync();
    await openAccountMenu();
    click('编辑资料');
    fill('input[maxlength="64"]', updated.name);
    flushSync(() => target.querySelector<HTMLButtonElement>('[aria-label="更换头像"]')!.click());
    expect(target.querySelector('dialog[open]')).not.toBeNull();
    expect(target.querySelector('dialog [title="樱花发夹"]')).not.toBeNull();
    expect(target.querySelector('dialog [title="花朵"]')).toBeNull();
    for (const [category, option] of [
      ['发型', '樱花发夹'], ['眼睛', '笑眼'], ['嘴巴', '大笑'], ['肤色', '暖沙'], ['背景', '湖蓝'],
    ]) {
      click(category);
      const selected = target.querySelector<HTMLButtonElement>(`dialog [title="${option}"]`)!;
      flushSync(() => selected.click());
      expect(selected.getAttribute('aria-pressed')).toBe('true');
    }
    click('使用头像');
    const image = target.querySelector<HTMLImageElement>('.tr-avatar-trigger img')!;
    const svg = new DOMParser().parseFromString(decodeURIComponent(image.src.split(',')[1]), 'image/svg+xml');
    expect(svg.documentElement.getAttribute('shape-rendering')).toBe('crispEdges');
    const [left, top, size] = svg.documentElement.getAttribute('viewBox')!.split(' ').map(Number);
    const radius = size / 2;
    const pixels = svg.querySelectorAll('rect[width="1"][height="1"]');
    expect(pixels.length).toBeGreaterThan(0);
    for (const pixel of pixels) {
      const x = Number(pixel.getAttribute('x'));
      const y = Number(pixel.getAttribute('y'));
      expect(Number.isInteger(x) && Number.isInteger(y)).toBe(true);
      const dx = Math.abs(x + 0.5 - left - radius) + 0.5;
      const dy = Math.abs(y + 0.5 - top - radius) + 0.5;
      expect(Math.hypot(dx, dy)).toBeLessThanOrEqual(radius - 1);
    }
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-avatar-trigger')!.click());
    expect(target.querySelector<HTMLImageElement>('dialog .preview img')?.src).toBe(image.src);
    fill('input[aria-label="头像"]', '茶');
    click('使用头像');
    const fileInput = target.querySelector<HTMLInputElement>('.tr-avatar-editor input[type=file]')!;
    const chooseFile = vi.spyOn(fileInput, 'click').mockImplementation(() => {});
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-avatar-camera')!.click());
    expect(chooseFile).toHaveBeenCalledOnce();
    expect(target.querySelector('dialog')).toBeNull();
    click('保存资料');
    await vi.waitFor(() => expect(onProfileUpdated).toHaveBeenCalledOnce());
    expect(target.querySelector('.toast')).toBeNull();
    expect(onProfileUpdated).toHaveBeenCalledWith({ remote: null, connectionId: 'local', profile: updated });
    expect(requests.at(-1)).toEqual({ action: 'update_profile', params: { name: updated.name, avatar: updated.avatar }, remote: null });
    expect(findButton('签发邀请码')).toBeUndefined();
    await unmount(component);
    component = mount(ServicePanel, { target, props: serviceProps() });
    await displayed('签发邀请码');
    expand('邀请码');
    await vi.waitFor(() => expect(requests.at(-1)?.action).toBe('credentials'));
    replies.credentials = [invitation];
    click('签发邀请码');
    await displayed('invite-only');
    vi.mocked(clipboard.writeText).mockRejectedValueOnce(new Error('剪贴板暂不可用'));
    click('复制并关闭');
    await displayed('剪贴板暂不可用');
    expect(target.querySelector('dialog code')?.textContent).toBe('invite-only');
    click('复制并关闭');
    await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
    expect(clipboard.writeText).toHaveBeenLastCalledWith('invite-only');
    replies.credentials = [];
    click('撤销凭证');
    click('确认撤销');
    await vi.waitFor(() => expect(requests.at(-1)?.action).toBe('credentials'));
    expect(requests.at(-2)).toEqual({ action: 'revoke', params: { id: 'inv' }, remote: null });
  });

  it('带邀请码时自动打开注册，按当前服务提交，切换模式清空密码', async () => {
    const props = serviceProps();
    replies.register = { profile: guest, session };
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', directory, activeConnectionId: alice.id, connections: [alice], initialInvite: 'once',
    } });
    await displayed('受邀注册');
    expect(target.querySelector<HTMLInputElement>(invite)?.value).toBe('once');
    expect(target.querySelector('input[type=url]')).toBeNull();
    fill(password, 'old password');
    click('登录账号');
    button('登录账号').dispatchEvent(new KeyboardEvent('keydown', { key: 'End', bubbles: true }));
    expect(document.activeElement).toBe(button('受邀注册'));
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
    click('受邀注册');
    fill(invite, 'new');
    fill(name, guest.name);
    fill(password, 'long password');
    click('注册并登录');
    await vi.waitFor(() => expect(props.onConnectionsChange).toHaveBeenCalledOnce());
    expect(requests.at(-1)).toEqual({
      action: 'register', params: { invite: 'new', name: guest.name, password: 'long password' },
      remote: { url: remote.url, certificate: remote.certificate },
    });
    expect(props.onConnectionsChange).toHaveBeenCalledWith({ type: 'sign-in', connection: expect.objectContaining({ remote, profile: guest }) });
  });

  it('注册切换至新会话后仅展示一次恢复码，不写入连接或在切回时重现', async () => {
    const active = fromStore(writable(alice.id));
    const accounts = fromStore(writable<ServiceConnection[]>([alice]));
    const onConnectionsChange = vi.fn(async (change: ConnectionChange) => {
      flushSync(() => {
        accounts.current = [alice, change.connection];
        active.current = change.connection.id;
      });
    });
    replies.register = { profile: guest, session, recoveryCode: 'register-secret' };
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', directory, initialInvite: 'once', onConnectionsChange,
      get connections() { return accounts.current; },
      get activeConnectionId() { return active.current; },
    } });
    await displayed('受邀注册');
    fill(name, guest.name);
    fill(password, 'long password');
    click('注册并登录');
    await copyAndClose('register-secret');
    expect(onConnectionsChange).toHaveBeenCalledOnce();
    expect(JSON.stringify(onConnectionsChange.mock.calls)).not.toContain('register-secret');
    expect(active.current).toBe(bob.id);
    flushSync(() => active.current = alice.id);
    flushSync(() => active.current = bob.id);
    expect(target.querySelector('dialog')).toBeNull();
  });

  it('注册保存期间切到其他账户，迟到的恢复码不会在任何账户重现', async () => {
    const active = fromStore(writable(''));
    let finish!: () => void;
    const onConnectionsChange = vi.fn(() => new Promise<void>(resolve => { finish = resolve; }));
    replies.register = { profile: guest, session, recoveryCode: 'hidden-secret' };
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', directory, initialInvite: 'once', onConnectionsChange,
      connections: [alice, bob], get activeConnectionId() { return active.current; },
    } });
    await displayed('受邀注册');
    fill(name, guest.name);
    fill(password, 'long password');
    click('注册并登录');
    await vi.waitFor(() => expect(onConnectionsChange).toHaveBeenCalledOnce());
    flushSync(() => active.current = alice.id);
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(target.textContent).not.toContain('hidden-secret');
    flushSync(() => active.current = bob.id);
    expect(target.textContent).not.toContain('hidden-secret');
  });

  it('关闭注册时仍可匿名找回密码，替换恢复码后回到登录表单', async () => {
    const props = serviceProps();
    replies.service_info = { serviceId: bindingId, registration: 'closed', verifiedCertificate: remote.certificate };
    replies.recover_password = { accountId: guest.id, recoveryCode: 'replacement-code' };
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', directory, activeConnectionId: alice.id, connections: [alice],
    } });
    flushSync();
    click('添加账户');
    fill(name, guest.name);
    fill(password, 'unused password');
    click('忘记密码');
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
    fill(password, ' old-code ');
    fill('input[autocomplete="new-password"]', 'replacement password');
    click('重设密码');
    await displayed('使用新密码登录');
    expect(requests.find(item => item.action === 'recover_password')).toEqual({
      action: 'recover_password', params: { name: guest.name, recoveryCode: 'old-code', password: 'replacement password' },
      remote: { url: remote.url, certificate: remote.certificate },
    });
    await copyAndClose('replacement-code');
    expect(props.onConnectionsChange).not.toHaveBeenCalled();
    expect(target.querySelector<HTMLInputElement>(name)?.value).toBe(guest.name);
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
    expect(button('登录').disabled).toBe(false);
  });

  it.each([false, true])('找回当前账户清除旧会话，退出后仍能保存本次恢复码（同步先退出=%s）', async revokedEarly => {
    const active = fromStore(writable(bob.id));
    const saved = fromStore(writable<ServiceConnection[]>([bob]));
    const revoke = vi.fn(async () => {
      flushSync(() => {
        saved.current = [];
        active.current = '';
      });
    });
    let finish!: () => void;
    replies.recover_password = new Promise(resolve => {
      finish = () => resolve({ accountId: guest.id, recoveryCode: 'rotated-secret' });
    });
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', directory, onSessionsRevoked: revoke,
      get connections() { return saved.current; },
      get activeConnectionId() { return active.current; },
    } });
    flushSync();
    click('添加账户');
    fill(name, guest.name);
    click('忘记密码');
    fill(password, 'previous-code');
    fill('input[autocomplete="new-password"]', 'replacement password');
    click('重设密码');
    if (revokedEarly) await revoke();
    finish();
    await copyAndClose('rotated-secret');
    expect(revoke).toHaveBeenCalledWith(guest.id);
    expect(active.current).toBe('');
    expect(button('登录').disabled).toBe(false);
  });

  it('从禁止注册的服务切换到受邀服务时，自动填入邀请码且不沿用旧密码', async () => {
    const selected = fromStore(writable<ServiceDirectory>(home));
    const invitation = fromStore(writable(''));
    replies.service_info = { serviceId: replacementId, registration: 'closed' };
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', activeConnectionId: '',
      get directory() { return selected.current; },
      get initialInvite() { return invitation.current; },
    } });
    await displayed('登录');
    await new Promise(resolve => setTimeout(resolve, 0));
    fill(password, 'old password');
    replies.service_info = { serviceId: bindingId, registration: 'invite', verifiedCertificate: remote.certificate };
    flushSync(() => {
      selected.current = directory;
      invitation.current = 'once';
    });
    await displayed('受邀注册');
    expect(target.querySelector<HTMLInputElement>(invite)?.value).toBe('once');
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
  });

  it('未登录时直接登录，切换空服务忽略旧请求且按新策略隐藏注册', async () => {
    const props = serviceProps();
    const selected = fromStore(writable<ServiceDirectory>(directory));
    let resolveLogin!: (value: unknown) => void;
    replies.login = () => new Promise(resolve => { resolveLogin = resolve; });
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', activeConnectionId: '', get directory() { return selected.current; },
    } });
    await displayed('受邀注册');
    fill(name, owner.name);
    fill(password, 'long password');
    click('登录');
    expect(requests.at(-1)).toEqual({
      action: 'login', params: { name: owner.name, password: 'long password' },
      remote: { url: remote.url, certificate: remote.certificate },
    });
    replies.service_info = { serviceId: replacementId, registration: 'closed' };
    flushSync(() => selected.current = selectService(directory, { id: replacementId, url: other.url, label: '工作' }));
    resolveLogin({ profile: owner, session });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(props.onConnectionsChange).not.toHaveBeenCalled();
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
    expect(target.querySelector<HTMLInputElement>(name)?.value).toBe('');
    expect(findButton('受邀注册')).toBeUndefined();
    expect(findButton('注册账户')).toBeUndefined();
    expect(button('登录').disabled).toBe(false);
  });

  it('开放注册无需邀请码，内嵌普通账户使用独立会话，可切回主人或撤销当前会话', async () => {
    const props = serviceProps();
    const endpoint = { url: EMBEDDED_URL };
    const member = createRemoteConnection(endpoint, { profile: guest, session });
    replies.service_info = { serviceId: bindingId, registration: 'open' };
    replies.register = { profile: guest, session };
    replies.credentials = [session];
    component = mount(ServicePanel, { target, props: { ...props, page: 'account' } });
    flushSync();
    click('添加账户');
    await displayed('注册账户');
    click('注册账户');
    expect(target.querySelector(invite)).toBeNull();
    fill(name, guest.name);
    fill(password, 'long password');
    click('注册并登录');
    await vi.waitFor(() => expect(props.onConnectionsChange).toHaveBeenCalledWith({ type: 'sign-in', connection: member }));
    expect(requests.at(-1)).toEqual({
      action: 'register', params: { name: guest.name, password: 'long password', invite: '' }, remote: endpoint,
    });
    await unmount(component);
    replies.account_info = { owner: false, hasPassword: true };
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', activeConnectionId: member.id, connections: [member],
    } });
    flushSync();
    expect(target.querySelector('.tr-account-list')?.textContent).toContain(local.name);
    const sessions = Array.from(target.querySelectorAll('summary')).find(node => node.textContent?.includes('设备会话'))!;
    sessions.click();
    await displayed('当前设备');
    expect(findButton('重设密码')).toBeUndefined();
    click('撤销凭证');
    click('确认撤销');
    await vi.waitFor(() => expect(props.onConnectionsChange).toHaveBeenCalledWith({ type: 'logout', connection: member }));
    expect(requests.at(-1)).toEqual({ action: 'revoke', params: { id: session.id }, remote: member.remote });
  });

  it('本机主人可设置密码，失败保留表单并清空密码', async () => {
    component = mount(ServicePanel, { target, props: { ...serviceProps(), page: 'account' } });
    await openAccountMenu();
    await displayed('设置密码');
    click('设置密码');
    replies.set_local_password = () => { throw new Error('密码未保存'); };
    fill(password, 'long password');
    click('保存');
    await displayed('密码未保存');
    expect(target.querySelector<HTMLInputElement>(password)?.value).toBe('');
    replies.set_local_password = null;
    fill(password, 'another password');
    click('保存');
    await openAccountMenu();
    await displayed('重设密码');
    expect(requests.at(-1)).toEqual({ action: 'set_local_password', params: { password: 'another password' }, remote: null });
  });

  it('内嵌普通账户用登录会话修改密码，重设和轮换恢复码须先确认', async () => {
    const member = createRemoteConnection({ url: EMBEDDED_URL }, { profile: guest, session });
    replies.account_info = { owner: false, hasPassword: true };
    replies.renew_recovery_code = { recoveryCode: 'member-secret' };
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', activeConnectionId: member.id, connections: [member],
    } });
    await openAccountMenu();
    await displayed('修改密码');
    click('修改密码');
    fill('input[autocomplete="current-password"]', 'old password');
    fill('input[autocomplete="new-password"]', 'changed password');
    click('保存');
    await vi.waitFor(() => expect(target.querySelector('.tr-subpage')).toBeNull());
    expect(requests.at(-1)).toEqual({
      action: 'change_password', params: { oldPassword: 'old password', password: 'changed password' },
      remote: member.remote,
    });
    await openAccountMenu();
    click('修改密码');
    click('重新生成恢复码');
    clickDialog('取消');
    expect(requests.some(item => item.action === 'renew_recovery_code')).toBe(false);
    click('重新生成恢复码');
    clickDialog('确认生成');
    await copyAndClose('member-secret');
    expect(requests.at(-1)).toEqual({ action: 'renew_recovery_code', params: {}, remote: member.remote });
    click('在此设备重设密码');
    expect(target.querySelector('input[autocomplete="current-password"]')).toBeNull();
    fill(password, 'reset password');
    click('重设密码');
    expect(requests.some(item => item.action === 'reset_password')).toBe(false);
    clickDialog('确认重设');
    await vi.waitFor(() => expect(target.querySelector('.tr-subpage')).toBeNull());
    expect(requests.at(-1)).toEqual({ action: 'reset_password', params: { password: 'reset password' }, remote: member.remote });
  });

  it('切换服务后丢弃迟到的密码恢复回执，即使再切回也不显示恢复码', async () => {
    const selected = fromStore(writable(directory));
    let finish!: (value: { recoveryCode: string }) => void;
    replies.recover_password = new Promise(resolve => { finish = resolve; });
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', activeConnectionId: '', get directory() { return selected.current; },
    } });
    await displayed('忘记密码');
    click('忘记密码');
    fill(name, guest.name);
    fill(password, 'old-code');
    fill('input[autocomplete="new-password"]', 'replacement password');
    click('重设密码');
    expect(requests.at(-1)?.action).toBe('recover_password');
    flushSync(() => selected.current = selectService(directory, { id: replacementId, url: other.url, label: '工作' }));
    flushSync(() => selected.current = directory);
    finish({ recoveryCode: 'too-late' });
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(target.querySelector('dialog')).toBeNull();
    expect(target.textContent).not.toContain('too-late');
    expect(button('登录').disabled).toBe(false);
  });

  it('远程登录的内嵌所有者只能凭原密码修改密码', async () => {
    const connection = createRemoteConnection(remote, { profile: local, session });
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', directory, activeConnectionId: connection.id, connections: [connection],
    } });
    await openAccountMenu();
    await displayed('修改密码');
    click('修改密码');
    expect(findButton('在此设备重设密码')).toBeUndefined();
    expect(findButton('重新生成恢复码')).toBeUndefined();
    fill('input[autocomplete="current-password"]', 'old password');
    fill('input[autocomplete="new-password"]', 'changed password');
    click('保存');
    await vi.waitFor(() => expect(target.querySelector('.tr-subpage')).toBeNull());
    expect(requests.at(-1)).toEqual({
      action: 'change_password', params: { oldPassword: 'old password', password: 'changed password' }, remote,
    });
  });

  it('会话列表兼容旧设备，确认后仅撤销其他设备并重新读取当前账户会话', async () => {
    const device = { ...session, deviceName: '工作手机', platform: 'Android', createdAt: 1710000000, lastActiveAt: 1720000000 };
    replies.credentials = [device, { ...session, id: 'legacy-session' }];
    replies.revoke_other_sessions = () => { replies.credentials = [device]; };
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'account', directory, activeConnectionId: alice.id, connections: [alice, bob],
    } });
    flushSync();
    expand('设备会话');
    await displayed('工作手机');
    const row = button('撤销凭证').closest('.tr-collab-row')!;
    expect(row.textContent).toMatch(/工作手机.*当前设备.*Android.*登录时间.*最近活跃/s);
    expect(target.textContent).toContain('legacy-s');
    click('撤销其他设备会话');
    expect(requests.some(item => item.action === 'revoke_other_sessions')).toBe(false);
    clickDialog('确认撤销');
    await vi.waitFor(() => expect(target.textContent).not.toContain('legacy-s'));
    expect(requests.at(-2)).toEqual({ action: 'revoke_other_sessions', params: {}, remote });
    expect(requests.at(-1)).toEqual({ action: 'credentials', params: {}, remote });
    expect(target.textContent).toContain('当前设备');
    expect(findButton('撤销其他设备会话')).toBeUndefined();
  });

  it('输入本人姓名才能确认注销，成功后只移除当前登录', async () => {
    const props = serviceProps();
    replies.account_info = { owner: false, hasPassword: true };
    replies.account_closure = { version: 'v1', topics: [
      { id: 'private', name: '私人笔记', members: [] },
      { id: 'shared', name: '协作', members: [{ ...owner, disabled: false }] },
      { id: 'old', name: '过期', members: [{ ...local, disabled: true }] },
    ] };
    replies.close_account = null;
    component = mount(ServicePanel, { target, props: {
      ...props, page: 'account', directory, activeConnectionId: bob.id, connections: [alice, bob],
    } });
    await openAccountMenu();
    await displayed('注销账户');
    expect(Array.from(target.querySelectorAll('[role="menuitem"]'), item => item.textContent?.trim()))
      .toEqual(['修改密码', '编辑资料', '退出登录', '注销账户']);
    click('注销账户');
    await displayed('将删除 1 个私有主题');
    expect(target.textContent).toContain('处理 2 个共享主题');
    const menus = target.querySelectorAll<HTMLSelectElement>('dialog select');
    expect(menus[0].value).toBe('');
    expect(menus[1].options).toHaveLength(2);
    fill('dialog input', guest.name);
    expect(button('确认注销').disabled).toBe(true);
    for (const [index, choice] of [owner.id, 'delete'].entries()) {
      menus[index].value = choice;
      flushSync(() => menus[index].dispatchEvent(new Event('change', { bubbles: true })));
    }
    fill('dialog input', owner.name);
    expect(button('确认注销').disabled).toBe(true);
    fill('dialog input', guest.name);
    clickDialog('确认注销');
    await vi.waitFor(() => expect(props.onConnectionsChange).toHaveBeenCalledWith({ type: 'logout', connection: bob }));
    expect(requests.at(-1)).toEqual({
      action: 'close_account', remote: bob.remote,
      params: { version: 'v1', choices: { shared: { action: 'transfer', account: owner.id }, old: { action: 'delete' } } },
    });
  });

  async function expandGuest() {
    await displayed(guest.name);
    expect(findButton('禁用账户')).toBeUndefined();
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-subpage button[aria-expanded="false"]')!.click());
  }

  it('用户管理只列其他用户，禁用和撤销全部会话成功后清除目标账户的本机登录', async () => {
    const onSessionsRevoked = vi.fn();
    replies.users = [owner, guest, agent].map(profile => ({ profile, disabled: false }));
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), directory, activeConnectionId: alice.id, connections: [alice, bob], onSessionsRevoked,
    } });
    await displayed('用户管理');
    click('用户管理');
    expect(target.querySelector('.tr-subpage h3')?.textContent).toBe('用户管理');
    await expandGuest();
    await displayed('禁用账户');
    expect(requests.at(-1)).toEqual({ action: 'users', params: {}, remote });
    expect(target.textContent).toContain(guest.name);
    expect(target.textContent).not.toContain(owner.name);
    expect(target.textContent).not.toContain(agent.name);
    click('禁用账户');
    expect(requests.at(-1)?.action).toBe('users');
    replies.set_user_disabled = () => { throw new Error('禁用失败'); };
    clickDialog('确认禁用');
    await displayed('禁用失败');
    expect(onSessionsRevoked).not.toHaveBeenCalled();
    clickDialog('取消');
    await expandGuest();
    click('禁用账户');
    expect(target.textContent).not.toContain('禁用失败');
    replies.set_user_disabled = null;
    clickDialog('确认禁用');
    await displayed('已禁用');
    await expandGuest();
    expect(findButton('撤销全部会话')).toBeUndefined();
    await displayed('启用账户');
    expect(requests.at(-1)).toEqual({ action: 'set_user_disabled', params: { account: guest.id, disabled: true }, remote });
    expect(onSessionsRevoked).toHaveBeenCalledWith(guest.id);
    click('启用账户');
    expect(requests.at(-1)?.params).toEqual({ account: guest.id, disabled: true });
    clickDialog('确认启用');
    await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
    await expandGuest();
    await displayed('禁用账户');
    expect(requests.at(-1)).toEqual({ action: 'set_user_disabled', params: { account: guest.id, disabled: false }, remote });
    expect(onSessionsRevoked).toHaveBeenCalledOnce();
    click('撤销全部会话');
    expect(requests.at(-1)?.action).toBe('set_user_disabled');
    clickDialog('确认撤销');
    await vi.waitFor(() => expect(onSessionsRevoked).toHaveBeenCalledTimes(2));
    expect(onSessionsRevoked).toHaveBeenLastCalledWith(guest.id);
    expect(requests.at(-1)).toEqual({ action: 'revoke_user_sessions', params: { account: guest.id }, remote });
  });

  it('切到无管理权的服务立即隐藏用户管理，忽略前一个服务的撤销回执', async () => {
    const onSessionsRevoked = vi.fn();
    const selected = fromStore(writable(directory));
    const active = fromStore(writable(alice.id));
    let finish!: () => void;
    replies.users = [{ profile: guest, disabled: false }];
    replies.revoke_user_sessions = new Promise<void>(resolve => { finish = resolve; });
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), connections: [alice, unrelated], onSessionsRevoked,
      get directory() { return selected.current; }, get activeConnectionId() { return active.current; },
    } });
    await displayed('用户管理');
    click('用户管理');
    expect(target.querySelector('.tr-subpage h3')?.textContent).toBe('用户管理');
    await expandGuest();
    await displayed('撤销全部会话');
    click('撤销全部会话');
    clickDialog('确认撤销');
    expect(requests.at(-1)?.action).toBe('revoke_user_sessions');
    replies.account_info = { owner: false, hasPassword: true };
    flushSync(() => {
      selected.current = selectService(directory, { id: replacementId, url: other.url, label: '工作' });
      active.current = unrelated.id;
    });
    finish();
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(target.textContent).not.toContain('用户管理');
    expect(target.textContent).not.toContain(guest.name);
    expect(requests.filter(item => item.action === 'users')).toHaveLength(1);
    expect(onSessionsRevoked).not.toHaveBeenCalled();
  });

  it('当前服务所有者可切换注册策略，未登录禁用 Agent 自动注册', async () => {
    const props = serviceProps();
    component = mount(ServicePanel, { target, props: {
      ...props, directory, activeConnectionId: alice.id, connections: [alice],
    } });
    await displayed('注册策略');
    expect(button('开放注册').closest('details')?.open).toBe(false);
    expand('注册');
    click('开放注册');
    await vi.waitFor(() => expect(button('开放注册').getAttribute('aria-pressed')).toBe('true'));
    expect(requests.at(-1)).toEqual({ action: 'set_registration_policy', params: { registration: 'open' }, remote });
    await unmount(component);
    replies.topic_service_info = { running: false, lan: false, urls: [] };
    component = mount(ServicePanel, { target, props: {
      ...props, desktop: true, directory, activeConnectionId: '', agentRegistrationEnabled: true, onSetAgentRegistration: vi.fn(),
    } });
    await displayed('仅本机');
    expand('注册');
    expect(findButton('开放注册')).toBeUndefined();
    expect(target.querySelector('#agent-auto-registration')).toMatchObject({ checked: false, disabled: true });
  });

  it('远端邀请二维码与单独复制的邀请码一致，不包含账户凭据', async () => {
    vi.stubGlobal('crypto', webcrypto);
    const invitation = { ...session, id: 'inv', purpose: 'invite', token: 'once' };
    replies.invite = invitation;
    replies.credentials = [invitation];
    component = mount(ServicePanel, { target, props: {
      ...serviceProps(), page: 'services', directory, activeConnectionId: alice.id, connections: [alice],
    } });
    await displayed('签发邀请码');
    expand('邀请码');
    click('签发邀请码');
    await vi.waitFor(() => expect(button('复制邀请信息').disabled).toBe(false));
    click('复制邀请信息');
    const text = JSON.stringify({ ...pair, invite: 'once' });
    expect(QRCode.toDataURL).toHaveBeenCalledWith(text, expect.anything());
    expect(clipboard.writeText).toHaveBeenCalledWith(text);
    await vi.waitFor(() => expect(button('复制邀请码并关闭').disabled).toBe(false));
    click('复制邀请码并关闭');
    await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
    expect(clipboard.writeText).toHaveBeenLastCalledWith('once');
  });
});

describe('共享成员', () => {
  it('错误服务或账户不读取成员，非所有者不显示授权操作', async () => {
    const connection = fromStore(writable(other as RemoteService));
    const actor = fromStore(writable(guest));
    component = mount(SharePanel, { target, props: {
      ...topic, get remote() { return connection.current; }, get currentProfile() { return actor.current; },
    } });
    await displayed('当前账户与主题所属连接不匹配');
    connection.current = remote;
    await vi.waitFor(() => expect(requests.length).toBe(2));
    expect(requests.every(item => item.action === 'profile')).toBe(true);
    replies.role = 'editor';
    actor.current = owner;
    await displayed('只有主题所有者');
    expect(findButton('添加成员')).toBeUndefined();
    expect(requests.some(item => item.action === 'member_candidates')).toBe(false);
  });

  it('添加评论者，修改失败时还原权限并保留错误，移除显式发送 null', async () => {
    const onMembersChange = vi.fn();
    replies.member_candidates = [guest, { ...guest, id: 'w', name: '小云' }];
    component = mount(SharePanel, { target, props: { ...topic, remote, onMembersChange } });
    await displayed('添加成员');
    click('选择账户');
    fill('#share-account-listbox input', '林');
    expect(target.querySelectorAll('#share-account-results [role=option]')).toHaveLength(1);
    expect(button('添加成员').disabled).toBe(true);
    const result = target.querySelector<HTMLButtonElement>('#share-account-results [role=option]')!;
    expect(result.querySelector('.tr-collab-avatar')).not.toBeNull();
    flushSync(() => result.click());
    expect(target.querySelector('#share-account .tr-collab-avatar')).not.toBeNull();
    click('只读');
    click('评论');
    click('添加成员');
    await displayed('移除');
    expect(requests).toContainEqual({ action: 'set_member', remote, params: { topic: 't', account: 'v', role: 'commenter' } });
    replies.set_member = () => { throw { code: 'TOPIC_NETWORK', message: '连接不可用' }; };
    const select = target.querySelector<HTMLButtonElement>('#share-role-v')!;
    flushSync(() => select.click());
    flushSync(() => target.querySelector<HTMLButtonElement>('#share-role-v-listbox [data-value=editor]')!.click());
    await vi.waitFor(() => expect(target.querySelector('.toast')?.textContent).toContain('连接不可用'));
    expect(select.value).toBe('commenter');
    replies.set_member = null;
    click('移除');
    await vi.waitFor(() => expect(onMembersChange).toHaveBeenLastCalledWith([{ profile: owner, role: 'owner' }]));
    expect(requests).toContainEqual({ action: 'set_member', remote, params: { topic: 't', account: 'v', role: null } });
  });

  it('切换主题后不使用前一主题迟到的账户查询结果', async () => {
    const id = fromStore(writable('t'));
    let resolveUsers!: (profiles: Profile[]) => void;
    replies.member_candidates = new Promise<Profile[]>(resolve => { resolveUsers = resolve; });
    component = mount(SharePanel, { target, props: { ...topic, remote, get topicId() { return id.current; } } });
    await displayed('添加成员');
    replies.member_candidates = [];
    flushSync(() => { id.current = 'next'; });
    await displayed('暂无可邀请账户');
    resolveUsers([guest]);
    await new Promise(resolve => setTimeout(resolve, 0));
    expect(requests.some(item => item.action === 'set_member')).toBe(false);
    expect(target.textContent).not.toContain(guest.name);
  });
});

describe('Agent 管理', () => {
  function expectConnectionGuide(guide: string, configure: string) {
    expect(guide).toContain(agent.name);
    expect(guide.match(/^\d+\. .+$/gm)).toEqual(['1. 配置 MCP', '2. 核验身份', '3. 配置主动通知']);
    expect(guide).toContain('taskrail_profile');
    expect(guide).toMatch(/\bkind\b.*\bagent\b/);
    expect(guide).toMatch(/\bid\b.*\ba\b/);
    expect(guide).toMatch(/taskrail-agent notify adapters(?! --help)/);
    expect(guide).toContain('适配器');
    expect(guide).toContain('taskrail-agent notify adapters --help');
    expect(guide).toMatch(/\bconfig\b/);
    expect(guide.split('\n')).toContain(configure);
    expect(guide).toContain('notifyCode');
    expect(guide).toContain('--state authorization');
    expect(guide).toContain('--state unsupported');
    expect(guide).not.toMatch(/adapter\.json|conversationKey|idempotencyKey|taskrail_inbox|taskrail_ack/);
    expect(guide).not.toMatch(/Webhook|\{\{message\}\}/i);
  }

  it('仅在接入 MCP 页自动更新当前 Agent 的主动通知状态', async () => {
    vi.useFakeTimers();
    const next = { ...grant, profile: { ...agent, id: 'b', name: '小青' } };
    replies.agents = [next, { ...grant, notificationStatus: 'verified' }];
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed('小墨');
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-agent-choice[aria-label^="小墨"]')!.click());
    await vi.advanceTimersByTimeAsync(2000);
    expect(requests.some(item => item.action === 'agent_binding')).toBe(false);
    expect(target.querySelector('.tr-mcp-status')).toBeNull();
    click('接入 MCP');
    await displayed('尚未接入');
    expect(target.querySelector('.tr-mcp-status')?.textContent).not.toContain('主动通知');
    const paired = { state: 'paired', bindingId, expires: null };
    const states = [
      ['authorization', '主动通知需要授权'],
      ['unsupported', '宿主不支持主动通知'],
      ['verifying', '主动通知等待验证'],
      ['verified', '主动通知正常'],
      ['error', '主动通知连接异常'],
      ['pending', '主动通知待配置'],
    ] as const;
    for (const [notificationStatus, label] of states) {
      replies.agent_binding = { ...paired, notificationStatus };
      await vi.advanceTimersByTimeAsync(2000);
      expect(target.querySelector('.tr-mcp-status [role=status]')?.textContent).toContain(label);
    }
    click('Streamable HTTP');
    replies.agent_binding = { ...httpBinding, notificationStatus: 'verified' };
    await vi.advanceTimersByTimeAsync(2000);
    expect(target.querySelector('.tr-mcp-status')?.textContent).toContain('主动通知正常');
    expect(requests.filter(item => item.action === 'agents')).toHaveLength(1);
    expect(requests.filter(item => item.action === 'agent_binding').every(item => 'agent' in item.params && item.params.agent === agent.id)).toBe(true);
  });

  it('仅在确认后注销所选 Agent 并切换到相邻个体', async () => {
    const next = { profile: { ...agent, id: 'b', name: '小青' }, rights: { canUse: true, canManage: false } };
    replies.agents = [grant, next];
    const onAgentsChange = vi.fn();
    component = mount(AgentPanel, { target, props: { remote, onAgentsChange } });
    await displayed('小青');
    expect(target.textContent).not.toContain('可使用和管理');
    expect(target.querySelector<HTMLButtonElement>('.tr-agent-choice')?.title).toContain('可使用和管理');
    const choices = target.querySelectorAll<HTMLButtonElement>('.tr-agent-choice');
    const openMenu = (index: number) => flushSync(() => {
      choices[index].dispatchEvent(new MouseEvent('contextmenu', { bubbles: true, cancelable: true }));
    });
    expect(findButton('注销 Agent')).toBeUndefined();
    openMenu(1);
    expect(target.querySelector('[role=menu]')).toBeNull();
    flushSync(() => choices[1].click());
    expect(target.querySelector('.tr-collab-agent-detail')).toBeNull();
    openMenu(0);
    click('注销 Agent');
    expect(target.querySelector('dialog')?.textContent).toContain('「小墨」');
    click('取消');
    expect(requests.some(item => item.action === 'delete_agent')).toBe(false);
    expect(choices[1].getAttribute('aria-pressed')).toBe('true');
    flushSync(() => choices[0].click());
    openMenu(0);
    click('注销 Agent');
    replies.delete_agent = () => { throw new Error('请先结束委托'); };
    click('确认注销');
    await vi.waitFor(() => expect(target.querySelector('dialog .toast > span')?.textContent).toBe('请先结束委托'));
    expect(target.querySelector('dialog [role=alert]')).toBeNull();
    delete replies.delete_agent;
    click('确认注销');
    await vi.waitFor(() => expect(target.querySelectorAll('.tr-agent-choice')).toHaveLength(1));
    expect(requests).toContainEqual({ action: 'delete_agent', params: { agent: 'a' }, remote });
    expect(onAgentsChange).toHaveBeenLastCalledWith([next]);
    expect(findButton('注销 Agent')).toBeUndefined();
  });

  it('新建个体，轮换并吊销凭证，为用户单独授予管理权', async () => {
    replies.agents = [];
    replies.provision_agent = agent;
    replies.rotate_agent_session = () => {
      replies.agent_binding = httpBinding;
      return { profile: agent, session: { ...session, token: 'rotated' } };
    };
    replies.agent_grant_candidates = [guest, { ...guest, id: 'w', name: '小云' }];
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed('当前服务下暂无 Agent');
    replies.agents = [{ ...grant, hasValidCredential: false }];
    click('新建 Agent');
    const preview = target.querySelector('.tr-avatar-trigger img')?.getAttribute('src');
    expect(preview).toMatch(/^data:image\/svg\+xml,/);
    fill('input[placeholder*="小墨"]', '小墨');
    expect(target.querySelector('.tr-avatar-trigger img')?.getAttribute('src')).toBe(preview);
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-avatar-trigger')!.click());
    click('清除头像');
    expect(target.querySelector('.tr-avatar-trigger img')).not.toBeNull();
    flushSync(() => target.querySelector<HTMLButtonElement>('.tr-avatar-trigger')!.click());
    expect(target.querySelector('dialog [title="樱花发夹"]')).toBeNull();
    for (const [category, label] of [['形状', '云朵'], ['眼睛', '眨眼'], ['颜色', '湖蓝']]) {
      click(category);
      flushSync(() => target.querySelector<HTMLButtonElement>(`dialog [title="${label}"]`)!.click());
    }
    click('使用头像');
    expect(target.querySelector('.tr-avatar-trigger img')?.getAttribute('src')).toMatch(/^data:image\/svg\+xml,/);
    click('创建 Agent');
    await displayed('已创建「小墨」');
    expect(requests.find(request => request.action === 'provision_agent')?.params)
      .toMatchObject({ avatar: 'avatar:agent:cloud:wink:blue' });
    clickDialog('稍后接入');
    expect(requests.map(request => request.action)).not.toContain('issue_agent_pairing');
    expect(requests.map(request => request.action)).not.toContain('rotate_agent_session');
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(target.querySelector('.tr-subpage')).toBeNull();
    expect(target.querySelector('.tr-agent-choice')?.getAttribute('aria-pressed')).toBe('true');
    const credentials = button('手动配置 HTTP').closest('details')!;
    expect(credentials.open).toBe(false);
    credentials.querySelector('summary')!.click();
    expect(credentials.open).toBe(true);
    expect(credentials.querySelector('[role=status]')?.textContent).toContain('无有效凭证');
    click('手动配置 HTTP');
    await displayed('尚未生成');
    click('生成凭证');
    await displayed('rotated');
    vi.mocked(clipboard.writeText).mockRejectedValueOnce(new Error('剪贴板暂不可用'));
    clickDialog('复制并关闭');
    await displayed('剪贴板暂不可用');
    expect(target.querySelector('dialog[open] code')?.textContent).toBe('rotated');
    await copyAndClose('rotated');
    expect(target.querySelector('.tr-mcp-source')?.textContent).toContain('Bearer <AGENT_TOKEN>');
    expect(target.querySelector('.tr-mcp-source')?.textContent).not.toContain('rotated');
    click('预览');
    const instructions = target.querySelector('dialog .tr-mcp-guide-text')!.textContent!;
    expectConnectionGuide(instructions, 'taskrail-agent notify configure --http');
    expect(instructions).toContain(remote.url + '/mcp');
    expect(instructions).toContain('Bearer <AGENT_TOKEN>');
    expect(instructions).toContain('TASKRAIL_AGENT_URL');
    expect(instructions).toContain('TASKRAIL_AGENT_TOKEN');
    expect(instructions).toContain('TASKRAIL_AGENT_CERTIFICATE');
    expect(instructions).not.toMatch(/rotated|taskrail_pair|--binding/);
    clickDialog('复制接入指引');
    await displayed('已复制指引，请在宿主中单独配置登录凭证。');
    expect(clipboard.writeText).toHaveBeenLastCalledWith(instructions);
    click('STDIO');
    expect(target.querySelector('.tr-mcp-panel')?.textContent).toContain('已有 HTTP 凭证');
    expect(target.querySelector('.tr-mcp-panel')?.textContent).not.toContain('复制接入指引');
    click('查看 HTTP');
    click('轮换凭证');
    expect(requests.filter(request => request.action === 'rotate_agent_session')).toHaveLength(1);
    clickDialog('确认轮换');
    await copyAndClose('rotated');
    flushSync(() => target.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click());
    click('吊销');
    click('确认吊销');
    await vi.waitFor(() => expect(target.querySelector('dialog')).toBeNull());
    expect(target.querySelector('.tr-collab-status')).toBeNull();
    expect(credentials.open).toBe(true);
    expect(credentials.querySelector('[role=status]')?.textContent).toContain('无有效凭证');
    expect(findButton('吊销', credentials)).toBeUndefined();
    expect(target.querySelector('.toast')?.textContent).toContain('已吊销登录凭证');
    click('更改名称或头像');
    fill('.tr-subpage input[type=text]', '文档助手');
    replies.update_agent = { ...agent, name: '文档助手' };
    click('保存资料');
    await displayed('文档助手');
    expect(target.querySelector('.tr-subpage')).toBeNull();
    expect(target.querySelector('.tr-collab-status')).toBeNull();
    expect(target.querySelector('.tr-agent-choice')?.textContent).toContain('文档助手');
    const permissions = button('添加成员').closest('details')!;
    expect(permissions.open).toBe(false);
    permissions.querySelector('summary')!.click();
    click('添加成员');
    await displayed('选择账户');
    expect(button('授予权限').disabled).toBe(true);
    click('选择账户');
    fill('#grant-account-listbox input', '林');
    const options = target.querySelectorAll<HTMLButtonElement>('#grant-account-results [role=option]');
    expect(options).toHaveLength(1);
    flushSync(() => options[0].click());
    expect(target.querySelector('#grant-account .tr-collab-avatar')).not.toBeNull();
    const [use, manage] = target.querySelectorAll<HTMLInputElement>('dialog[open] input[type=checkbox]');
    expect(use.checked).toBe(true);
    expect(manage.checked).toBe(false);
    flushSync(() => use.click());
    expect(button('授予权限').disabled).toBe(true);
    flushSync(() => manage.click());
    replies.agent_grants = [{ profile: guest, rights: { canManage: true, canUse: false } }];
    click('授予权限');
    await vi.waitFor(() => expect(permissions.textContent).toContain('小林'));
    expect(permissions.open).toBe(true);
    expect(target.querySelector('dialog')).toBeNull();
    expect(requests).toContainEqual({ action: 'set_agent_rights', remote, params: {
      agent: 'a', user: 'v', rights: { canManage: true, canUse: false },
    } });
  });

  it('新建后可直接复制一次性指引并附同机 Windows 备用路径', async () => {
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    const executable = 'C:\\Program Files\\Taskrail\\bin\\taskrail-agent.exe';
    replies.cli_agent_path = executable;
    const expires = Math.floor(Date.now() / 1000) + 600;
    replies.agents = [];
    replies.provision_agent = () => {
      replies.agents = [{ ...grant, hasValidCredential: false }];
      return agent;
    };
    replies.issue_agent_pairing = { bindingId, code: 'one-time-code', expires };
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed('当前服务下暂无 Agent');
    click('新建 Agent');
    fill('.tr-subpage input[type=text]', agent.name);
    click('创建 Agent');
    await displayed('已创建「小墨」');
    expect(requests.some(item => item.action === 'issue_agent_pairing')).toBe(false);
    clickDialog('复制接入指引');
    await displayed('已复制指引，请发送给目标 Bot。');
    expect(requests).toContainEqual({ action: 'issue_agent_pairing', remote, params: { agent: 'a' } });
    expect(invoke).toHaveBeenCalledWith('cli_agent_path');
    const guide = vi.mocked(clipboard.writeText).mock.lastCall![0];
    expectConnectionGuide(guide, 'taskrail-agent notify configure --binding ' + bindingId);
    expect(guide).toContain('taskrail-agent mcp --binding ' + bindingId);
    expect(guide).toContain(executable);
    expect(guide).toContain('taskrail_pair');
    expect(guide).toContain('"url": "' + remote.url + '"');
    expect(guide).toContain('"code": "one-time-code"');
    expect(guide).toContain('"certificate": "' + remote.certificate + '"');
    expect(guide).not.toMatch(/已完成配对|--http/);
    expect(guide).not.toMatch(/TASKRAIL_BINDING_KEY|--agent|--url|session/);
    expect(target.textContent).not.toContain('one-time-code');
    expect(target.textContent).not.toContain(executable);
  });

  it('预览脱敏，重复制沿用有效码，确认后取消或撤销接入', async () => {
    vi.useFakeTimers();
    vi.spyOn(navigator, 'userAgent', 'get').mockReturnValue('Windows NT 10.0');
    const dispatch = vi.mocked(invoke).getMockImplementation()!;
    vi.mocked(invoke).mockImplementation(async (command, args) => {
      if (command === 'cli_agent_path') throw '无法定位本机 CLI';
      return dispatch(command, args);
    });
    const expires = Math.floor(Date.now() / 1000) + 600;
    const onAgentsChange = vi.fn();
    replies.agents = [{ ...grant, hasValidCredential: false }];
    replies.issue_agent_pairing = () => {
      replies.agent_binding = { state: 'pending', bindingId, expires };
      return { bindingId, code: 'pairing-secret', expires };
    };
    replies.cancel_agent_pairing = () => { replies.agent_binding = unbound; };
    replies.revoke_agent_session = () => { replies.agent_binding = unbound; };
    component = mount(AgentPanel, { target, props: { remote, onAgentsChange } });
    await displayed('接入 MCP');
    click('接入 MCP');
    await displayed('尚未接入');
    click('预览');
    const preview = target.querySelector('dialog .tr-mcp-guide-text')!;
    expect(preview.textContent).toContain('<仅复制时填入>');
    expect(preview.textContent).not.toContain(remote.certificate);
    expect(requests.some(item => item.action === 'issue_agent_pairing')).toBe(false);
    clickDialog('复制接入指引');
    await displayed('等待接入');
    const original = vi.mocked(clipboard.writeText).mock.lastCall?.[0];
    expect(invoke).toHaveBeenCalledWith('cli_agent_path');
    expect(original).toContain('taskrail-agent mcp --binding ' + bindingId);
    expect(original).not.toContain('无法定位本机 CLI');
    expect(target.querySelector('time')?.textContent).toMatch(/^(09:59|10:00)$/);
    expect(target.querySelector('.tr-mcp-source')?.textContent).toContain('["mcp","--binding","' + bindingId + '"]');
    expect(target.querySelector('.tr-mcp-example .tr-mcp-source')?.closest('details')).toBeNull();
    expect(target.querySelector('.tr-mcp-example button[aria-label="复制配置示例"]')).not.toBeNull();
    expect(target.textContent).not.toMatch(/凭证保存位置|agent-connections|\.dpapi|stdio\//);
    flushSync(() => target.querySelector<HTMLButtonElement>('button[aria-label="返回"]')!.click());
    click('接入 MCP');
    await displayed('重新复制指引');
    click('重新复制指引');
    await vi.waitFor(() => expect(clipboard.writeText).toHaveBeenCalledTimes(2));
    expect(vi.mocked(clipboard.writeText).mock.lastCall?.[0]).toBe(original);
    expect(requests.filter(item => item.action === 'issue_agent_pairing')).toHaveLength(1);
    click('Streamable HTTP');
    expect(target.textContent).toContain('正在等待 STDIO 配对');
    expect(target.querySelector('.tr-mcp-panel')?.textContent).not.toContain('生成凭证');
    click('查看 STDIO');
    click('取消配对');
    expect(requests.some(item => item.action === 'cancel_agent_pairing')).toBe(false);
    clickDialog('继续等待');
    click('取消配对');
    clickDialog('取消配对');
    await displayed('已取消配对。');
    expect(requests).toContainEqual({ action: 'cancel_agent_pairing', remote, params: { agent: 'a', bindingId } });
    click('复制接入指引');
    await displayed('等待接入');
    replies.agent_binding = { state: 'paired', bindingId, expires: null };
    await vi.advanceTimersByTimeAsync(2000);
    await displayed('已接入');
    expect(onAgentsChange.mock.lastCall?.[0][0].hasValidCredential).toBe(true);
    click('撤销接入');
    clickDialog('取消');
    expect(requests.some(item => item.action === 'revoke_agent_session')).toBe(false);
    click('撤销接入');
    clickDialog('确认撤销');
    await displayed('尚未接入');
    expect(onAgentsChange.mock.lastCall?.[0][0].hasValidCredential).toBe(false);
  });

  it('丢失配对码时明确重发，过期后生成另一条指引', async () => {
    vi.useFakeTimers();
    const expires = Math.floor(Date.now() / 1000) + 60;
    replies.agent_binding = { state: 'pending', bindingId, expires };
    replies.issue_agent_pairing = () => {
      replies.agent_binding = { state: 'pending', bindingId: replacementId, expires };
      return { bindingId: replacementId, code: 'replacement', expires };
    };
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed('接入 MCP');
    click('接入 MCP');
    await displayed('重新生成会使旧指引立即失效');
    click('重新生成并复制');
    await displayed('重新复制指引');
    expect(vi.mocked(clipboard.writeText).mock.lastCall?.[0]).toContain(replacementId);
    replies.agent_binding = unbound;
    vi.setSystemTime(expires * 1000);
    await vi.advanceTimersByTimeAsync(2000);
    await displayed('一次性凭证已过期');
    const renewedExpiry = Math.floor(Date.now() / 1000) + 600;
    replies.issue_agent_pairing = { bindingId, code: 'renewed', expires: renewedExpiry };
    click('重新生成并复制');
    await displayed('等待接入');
    expect(vi.mocked(clipboard.writeText).mock.lastCall?.[0]).toContain('renewed');
    expect(vi.mocked(clipboard.writeText).mock.lastCall?.[0]).not.toContain('replacement');
  });

  it('本机服务关闭或 HTTPS 缺证书时阻止签发配对码', async () => {
    const connection = fromStore(writable<RemoteService | null>(null));
    replies.agent_binding = unbound;
    replies.topic_service_info = { running: false, lan: false, urls: [] };
    component = mount(AgentPanel, { target, props: { get remote() { return connection.current; } } });
    await displayed('接入 MCP');
    click('接入 MCP');
    await displayed('开启本机服务');
    await displayed('尚未接入');
    expect(button('复制接入指引').disabled).toBe(true);
    click('Streamable HTTP');
    expect(button('生成凭证').disabled).toBe(true);
    flushSync(() => { connection.current = other; });
    await displayed('接入 MCP');
    click('接入 MCP');
    await displayed('HTTPS 配对需要服务的 Base64 DER 证书');
    expect(button('复制接入指引').disabled).toBe(true);
    expect(requests.some(item => item.action === 'issue_agent_pairing')).toBe(false);
  });

  it('切换服务后丢弃迟到的配对码', async () => {
    const connection = fromStore(writable<RemoteService>(remote));
    let resolvePairing!: (value: object) => void;
    replies.issue_agent_pairing = new Promise(resolve => { resolvePairing = resolve; });
    component = mount(AgentPanel, { target, props: { get remote() { return connection.current; } } });
    await displayed('接入 MCP');
    click('接入 MCP');
    await displayed('尚未接入');
    click('复制接入指引');
    await vi.waitFor(() => expect(requests.some(item => item.action === 'issue_agent_pairing')).toBe(true));
    flushSync(() => { connection.current = other; });
    resolvePairing({ bindingId, code: 'late-code', expires: Math.floor(Date.now() / 1000) + 600 });
    await vi.waitFor(() => expect(target.querySelector('.tr-subpage')).toBeNull());
    expect(clipboard.writeText).not.toHaveBeenCalled();
    expect(target.textContent).not.toContain('late-code');
  });

  it('取消最后一项权限先确认移除，唯一管理者保留管理权', async () => {
    const manager = { profile: owner, rights: grant.rights };
    replies.agent_grants = [manager, { profile: guest, rights: { canManage: false, canUse: true } }];
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed(guest.name);
    button('添加成员').closest('details')!.querySelector('summary')!.click();
    const lastRight = target.querySelector<HTMLInputElement>('[aria-label="小林 使用权"]')!;
    expect(target.querySelector<HTMLInputElement>('[aria-label="小满 管理权"]')!.disabled).toBe(true);
    expect(button('移除').disabled).toBe(true);
    flushSync(() => lastRight.click());
    expect(lastRight.checked).toBe(true);
    click('取消');
    expect(requests.some(request => request.action === 'set_agent_rights')).toBe(false);
    flushSync(() => lastRight.click());
    replies.agent_grants = [manager];
    click('确认移除');
    await vi.waitFor(() => expect(target.textContent).not.toContain(guest.name));
    expect(requests).toContainEqual({ action: 'set_agent_rights', remote, params: {
      agent: 'a', user: 'v', rights: { canManage: false, canUse: false },
    } });
  });

  it('管理权被服务端收回时立即清除之前显示的凭证和授权操作', async () => {
    replies.rotate_agent_session = { profile: agent, session: { ...session, token: 'secret' } };
    component = mount(AgentPanel, { target, props: { remote } });
    await displayed('接入 MCP');
    click('接入 MCP');
    click('Streamable HTTP');
    await displayed('生成凭证');
    click('生成凭证');
    await displayed('secret');
    replies.agent_binding = () => { throw { code: 'TOPIC_FORBIDDEN', message: '无权执行此操作' }; };
    await vi.waitFor(() => expect(target.querySelector('.toast > span')?.textContent).toBe('无权执行此操作'), { timeout: 3000 });
    expect(target.querySelector('.tr-collab-error')).toBeNull();
    expect(target.textContent).not.toContain('secret');
    expect(target.textContent).not.toContain('成员授权');
  });

  it('切换服务后丢弃迟到的凭证，只有使用权时隐藏管理操作', async () => {
    const connection = fromStore(writable(remote as RemoteService));
    let resolveRotation!: (value: object) => void;
    replies.rotate_agent_session = new Promise(resolve => { resolveRotation = resolve; });
    component = mount(AgentPanel, { target, props: { get remote() { return connection.current; } } });
    await displayed('接入 MCP');
    click('接入 MCP');
    click('Streamable HTTP');
    await displayed('生成凭证');
    click('生成凭证');
    await vi.waitFor(() => expect(requests.some(item => item.action === 'rotate_agent_session')).toBe(true));
    replies.agents = [{ ...grant, rights: { canUse: true, canManage: false } }];
    flushSync(() => { connection.current = other; });
    resolveRotation({ profile: agent, session: { ...session, token: 'late' } });
    await vi.waitFor(() => expect(target.querySelector('.tr-agent-choice')?.getAttribute('title')).toContain('可使用）'));
    expect(target.textContent).not.toContain('late');
    expect(findButton('接入 MCP')).toBeUndefined();
    expect(requests.filter(item => item.action === 'agent_grants').map(item => item.remote)).toEqual([remote]);
  });
});
