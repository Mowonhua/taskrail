import { actionAllowed, canManage } from './assignment';
import type { Assignment, AssignmentSession, InboxEntry, Profile, Role } from './types';

export function assignmentGroup(item: Assignment, profile: Profile, role: Role) {
  if (actionAllowed('accept', profile, role, item) || item.timedOut && canManage(profile, role, item)) return 0;
  switch (item.state) {
    case 'pending': return profile.id === item.agent.id ? 0 : 2;
    case 'cancelling': return profile.id === item.agent.id ? 0 : 1;
    case 'delivered':
    case 'running': return 1;
    default: return 3;
  }
}

export async function groupedAssignments(session: AssignmentSession) {
  const entries = await session.rpc<Assignment[]>('assignments', {});
  const roles = new Map<string, Role>();
  const groups: Assignment[][] = [[], [], [], []];
  for (const entry of entries) {
    if (session.profile.kind === 'user' && (entry.state === 'delivered' || entry.timedOut) && !roles.has(entry.topic)) {
      roles.set(entry.topic, await session.rpc<Role>('role', { topic: entry.topic }));
    }
    const index = assignmentGroup(entry, session.profile, roles.get(entry.topic) ?? 'viewer');
    groups[index].push(entry);
  }
  return groups;
}

// 导航可先关闭面板。保留同一登录会话下已处理但尚不能累计确认的事件。
export const pendingReads = new WeakMap<AssignmentSession, Set<number>>();

// ack 采用累计游标。只能越过按服务端顺序连续处理的事件，ID 中间可能有其他账户的通知。
export function acknowledgedThrough(entries: readonly InboxEntry[], read: ReadonlySet<number>) {
  let through: number | undefined;
  for (const entry of entries) {
    if (!read.has(entry.id)) break;
    through = entry.id;
  }
  return through;
}
