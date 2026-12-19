import { parseAvatarPreset, presetUrl } from '../avatar-presets';
import type { TaskAnchor } from '../topics/types';
import { message } from './messages';
import type { AssignmentPreferences } from './preferences';
import type {
  Assignment, AssignmentDetail, AssignmentSession, DelegationRequest, DiscussionOptions,
  Profile, Role, TaskActivity,
} from './types';

export type RowAction = 'accept' | 'cancel' | 'force_end' | 'restore_todo';

export function canDelegate(profile: Profile, role: Role) {
  return profile.kind === 'user' && (role === 'editor' || role === 'owner');
}

export function canManage(actor: Profile, role: Role, assignment: Assignment) {
  return canDelegate(actor, role) && (role === 'owner' || actor.id === assignment.delegator.id);
}

export function actionAllowed(action: RowAction, actor: Profile, role: Role, assignment: Assignment) {
  const manager = canManage(actor, role, assignment);
  const state = assignment.state;
  switch (action) {
    case 'accept':
      return state === 'delivered' && actor.id !== assignment.agent.id &&
        (manager || (actor.kind === 'agent' && actor.id === assignment.reviewer?.id));
    case 'force_end':
      return manager && state === 'cancelling';
    case 'cancel':
      return manager && (state === 'pending' || state === 'running' || state === 'delivered');
    case 'restore_todo':
      return manager && ['pending', 'running', 'delivered', 'cancelling'].includes(state);
  }
}

export function unavailable() {
  return new Error(message('权限或委托状态已变化，请刷新。', 'Access or assignment changed. Refresh and try again.'));
}

export async function claimAssignment(session: AssignmentSession, assignment: Assignment) {
  if (session.profile.kind !== 'agent' || session.profile.id !== assignment.agent.id || assignment.state !== 'pending') {
    throw unavailable();
  }
  return session.rpc<AssignmentDetail>('claim', { id: assignment.id });
}

export async function changeAssignment(
  session: AssignmentSession, role: Role, action: RowAction, assignment: Assignment,
) {
  if (!actionAllowed(action, session.profile, role, assignment)) throw unavailable();
  return session.rpc<Assignment>(action, { id: assignment.id });
}

export function avatarUrl(avatar: string | null) {
  const preset = parseAvatarPreset(avatar);
  if (preset) return presetUrl(preset);
  return avatar && avatar.length <= 256 * 1024 && /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/.test(avatar)
    ? avatar : null;
}

export function rowAgent(profile: Profile) {
  return { id: profile.id, name: profile.name, avatar: avatarUrl(profile.avatar) };
}

export function assignmentRows(
  activity: readonly TaskActivity[], anchors: readonly TaskAnchor[], actor: Profile, role: Role,
) {
  const parents = new Map(anchors.map(anchor => [anchor.id, anchor.parentId]));
  const active = new Map<string, NonNullable<TaskActivity['assignment']>>();
  const blocked = new Set<string>();
  for (const { task, assignment } of activity) {
    if (!assignment) continue;
    active.set(task, assignment);
    let id: string | null | undefined = task;
    while (id && !blocked.has(id)) {
      blocked.add(id);
      id = parents.get(id);
    }
  }
  const groups = new Map(active);
  for (const anchor of anchors) {
    const group = anchor.parentId && groups.get(anchor.parentId);
    if (group) groups.set(anchor.id, group);
  }
  const rows = new Map(activity.map(({ task, commentCount, assignment }) => {
    const meta = assignment ? {
      agent: rowAgent(assignment.agent),
      state: assignment.state,
      canAccept: actionAllowed('accept', actor, role, assignment),
      canCancel: actionAllowed('cancel', actor, role, assignment),
      canRestore: actionAllowed('restore_todo', actor, role, assignment),
      canForceEnd: actionAllowed('force_end', actor, role, assignment),
    } : {};
    return [task, {
      ...meta, commentCount,
      canDelegate: canDelegate(actor, role) && !blocked.has(task) && !groups.has(task),
    }] as const;
  }));
  return { rows, active, groups };
}

export function delegateTask(
  options: DiscussionOptions, agents: readonly Profile[], prefs: AssignmentPreferences,
  request: DelegationRequest, expectedRevision: number,
) {
  const { reviewer, workDirs, autoComplete } = prefs;
  if (reviewer && (reviewer === request.agentId || autoComplete)) {
    throw new Error(message('请为执行和验收选择不同的 Agent，并关闭自动完成。', 'Choose different agents and disable auto-completion.'));
  }
  if (!agents.some(agent => agent.id === request.agentId) || reviewer && !agents.some(agent => agent.id === reviewer)) {
    throw unavailable();
  }
  const workDir = workDirs[request.agentId]?.trim();
  return options.rpc<Assignment>('delegate', {
    topic: options.topic, task: request.taskId, agent: request.agentId, expectedRevision,
    includeHistory: request.includeHistory, context: request.context, autoComplete,
    ...(request.visuals?.length && { visuals: request.visuals }),
    ...(reviewer && { reviewer }), ...(workDir && { workDir }),
  });
}
