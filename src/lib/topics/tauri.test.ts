import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { errorMessage } from '../errors';
import {
  createTopicPort,
  isTopicError,
  TauriTopicPort,
  topicErrorCode,
  type TaskAnchor,
  type TopicDocument,
  type TopicErrorCode,
  type TopicSummary,
} from './index';

const native = vi.hoisted(() => ({ invoke: vi.fn() }));
vi.mock('@tauri-apps/api/core', () => ({ invoke: native.invoke }));

const TOPIC_ID = '11111111-1111-4111-8111-111111111111';
const TASK_A = '22222222-2222-4222-8222-222222222222';
const OP_ID = '33333333-3333-4333-8333-333333333333';

beforeEach(() => {
  vi.resetAllMocks();
});

afterEach(() => {
  vi.restoreAllMocks();
});

describe('TauriTopicPort', () => {
  it('按 kernel 约定命名参数调用全部 6 个原生命令并支持只读锚点', async () => {
    const port = createTopicPort(true);
    expect(port).toBeInstanceOf(TauriTopicPort);

    const anchors: readonly TaskAnchor[] = Object.freeze([
      Object.freeze({ id: TASK_A, from: 0, marker: 2, to: 10, parentId: null }),
    ]);
    const summary: TopicSummary = { id: TOPIC_ID, name: '计划', icon: 'emoji:📝', archived: false, revision: 1 };
    const doc: TopicDocument = { ...summary, text: '- [ ] 写单测', anchors: [...anchors] };

    native.invoke
      .mockResolvedValueOnce([summary])
      .mockResolvedValueOnce(doc)
      .mockResolvedValueOnce(doc)
      .mockResolvedValueOnce({ ...doc, revision: 2 })
      .mockResolvedValueOnce({ id: TOPIC_ID, name: '计划二', archived: true, revision: 3 })
      .mockResolvedValueOnce({ id: TOPIC_ID, name: '计划三', archived: true, revision: 4 })
      .mockResolvedValueOnce(undefined);

    expect(await port.list()).toEqual([summary]);
    expect(native.invoke).toHaveBeenNthCalledWith(1, 'list_topics');

    expect(await port.read(TOPIC_ID)).toEqual(doc);
    expect(native.invoke).toHaveBeenNthCalledWith(2, 'read_topic', { id: TOPIC_ID });

    const mutableAnchors: TaskAnchor[] = [{ id: TASK_A, from: 0, marker: 2, to: 10, parentId: null }];
    const creating = port.create({
      id: TOPIC_ID,
      name: '计划',
      icon: 'emoji:📝',
      text: '- [ ] 写单测',
      anchors: mutableAnchors,
    });
    mutableAnchors[0].from = 999;
    expect(await creating).toEqual(doc);
    expect(native.invoke).toHaveBeenNthCalledWith(3, 'create_topic', {
      input: {
        id: TOPIC_ID,
        name: '计划',
        icon: 'emoji:📝',
        text: '- [ ] 写单测',
        anchors: [{ id: TASK_A, from: 0, marker: 2, to: 10, parentId: null }],
      },
    });

    expect(await port.save({
      id: TOPIC_ID,
      expectedRevision: 1,
      operationId: OP_ID,
      text: '- [ ] 写单测',
      anchors,
    })).toEqual({ ...doc, revision: 2 });
    expect(native.invoke).toHaveBeenNthCalledWith(4, 'save_topic', {
      input: {
        id: TOPIC_ID,
        expectedRevision: 1,
        operationId: OP_ID,
        text: '- [ ] 写单测',
        anchors: [{ id: TASK_A, from: 0, marker: 2, to: 10, parentId: null }],
      },
    });

    await port.update({
      id: TOPIC_ID,
      expectedRevision: 2,
      name: '计划二',
      icon: null,
      archived: true,
    });
    expect(native.invoke).toHaveBeenNthCalledWith(5, 'update_topic', {
      input: {
        id: TOPIC_ID,
        expectedRevision: 2,
        name: '计划二',
        icon: null,
        archived: true,
      },
    });

    await port.update({
      id: TOPIC_ID,
      expectedRevision: 3,
      name: '计划三',
      archived: true,
    });
    expect(native.invoke).toHaveBeenNthCalledWith(6, 'update_topic', {
      input: {
        id: TOPIC_ID,
        expectedRevision: 3,
        name: '计划三',
        archived: true,
      },
    });
    const omittedIconPayload = native.invoke.mock.calls[5][1].input as Record<string, unknown>;
    expect('icon' in omittedIconPayload).toBe(false);

    await port.remove(TOPIC_ID, 4);
    expect(native.invoke).toHaveBeenNthCalledWith(7, 'delete_topic', {
      id: TOPIC_ID,
      expectedRevision: 4,
    });
  });

  it('原样保留内核错误码并在原生失败时绝不回退到浏览器存储', async () => {
    const port = createTopicPort(true);
    const openSpy = vi.fn();
    const setItemSpy = vi.fn();
    vi.stubGlobal('indexedDB', { open: openSpy });
    vi.stubGlobal('localStorage', { setItem: setItemSpy, getItem: vi.fn() });

    const codes: TopicErrorCode[] = [
      'TOPIC_CONFLICT',
      'TOPIC_NOT_FOUND',
      'TOPIC_INVALID',
      'TOPIC_LOCKED',
      'TOPIC_FORBIDDEN',
      'TOPIC_EXISTS',
    ];
    for (const code of codes) {
      native.invoke.mockRejectedValueOnce({ code, message: `原生错误:${code}` });
      try {
        await port.read(TOPIC_ID);
        expect.unreachable('expected rejection');
      } catch (error) {
        expect(isTopicError(error)).toBe(true);
        expect(topicErrorCode(error)).toBe(code);
        expect(errorMessage(error)).toBe(`${code}: 原生错误:${code}`);
      }
    }

    native.invoke.mockRejectedValueOnce('ipc disconnected');
    await expect(port.list()).rejects.toMatchObject({
      code: 'TOPIC_IO',
      message: 'ipc disconnected',
    });

    expect(openSpy).not.toHaveBeenCalled();
    expect(setItemSpy).not.toHaveBeenCalled();
  });
});
