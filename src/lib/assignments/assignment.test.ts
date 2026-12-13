import { expect, it, vi } from 'vitest';
import { actionAllowed, assignmentRows, claimAssignment, delegateTask } from './assignment';
import { preferenceKey, readPreferences } from './preferences';
import type { Assignment, DiscussionOptions, Profile } from './types';

const owner: Profile = { kind: 'user', id: 'owner', name: '青', avatar: null };
const agent: Profile = { kind: 'agent', id: 'worker', name: '墨', avatar: null };
const reviewer: Profile = { ...agent, id: 'reviewer' };
const assignment: Assignment = {
  id: 'assignment', task: 'root', topic: 'topic', delegator: owner, agent, reviewer, state: 'delivered',
  autoComplete: false, fence: 1, includeHistory: true, createdAt: 1, updatedAt: 2, timedOut: false,
};
const options: DiscussionOptions = {
  rpc: vi.fn(), topic: 'topic', profile: owner, role: 'editor', serviceId: 'local', deviceId: 'machine',
};

it('委托权限按身份、角色和状态判断，执行者不能自验', async () => {
  expect(actionAllowed('accept', owner, 'viewer', assignment)).toBe(false);
  expect(actionAllowed('accept', owner, 'editor', assignment)).toBe(true);
  expect(actionAllowed('accept', reviewer, 'viewer', assignment)).toBe(true);
  expect(actionAllowed('accept', agent, 'owner', { ...assignment, reviewer: agent })).toBe(false);
  expect(actionAllowed('force_end', owner, 'editor', assignment)).toBe(false);
  expect(actionAllowed('force_end', owner, 'editor', { ...assignment, state: 'cancelling' })).toBe(true);
  const pending = { ...assignment, state: 'pending' } as const;
  await expect(claimAssignment(options, pending)).rejects.toThrow();
  await claimAssignment({ ...options, profile: agent }, pending);
  expect(options.rpc).toHaveBeenCalledExactlyOnceWith('claim', { id: assignment.id });
});

it('受托范围排除祖先与后代，兄弟待办仍可委托，状态只标根行', () => {
  const anchors = ['parent', 'root', 'child', 'sibling'].map((id, index) => ({
    id, parentId: [null, 'parent', 'root', 'parent'][index], from: index, marker: index, to: index + 1,
  }));
  const { rows, groups } = assignmentRows(anchors.map(({ id }) => ({
    task: id, commentCount: 0, assignment: id === 'root' ? { ...assignment, state: 'running' } : null,
  })), anchors, owner, 'owner');
  expect([...rows.values()].map(row => row.canDelegate)).toEqual([false, false, false, true]);
  expect(groups.get('child')?.agent).toBe(agent);
  expect(rows.get('child')?.state).toBeUndefined();
});

it('偏好按服务、账户、主题和设备区分，目录只发给选中的执行 Agent', async () => {
  const prefs = { ...readPreferences(options), reviewer: reviewer.id, workDirs: { worker: 'D:/src' } };
  vi.stubGlobal('localStorage', { getItem: (key: string) => key === preferenceKey(options) ? JSON.stringify(prefs) : null });
  expect(readPreferences(options)).toEqual(prefs);
  for (const patch of [{ serviceId: 'b' }, { topic: 'b' }, { profile: reviewer }, { deviceId: 'b' }]) {
    expect(readPreferences({ ...options, ...patch })).toMatchObject({ reviewer: '', autoComplete: false, workDirs: {} });
  }
  vi.unstubAllGlobals();
  const request = { taskId: 'root', agentId: agent.id, includeHistory: false, context: [{ from: 4, to: 7 }] };
  const agents = [agent, reviewer];
  expect(() => delegateTask(options, agents, { ...prefs, autoComplete: true }, request, 6)).toThrow();
  expect(() => delegateTask(options, agents, { ...prefs, reviewer: agent.id }, request, 6)).toThrow();
  await delegateTask(options, agents, prefs, request, 6);
  expect(options.rpc).toHaveBeenLastCalledWith('delegate', {
    topic: 'topic', task: 'root', agent: agent.id, reviewer: reviewer.id, expectedRevision: 6,
    includeHistory: false, autoComplete: false, context: request.context, workDir: 'D:/src',
  });
});
