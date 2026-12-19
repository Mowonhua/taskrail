import 'fake-indexeddb/auto';
import { webcrypto } from 'node:crypto';
import { beforeAll, describe, expect, it, vi } from 'vitest';
import { createTaskAnchors } from '../editor/task-anchors';
import { parseDocument } from '../markdown';
import { BrowserTopicPort } from '../topics/browser';
import type { TopicDocument, TopicPort } from '../topics/types';
import { TopicCache } from './cache';
import { OfflineTopicPort } from './offline';

beforeAll(() => vi.stubGlobal('crypto', webcrypto));

const network = { code: 'TOPIC_NETWORK' };

function edit(doc: TopicDocument, text: string, anchors = doc.anchors) {
  return { id: doc.id, text, anchors, operationId: crypto.randomUUID(), expectedRevision: doc.revision };
}

async function fixture(text = '甲\n\n乙') {
  const id = crypto.randomUUID();
  const port = new BrowserTopicPort({ dbName: 'server-' + id });
  const base = await port.create({ id, name: '主题', text, anchors: createTaskAnchors(parseDocument(text)) });
  const rpc = vi.fn().mockResolvedValue('editor');
  const access = { grantId: 'first' };
  const remote: TopicPort = {
    read: async topic => ({ role: await rpc(), ...access, ...await port.read(topic) }),
    save: input => port.save(input),
    list: () => port.list(),
    create: input => port.create(input),
    remove: (topic, revision) => port.remove(topic, revision),
    update: input => port.update(input),
  };
  const options = {
    port: remote, client: { rpc }, scope: id + ':account', onDraft: vi.fn(), onSaved: vi.fn(),
    onConflict: vi.fn(), onRevoked: vi.fn(), onOffline: vi.fn(),
  };
  const topics = new OfflineTopicPort(options);
  await topics.read(id);
  return { id, port, base, rpc, options, topics, access };
}

describe('远端主题缓存', () => {
  it('切换服务时中止正在重放的草稿，迟到的读取不触发上传，切回后可继续重放', async () => {
    const { topics, base, port, id, rpc } = await fixture();
    rpc.mockRejectedValueOnce(network);
    await topics.save(edit(base, '等待切回'));
    let release!: () => void;
    const reading = new Promise<void>(resolve => { release = resolve; });
    rpc.mockImplementationOnce(async () => {
      await reading;
      return 'editor';
    });
    const pending = topics.syncPending();
    try {
      await vi.waitFor(() => expect(rpc).toHaveBeenCalledTimes(3));
      topics.pause();
    } finally { release(); }
    await pending;
    expect(await port.read(id)).toEqual(base);
    expect(await topics.draft(id)).toMatchObject({ text: '等待切回' });
    await topics.syncPending();
    expect((await port.read(id)).text).toBe('等待切回');
  });

  it('离线期间恢复编辑权，同版本也要确认本机草稿，断网重开可见两份', async () => {
    const { topics, base, port, id, rpc, options, access } = await fixture();
    rpc.mockRejectedValueOnce(network);
    await topics.save(edit(base, '离线输入'));
    access.grantId = 'restored';
    const restart = new OfflineTopicPort(options);
    await restart.syncPending();
    expect(await port.read(id)).toEqual(base);
    expect(await restart.draft(id)).toMatchObject({ text: '离线输入' });
    expect(options.onConflict).toHaveBeenCalledOnce();
    rpc.mockRejectedValueOnce(network);
    await new OfflineTopicPort(options).read(id);
    expect(options.onConflict).toHaveBeenCalledTimes(2);
    const saved = vi.spyOn(port, 'save');
    expect(await restart.resolve(id, 1, 'local')).toMatchObject({ text: '离线输入', revision: 2 });
    expect(saved.mock.calls[0][0]).toMatchObject({ expectedGrantId: 'restored' });
  });

  it.each([false, true])('其他窗口刷新同版本授权，旧窗口输入仍绑定原授权（随后读到新版本=%s）', async newer => {
    const { topics, base, port, id, options, access } = await fixture();
    access.grantId = 'restored';
    await new OfflineTopicPort(options).read(id);
    await topics.read(id);
    const latest = newer ? await port.save(edit(base, '甲\n\n新段落')) : base;
    if (newer) await topics.read(id);
    await expect(topics.save(edit(base, '旧窗口输入\n\n乙'))).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    expect(await port.read(id)).toEqual(latest);
    expect(await topics.draft(id)).toMatchObject({ text: '旧窗口输入\n\n乙' });
  });

  it('读不到授权代次时不报告保存成功，也不丢掉本地草稿', async () => {
    const { topics, base, id, port, access } = await fixture();
    access.grantId = '';
    await expect(topics.save(edit(base, '本地输入'))).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    await expect(topics.resolve(id, 1, 'local')).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    expect(await topics.draft(id)).toMatchObject({ text: '本地输入' });
    expect(await port.read(id)).toEqual(base);
  });

  it('旧缓存的草稿缺少授权代次时保留双方，手动选择后再保存', async () => {
    const { topics, base, port, id, options, rpc } = await fixture();
    rpc.mockRejectedValueOnce(network);
    await topics.save(edit(base, '旧稿'));
    const cache = new TopicCache(options.scope);
    const entry = (await cache.get(id))!;
    delete entry.draft!.grantId;
    delete entry.grantId;
    await cache.put(entry);
    const restart = new OfflineTopicPort(options);
    await restart.syncPending();
    expect(await port.read(id)).toEqual(base);
    expect(options.onConflict).toHaveBeenCalledWith(expect.objectContaining({ text: '旧稿' }), base);
    await restart.resolve(id, 1, 'local');
    expect(await port.read(id)).toMatchObject({ text: '旧稿' });
  });

  it('读写间授权变化，事务拒绝后重读并保留草稿，不换用新授权重试', async () => {
    const { topics, base, port, id, options, access } = await fixture();
    const save = vi.spyOn(port, 'save').mockImplementationOnce(async input => {
      expect(input).toMatchObject({ expectedGrantId: 'first' });
      access.grantId = 'restored';
      throw { code: 'TOPIC_CONFLICT' };
    });
    await expect(topics.save(edit(base, '交错输入'))).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    expect(save).toHaveBeenCalledOnce();
    expect(await port.read(id)).toEqual(base);
    expect(options.onConflict).toHaveBeenCalledWith(expect.objectContaining({ text: '交错输入' }), base);
    access.grantId = 'restored-again';
    await expect(topics.resolve(id, 1, 'local')).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    expect(save).toHaveBeenCalledOnce();
  });

  it('离线连续输入和重启后自动合并异段，服务及账户隔离', async () => {
    const { topics, options, base, id, rpc, port } = await fixture();
    rpc.mockRejectedValue(network);
    const first = await topics.save(edit(base, '甲1\n\n乙'));
    expect(first.revision).toBeLessThan(0);
    const second = await topics.save(edit(first, '甲2\n\n乙'));
    const restart = new OfflineTopicPort(options);
    expect(await restart.read(id)).toEqual(second);
    vi.spyOn(port, 'list').mockRejectedValueOnce(network);
    expect(await restart.list()).toMatchObject([{ id, updateOrder: base.updateOrder }]);
    for (const scope of [id + ':other', 'other:account']) {
      const other = new OfflineTopicPort({ ...options, scope });
      await expect(other.read(id)).rejects.toEqual(network);
      expect(await other.draft(id)).toBeNull();
    }
    await port.save(edit(base, '甲\n\n乙2'));
    rpc.mockResolvedValue('editor');
    await restart.syncPending();
    expect(await port.read(id)).toMatchObject({ text: '甲2\n\n乙2', revision: 3 });
    expect(await restart.draft(id)).toBeNull();
    expect(options.onSaved).toHaveBeenCalledOnce();
    expect(options.onOffline).toHaveBeenLastCalledWith(false);
  });

  it('同文换位与段落改动合并，坐标按 UTF16 重建且保留父子身份', async () => {
    const { topics, port, base, id } = await fixture('开头\n\n- [ ] 甲\n- [ ] 甲\n  - [ ] 子');
    const [a, b, c] = base.anchors;
    const anchors = [{ ...a, id: b.id }, { ...b, id: a.id }, { ...c, parentId: a.id }];
    const text = '😀' + base.text;
    await port.save(edit(base, text, base.anchors.map(v => ({
      ...v, from: v.from + 2, to: v.to + 2, marker: v.marker + 2,
    }))));
    const receipt = await topics.save(edit(base, base.text, anchors));
    expect(receipt.revision).toBeLessThan(0);
    expect(receipt.text).toBe(base.text);
    const merged = await topics.read(id);
    expect(merged.text).toBe(text);
    expect(merged.anchors.map(v => v.id)).toEqual([b.id, a.id, c.id]);
    expect(merged.anchors[2]).toMatchObject({ marker: c.marker + 2, parentId: a.id });
  });

  it('同段冲突重开保留双方，选择本地时再次核对对端版本', async () => {
    const { topics, options, base, port, id } = await fixture();
    const external = await port.save(edit(base, '远端'));
    await expect(topics.save(edit(base, '本机'))).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    const restart = new OfflineTopicPort(options);
    expect(await restart.read(id)).toEqual(external);
    expect(await restart.draft(id)).toMatchObject({ text: '本机' });
    const next = await port.save(edit(external, '远端再改'));
    await expect(restart.resolve(id, external.revision, 'local')).rejects.toMatchObject({ code: 'TOPIC_CONFLICT' });
    expect(await port.read(id)).toEqual(next);
    expect(await restart.resolve(id, next.revision, 'local')).toMatchObject({ text: '本机', revision: 4 });
    expect(await restart.draft(id)).toBeNull();
  });

  it('服务端已提交但丢回执，复用同一请求且不回滚后续版本', async () => {
    const { topics, port, id, base, options } = await fixture();
    const write = port.save.bind(port);
    const save = vi.spyOn(port, 'save').mockImplementationOnce(async input => {
      await write(input);
      throw network;
    });
    const request = edit(base, '');
    const local = await topics.save(request);
    expect(local.text).toBe('');
    expect(await topics.save(request)).toEqual(local);
    await expect(topics.save({ ...request, text: '不同输入' })).rejects.toMatchObject({ code: 'TOPIC_INVALID' });
    const latest = await write(edit(await port.read(id), '后续编辑'));
    const restart = new OfflineTopicPort(options);
    expect(await restart.read(id)).toEqual(latest);
    expect(save.mock.calls[1][0]).toEqual({ ...request, expectedGrantId: 'first' });
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
    expect(await restart.draft(id)).toBeNull();
  });

  it('仅改名可续写，保存途中版本变化重读一次，空正文正常提交', async () => {
    const { topics, base, port, id } = await fixture();
    const save = port.save.bind(port);
    vi.spyOn(port, 'save').mockImplementationOnce(async input => {
      await port.update({ id, expectedRevision: 1, name: '新名称', archived: false });
      return save(input);
    });
    const empty = await topics.save(edit(base, ''));
    expect(empty).toMatchObject({ revision: 3, text: '', name: '新名称' });
    expect(await topics.read(id)).toEqual(empty);
  });

  it('服务忙保留原操作，允许重试而不要求处理冲突', async () => {
    const { topics, base, port, id, options } = await fixture();
    const save = vi.spyOn(port, 'save').mockRejectedValueOnce({ code: 'TOPIC_LOCKED' });
    const request = edit(base, '修改');
    await expect(topics.save(request)).rejects.toMatchObject({ code: 'TOPIC_LOCKED' });
    expect(await topics.draft(id)).toMatchObject({ text: '修改' });
    await expect(topics.save(request)).resolves.toMatchObject({ text: '修改', revision: 2 });
    expect(save.mock.calls[0]).toEqual(save.mock.calls[1]);
    expect(options.onConflict).not.toHaveBeenCalled();
  });

  it.each(['TOPIC_INVALID', 'TASK_LOCKED', 'TOPIC_IO'])('%s 不转为离线成功，保留草稿且不自动写回', async code => {
    const { topics, base, port, id, options } = await fixture();
    vi.spyOn(port, 'save').mockRejectedValueOnce({ code });
    await expect(topics.save(edit(base, '本地'))).rejects.toEqual({ code });
    expect(options.onOffline).not.toHaveBeenCalledWith(true);
    await topics.syncPending();
    expect(await topics.draft(id)).toMatchObject({ text: '本地' });
    expect(await topics.read(id)).toEqual(base);
    expect(await topics.resolve(id, base.revision, 'remote')).toEqual(base);
    expect(await topics.draft(id)).toBeNull();
  });

  it.each(['TOPIC_FORBIDDEN', 'TOPIC_NOT_FOUND', 'UNAUTHORIZED'])('%s 清除展示，只有同账户可取回未提交稿', async code => {
    const { topics, base, id, options, rpc } = await fixture();
    rpc.mockRejectedValueOnce({ code });
    await expect(topics.save(edit(base, '草稿'))).rejects.toEqual({ code });
    expect(options.onRevoked).toHaveBeenCalledWith(code === 'UNAUTHORIZED' ? null : id);
    rpc.mockRejectedValue(network);
    const restart = new OfflineTopicPort(options);
    await expect(restart.read(id)).rejects.toEqual(network);
    expect(await restart.draftIds()).toEqual([id]);
    expect(await restart.draft(id)).toMatchObject({ text: '草稿' });
    rpc.mockResolvedValue('editor');
    await restart.syncPending();
    expect(await restart.read(id)).toEqual(base);
  });

  it('降为只读后即使再次授权仍需确认，注销阻断旧实例', async () => {
    const { topics, base, port, id, rpc } = await fixture();
    rpc.mockRejectedValueOnce(network);
    await topics.save(edit(base, '草稿'));
    await topics.noteRole(id, 'viewer');
    await topics.syncPending();
    expect(await topics.read(id)).toEqual(base);
    expect(await port.read(id)).toEqual(base);
    await topics.dispose();
    await expect(topics.read(id)).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
  });

  it.each([1, 2])('恢复为版本 %i 时不覆盖已替换的正文，列表移除后不能离线读取', async revision => {
    const { topics, base, port, id, rpc } = await fixture();
    const saved = await topics.save(edit(base, '最新'));
    rpc.mockRejectedValueOnce(network);
    await topics.save(edit(saved, '待同步'));
    vi.spyOn(port, 'read').mockResolvedValueOnce({ ...base, revision });
    await topics.syncPending();
    expect(await port.read(id)).toEqual(saved);
    expect(await topics.draft(id)).toMatchObject({ text: '待同步' });
    await port.remove(id, saved.revision);
    expect(await topics.list()).toEqual([]);
    rpc.mockRejectedValue(network);
    await expect(topics.read(id)).rejects.toEqual(network);
  });

  it('退出账户时丢弃迟到读取，缓存只保留原账户的草稿', async () => {
    const { topics, base, id, port, options, rpc } = await fixture();
    let release!: (doc: TopicDocument) => void;
    const response = new Promise<TopicDocument>(resolve => { release = resolve; });
    let started!: () => void;
    const reading = new Promise<void>(resolve => { started = resolve; });
    vi.spyOn(port, 'read').mockImplementationOnce(() => { started(); return response; });
    const saving = topics.save(edit(base, '待恢复'));
    await reading;
    const closed = topics.dispose();
    release(base);
    await expect(saving).rejects.toMatchObject({ code: 'SESSION_CHANGED' });
    await closed;
    expect(options.onSaved).not.toHaveBeenCalled();
    expect(await port.read(id)).toEqual(base);
    const next = new OfflineTopicPort(options);
    rpc.mockRejectedValue(network);
    await expect(next.read(id)).rejects.toEqual(network);
    expect(await next.draftIds()).toEqual([id]);
    expect(await next.draft(id)).toMatchObject({ text: '待恢复' });
  });
});
