import { beforeEach, describe, expect, it, vi } from 'vitest';
import { invoke, isTauri } from '@tauri-apps/api/core';
import {
  describeService, getTopicServiceInfo, loginAccount, registerAccount, RemoteTopicPort, rpc,
  startTopicService, stopTopicService,
} from './client';
import { ConnectionVault } from './vault';
import { ServiceTopics } from '../session/service-topics';
import { createRemoteConnection, decodeServicePayload, encodeServicePayload, serviceScopeKey } from './connections';
import { restoreDirectory, selectService } from './directory';

vi.mock('@tauri-apps/api/core', () => ({ invoke: vi.fn(), isTauri: vi.fn() }));

beforeEach(() => {
  vi.mocked(invoke).mockReset();
  vi.mocked(isTauri).mockReturnValue(true);
});

describe('原生连接快照', () => {
  const connection = (id: string, token: string, certificate?: string) =>
    createRemoteConnection({ url: 'https://one.test', certificate }, {
      profile: { id, kind: 'user', name: '测试', avatar: null },
      session: { id: 's', purpose: 'session', token, expires: 2_000_000_000 },
    });

  it('旧快照按端点合并多个账户，保留所选身份及没有会话的服务', () => {
    const alice = connection('alice', 'token-a');
    const bob = connection('bob', 'token-b');
    const directory = restoreDirectory(null, [alice, bob], bob.id);
    expect(directory.entries).toHaveLength(2);
    expect(directory.entries[1].account).toBe(bob.id);
    expect(directory.current).toBe(directory.entries[1].id);
    const empty = selectService(directory, { id: crypto.randomUUID(), url: 'https://two.test', label: '空服务' });
    const restored = restoreDirectory(empty, [alice], bob.id);
    expect(restored.current).toBe(empty.current);
    expect(restored.entries[2].account).toBeUndefined();
    expect(restored.entries[1].account).toBe(alice.id);
    expect(JSON.stringify(restored)).not.toContain('token-');
  });

  it('读取失败禁止以空快照覆盖凭据，成功后按调用顺序写回不可变快照', async () => {
    const vault = new ConnectionVault();
    vi.mocked(invoke).mockRejectedValueOnce(new Error('读取失败'));
    await expect(vault.read()).rejects.toThrow('读取失败');
    await vault.write([]);
    expect(invoke).toHaveBeenCalledTimes(1);
    vi.mocked(invoke).mockResolvedValueOnce([]);
    await vault.read();
    let release!: () => void;
    vi.mocked(invoke).mockReturnValueOnce(new Promise(resolve => { release = () => resolve(null); }));
    const remote = connection('local', 'token');
    const first = vault.write([remote]);
    remote.profile.name = '新名字';
    const last = vault.write([]);
    await vi.waitFor(() => expect(invoke).toHaveBeenCalledTimes(3));
    expect(invoke).toHaveBeenLastCalledWith('write_topic_connections', { connections: [connection('local', 'token')] });
    release();
    await Promise.all([first, last]);
    expect(invoke).toHaveBeenLastCalledWith('write_topic_connections', { connections: [] });
  });

  it('虚拟 ID 区分身份与证书且不随凭据轮换，错误作用域的请求不进入 RPC', async () => {
    const id = crypto.randomUUID();
    const cert = 'QUJD'.repeat(3000);
    const original = await ServiceTopics.connect(connection('local', 'first', cert));
    const other = await ServiceTopics.connect(connection('other', 'first', cert));
    const newCert = await ServiceTopics.connect(connection('local', 'first', 'YQ=='));
    const renewed = await ServiceTopics.connect(connection('local', 'new', cert));
    const verified = await ServiceTopics.connect(connection('local', 'new', 'YQ=='), undefined, original.prefix.slice(2, -1));
    expect(verified.virtualId(id)).toBe(original.virtualId(id));
    expect(verified.connectionId).toBe(newCert.connectionId);
    expect(original.virtualId(id)).toBe(renewed.virtualId(id));
    expect(original.virtualId(id)).not.toBe(other.virtualId(id));
    expect(original.virtualId(id)).not.toBe(newCert.virtualId(id));
    expect(original.virtualId(id)).toMatch(/^r_[a-f0-9]{64}_[a-f0-9-]{36}$/);
    await expect(other.read(original.virtualId(id))).rejects.toMatchObject({ code: 'UNAUTHORIZED' });
    expect(() => original.virtualId('../invalid')).toThrow();
    expect(invoke).not.toHaveBeenCalled();
  });
});

describe('协作服务 IPC', () => {
  it('浏览器预览没有本机身份，原生请求保留错误码与消息', async () => {
    vi.mocked(isTauri).mockReturnValue(false);
    await expect(rpc('profile')).rejects.toMatchObject({ code: 'NATIVE_REQUIRED' });
    expect(invoke).not.toHaveBeenCalled();
    vi.mocked(isTauri).mockReturnValue(true);
    const error = { code: 'UNAUTHORIZED', message: '请重新登录。' };
    vi.mocked(invoke).mockRejectedValueOnce(error);
    await expect(rpc('profile')).rejects.toMatchObject(error);
    expect(invoke).toHaveBeenCalledWith('topic_rpc', { request: { action: 'profile', params: {} }, remote: null });
  });

  it('查询与启停命令独立于主题 RPC', async () => {
    await getTopicServiceInfo();
    await startTopicService(true);
    await startTopicService(false);
    await stopTopicService();
    expect(vi.mocked(invoke).mock.calls).toEqual([
      ['topic_service_info'], ['start_topic_service', { lan: true }],
      ['start_topic_service', { lan: false }], ['stop_topic_service'],
    ]);
  });

  it('主题端口固定原始连接，六个动作保留锚点、幂等标识和显式清空图标', async () => {
    const remote = { url: 'https://one.test', token: 's1', certificate: 'YQ==' };
    const initial = { ...remote };
    const port = new RemoteTopicPort(remote);
    remote.url = 'https://two.test';
    remote.token = 's2';
    const anchors = [{ id: 'a', from: 0, marker: 3, to: 7, parentId: null }];
    const create = { id: 't', text: '- [ ] a', name: '记录', anchors };
    const save = { id: 't', expectedRevision: 1, operationId: 'op', text: '- [x] a', anchors };
    const update = { id: 't', expectedRevision: 2, name: '新名称', icon: null, archived: true };
    await port.list();
    await port.read('t');
    await port.create(create);
    await port.save(save);
    await port.update(update);
    await port.remove('t', 3);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      { action: 'list_topics', params: {} },
      { action: 'read_topic', params: { id: 't' } },
      { action: 'create_topic', params: { input: create } },
      { action: 'save_topic', params: { input: save } },
      { action: 'update_topic', params: { input: update } },
      { action: 'delete_topic', params: { id: 't', expectedRevision: 3 } },
    ].map(request => ['topic_rpc', { request, remote: initial }]));
  });

  it('服务信息只保留地址、证书和可选邀请码，拒绝旧配对码与损坏的指纹', async () => {
    const service = { url: 'https://one.test', invite: 'invite' };
    const input = { ...service, code: 'old', token: 'secret' };
    expect(JSON.parse(await encodeServicePayload(input))).toEqual(service);
    expect(decodeServicePayload(JSON.stringify({ ...service, token: 'old' }))).toEqual(service);
    expect(() => decodeServicePayload(JSON.stringify(input))).toThrow();
    expect(() => decodeServicePayload(JSON.stringify({ ...service, invite: 45 }))).toThrow();
    expect(() => decodeServicePayload(JSON.stringify({ ...service, certificate: 'sha256:AA==' }))).toThrow();
    await expect(describeService({ ...service, certificate: 'sha256:AA==' })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    expect(invoke).not.toHaveBeenCalled();
  });

  it('服务探测、注册和登录不发送旧会话或附带的邀请码', async () => {
    const endpoint = { url: 'https://one.test', certificate: 'YQ==' };
    const remote = { ...endpoint, token: 'old' };
    const login = { name: '小满', password: 'long password' };
    const info = { serviceId: crypto.randomUUID(), registration: 'invite', verifiedCertificate: 'YQ==' };
    vi.mocked(invoke).mockResolvedValueOnce(info);
    const input = { ...remote, invite: 'secret' };
    await expect(describeService(input)).resolves.toEqual(info);
    await loginAccount(login, remote);
    await registerAccount({ ...login, invite: 'code' }, remote);
    expect(vi.mocked(invoke).mock.calls).toEqual([
      { action: 'service_info', params: {} },
      { action: 'login', params: login },
      { action: 'register', params: { ...login, invite: 'code' } },
    ].map(request => ['topic_rpc', { request, remote: endpoint }]));
    vi.mocked(invoke).mockResolvedValueOnce({ ...info, verifiedCertificate: null });
    await expect(describeService(remote)).rejects.toMatchObject({ code: 'TOPIC_PROTOCOL' });
    vi.mocked(invoke).mockResolvedValueOnce({ ...info, serviceId: 'legacy:one' });
    await expect(describeService(remote)).rejects.toMatchObject({ code: 'TOPIC_PROTOCOL' });
    vi.mocked(invoke).mockClear();
    for (const url of ['http://one.test', 'https://a:b@one.test', 'https://one.test/a', 'https://one.test?token=x']) {
      await expect(rpc('profile', {}, { ...remote, url })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    }
    expect(invoke).not.toHaveBeenCalled();
  });

  it('服务、固定证书或账户变化隔离数据，轮换会话保持同一作用域', () => {
    const service = { url: 'https://one.test', certificate: 'YQ==' };
    const renewed = { ...service, token: 'new', url: 'https://ONE.test/' };
    expect(serviceScopeKey(service, 'u')).toBe(serviceScopeKey(renewed, 'u'));
    const keys = [
      serviceScopeKey(null, 'local'), serviceScopeKey(service, 'local'), serviceScopeKey(service, 'u'),
      serviceScopeKey({ ...service, certificate: 'Yg==' }, 'u'), serviceScopeKey({ url: 'https://two.test' }, 'u'),
    ];
    expect(new Set(keys).size).toBe(keys.length);
  });
});
