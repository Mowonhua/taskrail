import { mount, unmount } from 'svelte';
import type { TaskAnchor } from '../topics/types';
import { topicErrorCode } from '../topics/errors';
import {
  assignmentRows, canDelegate, changeAssignment, delegateTask, rowAgent, unavailable, type RowAction,
} from './assignment';
import { preferenceKey, readPreferences, type AssignmentPreferences } from './preferences';
import type {
  AgentGrant, Assignment, DelegationRequest, DiscussionAgents, DiscussionOptions, Profile, Role, TaskActivity,
} from './types';
import Avatar from './Avatar.svelte';
import InlineDiscussion from './InlineDiscussion.svelte';

export function createDiscussion(options: DiscussionOptions) {
  return new Discussion({ ...options });
}

export class Discussion {
  readonly options: DiscussionOptions;
  agents = $state.raw<Profile[]>([]);
  hasConnectedAgent = $state(false);
  preferences: AssignmentPreferences;
  role = $state<Role>('viewer');
  version = $state(0);
  focus = $state.raw<{ task: string; commentId: string } | null>(null);
  composerFocus = $state.raw<{ task: string; mention: boolean } | null>(null);
  private activity: ReturnType<typeof assignmentRows>;
  private panels = new Set<() => void>();
  private request = 0;
  private disposed = false;
  private extra?: Promise<[{ profile: Profile; role: Role }[], Assignment[]]>;

  constructor(options: DiscussionOptions) {
    this.options = options;
    this.activity = assignmentRows([], [], options.profile, options.role);
    this.role = options.role;
    this.preferences = readPreferences(options);
  }

  async refresh(anchors: readonly TaskAnchor[], role = this.role) {
    if (this.disposed) return null;
    const { topic, rpc, profile, serviceId } = this.options;
    const request = ++this.request;
    this.role = role;
    try {
      const [activity, grants] = await Promise.all([
        rpc<TaskActivity[]>('task_activity', { topic }),
        canDelegate(profile, role) ? rpc<AgentGrant[]>('agents', {}) : [],
      ]);
      if (this.disposed || request !== this.request) return null;
      this.activity = assignmentRows(activity, anchors, profile, role);
      this.agents = grants.filter(grant => grant.rights.canUse).map(grant => grant.profile);
      this.hasConnectedAgent = grants.some(grant => grant.rights.canUse && grant.hasValidCredential);
      this.extra = undefined;
      this.version++;
      const { defaultAgentId, reviewer } = this.preferences;
      const agents = this.agents.filter(agent => agent.id !== reviewer).map(agent => ({
        ...rowAgent(agent),
        mountAvatar(target: HTMLElement) {
          const avatar = mount(Avatar, { target, props: { profile: agent, small: true } });
          return () => { void unmount(avatar); };
        },
      }));
      return {
        topicId: JSON.stringify([serviceId, profile.id, topic]),
        rows: this.activity.rows, agents,
        defaultAgentId: agents.some(agent => agent.id === defaultAgentId) ? defaultAgentId : undefined,
        mountComments: this.mountComments,
      };
    } catch (error) {
      if (this.disposed || request !== this.request) return null;
      if (['UNAUTHORIZED', 'TOPIC_FORBIDDEN', 'TOPIC_NOT_FOUND'].includes(topicErrorCode(error) ?? '')) this.destroy();
      throw error;
    }
  }

  savePreferences(value: AssignmentPreferences) {
    if (this.disposed || !canDelegate(this.options.profile, this.role)
      || value.reviewer && (value.autoComplete || value.defaultAgentId === value.reviewer)) throw unavailable();
    const json = JSON.stringify(value);
    localStorage.setItem(preferenceKey(this.options), json);
    this.preferences = JSON.parse(json);
  }

  async delegate(request: DelegationRequest, expectedRevision: number) {
    if (this.disposed || !canDelegate(this.options.profile, this.role) ||
      !this.activity.rows.get(request.taskId)?.canDelegate) throw unavailable();
    return delegateTask(this.options, this.agents, this.preferences, request, expectedRevision);
  }

  activeId(task: string) {
    return this.activity.active.get(task)?.id ?? null;
  }

  async change(action: RowAction, task: string, expectedId = this.activeId(task)) {
    const assignment = this.activity.active.get(task);
    if (this.disposed || !assignment || assignment.id !== expectedId) throw unavailable();
    return changeAssignment(this.options, this.role, action, assignment);
  }

  async context(task: string) {
    const { topic, rpc, profile } = this.options;
    const group = this.activity.groups.get(task);
    const pending = this.extra ??= Promise.all([
      rpc<{ profile: Profile; role: Role }[]>('members', { topic }),
      rpc<Assignment[]>('assignments', { topic }),
    ]);
    const [[members, assignments], agents] = await Promise.all([
      pending.catch(error => {
        if (this.extra === pending) this.extra = undefined;
        throw error;
      }),
      rpc<DiscussionAgents>('discussion_agents', { topic, task }),
    ]);
    const participants = new Map(agents.participants.map(agent => [agent.id, agent]));
    const people = new Map(members.map(member => [member.profile.id, member.profile]));
    for (const agent of participants.values()) people.set(agent.id, agent);
    const invitees = new Set<string>();
    if (canDelegate(profile, this.role)) {
      for (const agent of agents.candidates) {
        if (participants.has(agent.id)) continue;
        people.set(agent.id, agent);
        invitees.add(agent.id);
      }
    }
    people.delete(profile.id);
    return {
      people: [...people.values()],
      participants: [...participants.values()],
      invitees,
      active: new Set(agents.active),
      history: assignments.filter(item => item.task === task || item.id === group?.id),
    };
  }

  focusComment(task: string, commentId: string) {
    this.focus = { task, commentId };
  }

  readonly mountComments = (host: HTMLElement, task: string, close: () => void) => {
    if (this.disposed) return () => {};
    const panel = mount(InlineDiscussion, { target: host, props: { discussion: this, task, close } });
    const cleanup = () => {
      if (this.panels.delete(cleanup)) void unmount(panel);
    };
    this.panels.add(cleanup);
    return cleanup;
  };

  destroy() {
    this.disposed = true;
    for (const cleanup of this.panels) cleanup();
    this.extra = undefined;
    this.agents = [];
    this.focus = null;
  }
}
