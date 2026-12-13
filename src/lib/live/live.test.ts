import { webcrypto } from 'node:crypto';
import { describe, it, expect, vi, afterEach } from 'vitest';
import { undo } from '@codemirror/commands';
import { Transaction } from '@codemirror/state';
import { EditorController, getTaskAnchors } from '../editor';
import { applyRemoteDocument, showPresence, subscribeTopic, topicAssets } from './index';

afterEach(() => {
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

const cursor = {
  deviceId: 'd', instanceId: 'i', profile: { name: '同事', id: 'u' },
  revision: 2, anchor: 3, head: 2,
};

describe('活动主题', () => {
  it.each(['本机', '本地的输入超过三个字符', ''])('撤销本人输入「%s」保留远端同文换位', insert => {
    const editor = new EditorController(document.body, { text: '正文\n\n- [ ] 甲\n- [ ] 甲', mode: 'source', onChange() {} });
    const view = editor.view;
    try {
      view.dispatch({ changes: insert ? { from: 0, insert } : { from: 0, to: 1, insert: '原' } });
      const [a, b] = getTaskAnchors(view.state);
      applyRemoteDocument(view, { text: view.state.doc.toString(), anchors: [{ ...a, id: b.id }, { ...b, id: a.id }] });
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('正文\n\n- [ ] 甲\n- [ ] 甲');
      expect(getTaskAnchors(view.state).map(item => item.id)).toEqual([b.id, a.id]);
    } finally { editor.destroy(); }
  });

  it('仅本人输入进入撤销，保留同文换位的身份与反向选区', () => {
    const editor = new EditorController(document.body, { text: '😀原文\n- [ ] 甲\n- [ ] 甲', mode: 'source', onChange() {} });
    const view = editor.view;
    try {
      view.dispatch({ changes: { from: 2, insert: '我' } });
      const text = view.state.doc.toString() + '\n对端';
      const anchors = getTaskAnchors(view.state).map(a => ({ ...a }));
      expect(applyRemoteDocument(view, { text, anchors }, () => false)).toBe(false);
      const dispatch = vi.spyOn(view, 'dispatch');
      expect(applyRemoteDocument(view, { text, anchors })).toBe(true);
      expect(dispatch.mock.calls.at(-1)?.[0]).toMatchObject({ changes: [{ from: text.length - 3, to: text.length - 3, insert: '\n对端' }] });
      expect(undo(view)).toBe(true);
      expect(view.state.doc.toString()).toBe('😀原文\n- [ ] 甲\n- [ ] 甲\n对端');
      const [a, b] = getTaskAnchors(view.state);
      applyRemoteDocument(view, { text: view.state.doc.toString(), anchors: [{ ...a, id: b.id }, { ...b, id: a.id }] });
      expect(getTaskAnchors(view.state).map(item => item.id)).toEqual([b.id, a.id]);
      expect(undo(view)).toBe(false);
      showPresence(view, [cursor, { ...cursor, head: 1 }, { ...cursor, revision: 1 }], 2);
      expect(view.dom.querySelectorAll('.cm-live-caret')).toHaveLength(1);
      view.dispatch({ changes: { from: 0, insert: '行' }, annotations: Transaction.userEvent.of('input') });
      expect(view.dom.querySelector('.cm-live-caret')).toBeNull();
    } finally { editor.destroy(); }
  });

  it('按版本发布选区，收到撤权停止订阅，旧 pull 不触发回调', async () => {
    vi.useFakeTimers();
    const onRole = vi.fn();
    const onPresence = vi.fn();
    const onRevoked = vi.fn();
    const rpc = vi.fn().mockResolvedValue(null);
    const result = { revision: 2, role: 'owner', presence: [cursor, { ...cursor, revision: 3 }], event: 7 };
    const options = {
      topic: 'id', client: { rpc }, selection: () => cursor, revision: () => 2,
      onDocument: vi.fn(), onPresence, onRole, onRevoked,
    };
    rpc.mockResolvedValueOnce(result);
    subscribeTopic(options).stop();
    await vi.advanceTimersByTimeAsync(0);
    expect(onRole).not.toHaveBeenCalled();
    rpc.mockResolvedValueOnce(result);
    const live = subscribeTopic(options);
    live.publish();
    await vi.advanceTimersByTimeAsync(20);
    expect(onPresence).toHaveBeenLastCalledWith([cursor]);
    expect(rpc).toHaveBeenCalledWith('collab_presence', expect.objectContaining({ topic: 'id', revision: 2, anchor: 3, head: 2 }));
    rpc.mockRejectedValueOnce({ code: 'TOPIC_FORBIDDEN' });
    await vi.advanceTimersByTimeAsync(30000);
    expect(onRevoked).toHaveBeenCalledOnce();
    expect(onPresence).toHaveBeenLastCalledWith([]);
    expect(rpc).toHaveBeenLastCalledWith('collab_leave', expect.objectContaining({ topic: 'id' }));
    expect(vi.getTimerCount()).toBe(0);
  });

  it('断线退避，重连后刷新活动，切换期间的旧回执无效', async () => {
    vi.useFakeTimers();
    const rpc = vi.fn().mockRejectedValueOnce({ code: 'TOPIC_NETWORK' });
    const onEvent = vi.fn();
    const onPresence = vi.fn();
    const live = subscribeTopic({
      topic: 'id', client: { rpc }, selection: () => null, revision: () => 1, onEvent, onPresence,
      onDocument: vi.fn(), onRevoked: vi.fn(),
    });
    await vi.advanceTimersByTimeAsync(900);
    expect(rpc).toHaveBeenCalledOnce();
    rpc.mockResolvedValueOnce({ revision: 1, role: 'editor', presence: [], event: 1 });
    await vi.advanceTimersByTimeAsync(100);
    expect(onEvent).toHaveBeenCalledWith(1);
    rpc.mockResolvedValue(null);
    live.stop();
  });
});

it('图片逐块确认偏移，拒绝跨主题、未授权和损坏的字节', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const bytes = new Uint8Array(262150);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const rpc = vi.fn().mockResolvedValueOnce({ nextOffset: 262144 }).mockImplementationOnce(async (_, params) => ({
    nextOffset: bytes.length,
    asset: { id: params.id, path: '.assets/' + params.id + '.png', mimeType: 'image/png', created: 1, size: bytes.length },
  }));
  const port = topicAssets({ rpc }, 'id', 'one');
  const asset = await port.put('one', bytes, 'image/png');
  expect(rpc.mock.calls[1][1]).toMatchObject({ topic: 'id', offset: 262144, uploadId: rpc.mock.calls[0][1].uploadId });
  await expect(port.read('two', asset)).rejects.toMatchObject({ code: 'TOPIC_FORBIDDEN' });
  expect(rpc).toHaveBeenCalledTimes(2);
  rpc.mockRejectedValueOnce({ code: 'TOPIC_FORBIDDEN' });
  await expect(port.read('one', asset)).rejects.toMatchObject({ code: 'TOPIC_FORBIDDEN' });
  expect(rpc).toHaveBeenLastCalledWith('read_topic_asset', { topic: 'id', id: asset.id });
  const base64 = Buffer.from(bytes).toString('base64');
  rpc.mockResolvedValueOnce({ asset, base64 });
  expect(Buffer.compare(await port.read('one', asset), bytes)).toBe(0);
  bytes[30] = 1;
  rpc.mockResolvedValueOnce({ asset, base64: Buffer.from(bytes).toString('base64') });
  await expect(port.read('one', asset)).rejects.toThrow('摘要');
});
