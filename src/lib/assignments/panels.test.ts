import { expect, it } from 'vitest';
import { acknowledgedThrough } from './panels';
import type { InboxEntry } from './types';

it('收件箱累计确认不越过未读项，允许服务端 ID 有间隔', () => {
  const entries: InboxEntry[] = [10, 13, 16].map(id => ({
    id, kind: 'mention', createdAt: 1, topic: 'topic', task: 'todo',
    assignmentId: null, commentId: String(id), comments: [],
  }));
  expect(acknowledgedThrough(entries, new Set([13, 16]))).toBeUndefined();
  expect(acknowledgedThrough(entries, new Set([10, 16]))).toBe(10);
  expect(acknowledgedThrough(entries, new Set([10, 13, 16]))).toBe(16);
});
