import 'fake-indexeddb/auto';
import { IDBFactory } from 'fake-indexeddb';
import { expect, it, vi } from 'vitest';
import { topicAssets } from '../live/assets';
import { migrateTopicCopy } from '../session/migrate-topic';
import { topicResourcePath } from '../session/topic-transfer';
import { BrowserTopicPort } from '../topics/browser';

it('画布图片分块中断不发布正文，重新迁移从首块上传并在完整回执后发布', async () => {
  const bytes = new Uint8Array(256 * 1024 + 20);
  bytes.set([137, 80, 78, 71, 13, 10, 26, 10]);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const id = Buffer.from(digest).toString('hex');
  const asset = { id, path: `.assets/${id}.png`, mimeType: 'image/png' as const, size: bytes.length, created: 1 };
  const canvas = { version: 1, id: 'board', title: '白板', elements: [], files: { image: asset } };
  const text = ['```canvas', JSON.stringify(canvas), '```'].join('\n');
  const doc = { id: crypto.randomUUID(), name: '白板', archived: false, text, anchors: [], revision: 1 };
  const source = { read: vi.fn().mockRejectedValueOnce(new Error('图片缺失')).mockResolvedValue(bytes), put: vi.fn() };
  const topics = new BrowserTopicPort({ indexedDB: new IDBFactory() });
  const targetId = crypto.randomUUID();
  const rpc = vi.fn()
    .mockResolvedValueOnce({ nextOffset: 262144 })
    .mockRejectedValueOnce(new Error('网络中断'))
    .mockResolvedValueOnce({ nextOffset: 262144 })
    .mockResolvedValueOnce({ nextOffset: bytes.length, asset })
    .mockResolvedValueOnce({ asset, base64: Buffer.from(bytes).toString('base64') });
  const target = topicAssets({ rpc }, targetId, topicResourcePath('topics', targetId));
  const migrate = () => migrateTopicCopy(doc, source, topics, target, 'topics', targetId);
  try {
    await expect(migrate()).rejects.toThrow('图片缺失');
    expect(await topics.list()).toEqual([]);
    expect(rpc).not.toHaveBeenCalled();
    await expect(migrate()).rejects.toThrow('网络中断');
    expect(await topics.list()).toEqual([]);
    await migrate();
    expect((await topics.read(targetId)).text).toBe(text);
    const uploads = rpc.mock.calls.filter(([action]) => action === 'put_topic_asset');
    expect(uploads.map(([, params]) => params.offset)).toEqual([0, 262144, 0, 262144]);
    expect(uploads[2][1].uploadId).not.toBe(uploads[0][1].uploadId);
    expect(source.put).not.toHaveBeenCalled();
  } finally {
    await topics.close();
  }
});
