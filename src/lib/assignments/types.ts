import type { Mention } from './mentions';

export interface Profile {
  id: string;
  kind: 'user' | 'agent';
  name: string;
  avatar: string | null;
}

export type Role = 'viewer' | 'commenter' | 'editor' | 'owner';

export interface DiscussionAgents {
  participants: Profile[];
  candidates: Profile[];
  active: string[];
}

export interface AgentGrant {
  hasValidCredential?: boolean;
  profile: Profile;
  rights: { canUse: boolean; canManage: boolean };
}

export interface AssignmentSession {
  serviceId: string;
  profile: Profile;
  rpc<T>(action: string, params: Record<string, unknown>): Promise<T>;
}

export interface DiscussionOptions extends AssignmentSession {
  onCommentPosted?: (mentionsAgent: boolean) => void;
  topic: string;
  role: Role;
  deviceId?: string;
  onCommentCount?: (task: string, count: number) => void;
}

export type ActiveState = 'pending' | 'running' | 'delivered' | 'cancelling';
export type AssignmentState = ActiveState | 'completed' | 'declined' | 'cancelled' | 'force_ended' | 'restored';

export interface Assignment {
  id: string;
  topic: string;
  task: string;
  agent: Profile;
  reviewer: Profile | null;
  delegator: Profile;
  autoComplete: boolean;
  includeHistory: boolean;
  state: AssignmentState;
  fence: number;
  createdAt: number;
  updatedAt: number;
  timedOut: boolean;
}

export interface TaskActivity {
  task: string;
  commentCount: number;
  assignment: (Assignment & { state: ActiveState }) | null;
}

export interface DelegationRequest {
  visuals?: import('./visuals').Snapshot[];
  taskId: string;
  agentId: string;
  includeHistory: boolean;
  context: { from: number; to: number }[];
}

export interface TaskComment {
  images?: import('./visuals').Snapshot[];
  id: string;
  topic: string;
  task: string;
  author: Profile;
  body: string;
  rootId: string;
  replyTo: string | null;
  mentions: string[];
  mentionSpans?: Mention[];
  createdAt: number;
  updatedAt: number;
  likes: number;
  liked: boolean;
}

export interface AssignmentEvent {
  actor: Profile;
  state: AssignmentState;
  createdAt: number;
  reason: string | null;
  commentId: string | null;
}

export interface AssignmentDetail {
  assignment: Assignment;
  events: AssignmentEvent[];
  text: string | null;
  context: string[];
  workDir: string | null;
  comments: TaskComment[];
  tasks: string[];
}

export interface Destination {
  topic: string;
  task: string;
  assignmentId: string | null;
  commentId: string | null;
}

export interface InboxEntry extends Destination {
  id: number;
  kind: 'pending' | 'cancelling' | 'mention' | 'reply' | 'delivery' | 'declined' | 'cancelled' | 'completed' | 'timeout';
  createdAt: number;
  comments: TaskComment[];
}

export interface PanelProps {
  session: AssignmentSession;
  version?: number;
  navigate: (target: Destination) => boolean | Promise<boolean>;
  label?: (topic: string, task: string) => string;
}
