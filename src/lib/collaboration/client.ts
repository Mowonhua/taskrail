import { invoke, isTauri } from '@tauri-apps/api/core';
import { EMBEDDED_URL, normalizeServicePayload, normalizeServiceUrl, validateCertificate } from './connections';
import { translate } from '../i18n';
import { normalizeTopicError, TopicError } from '../topics/errors';
import { pendingVisuals } from '../assignments/visuals';
import type { GrantedSave, LiveDocument, LiveClient } from '../live/protocol';
import type {
  CreateTopicInput,
  SaveTopicInput,
  TaskAnchor,
  TopicDocument,
  TopicPort,
  TopicSummary,
  UpdateTopicInput,
} from '../topics/types';

export interface RemoteService {
  url: string;
  token?: string;
  certificate?: string;
}

export type AccountKind = 'user' | 'agent';

export interface Profile {
  id: string;
  kind: AccountKind;
  name: string;
  avatar: string | null;
}

export interface CredentialInfo {
  id: string;
  purpose: string;
  expires: number;
  deviceName?: string | null;
  platform?: string | null;
  createdAt?: number | null;
  lastActiveAt?: number | null;
}

export interface Credential extends CredentialInfo {
  token: string;
}

export interface SignedIn {
  profile: Profile;
  session: Credential;
  recoveryCode?: string;
}

export interface ServiceUser {
  profile: Profile;
  disabled: boolean;
}

export type RegistrationPolicy = 'closed' | 'invite' | 'open';

export interface ServiceDescription {
  serviceId: string;
  registration: RegistrationPolicy;
  verifiedCertificate?: string | null;
}

export interface AccountInfo {
  owner: boolean;
  hasPassword: boolean;
}

export type Role = 'viewer' | 'commenter' | 'editor' | 'owner';
export type ShareableRole = Exclude<Role, 'owner'>;

export interface Member {
  profile: Profile;
  role: Role;
}

export interface AgentRights {
  canManage: boolean;
  canUse: boolean;
}

export interface AgentGrant {
  hasValidCredential?: boolean;
  notificationStatus?: 'pending' | 'authorization' | 'unsupported' | 'verifying' | 'verified' | 'error';
  profile: Profile;
  rights: AgentRights;
}

export interface AgentBinding {
  state: 'none' | 'pending' | 'paired' | 'http';
  notificationStatus?: AgentGrant['notificationStatus'];
  bindingId: string | null;
  expires: number | null;
}

export interface AgentPairing {
  bindingId: string;
  code: string;
  expires: number;
}

export interface ServiceInfo {
  running: boolean;
  lan: boolean;
  urls: string[];
  certificate?: string;
}

export interface ServicePayload {
  url: string;
  certificate?: string;
  invite?: string;
}

export type TopicRpcAction =
  | 'register'
  | 'login'
  | 'service_info'
  | 'account_info'
  | 'set_registration_policy'
  | 'set_local_password'
  | 'change_password'
  | 'reset_password'
  | 'recover_password'
  | 'account_closure'
  | 'close_account'
  | 'renew_recovery_code'
  | 'users'
  | 'set_user_disabled'
  | 'revoke_user_sessions'
  | 'revoke_other_sessions'
  | 'profile'
  | 'update_profile'
  | 'invite'
  | 'credentials'
  | 'revoke'
  | 'logout'
  | 'find_user'
  | 'list_topics'
  | 'archive_settings'
  | 'archive_topics'
  | 'clear_archives'
  | 'set_archive_retentions'
  | 'set_archive_retention'
  | 'clear_archive'
  | 'read_topic'
  | 'create_topic'
  | 'save_topic'
  | 'update_topic'
  | 'delete_topic'
  | 'member_candidates'
  | 'members'
  | 'role'
  | 'set_member'
  | 'create_agent'
  | 'provision_agent'
  | 'agent_binding'
  | 'issue_agent_pairing'
  | 'cancel_agent_pairing'
  | 'agents'
  | 'agent_grants'
  | 'agent_grant_candidates'
  | 'set_agent_rights'
  | 'update_agent'
  | 'rotate_agent_session'
  | 'revoke_agent_session'
  | 'delete_agent';

export const NATIVE_REQUIRED_CODE = 'NATIVE_REQUIRED';

function assertNativeRuntime(): void {
  if (!isTauri()) {
    throw new TopicError(
      NATIVE_REQUIRED_CODE,
      translate('当前浏览器预览没有原生服务后端，无法使用本机身份或连接远端服务。'),
    );
  }
}

export function sanitizeRemote(remote?: RemoteService | null): RemoteService | null {
  if (remote == null) return null;
  const url = remote.url === EMBEDDED_URL ? EMBEDDED_URL : normalizeServiceUrl(remote.url);
  const certificate = validateCertificate(remote.certificate);
  return {
    url,
    ...(remote.token ? { token: remote.token } : {}),
    ...(certificate ? { certificate } : {}),
  };
}

function cloneAnchors(anchors: readonly TaskAnchor[]): TaskAnchor[] {
  return anchors.map(anchor => ({
    id: anchor.id,
    from: anchor.from,
    marker: anchor.marker,
    to: anchor.to,
    parentId: anchor.parentId,
  }));
}

function normalizeAvatarInput(avatar?: string | null): string | null | undefined {
  if (avatar === undefined) return undefined;
  if (avatar === null) return null;
  const trimmed = avatar.trim();
  return trimmed.length > 0 ? trimmed : null;
}

export async function rpc<T>(
  action: TopicRpcAction | (string & {}),
  params: Record<string, unknown> = {},
  remote?: RemoteService | null,
): Promise<T> {
  return serviceCommand<T>('topic_rpc', { request: { action, params }, remote: sanitizeRemote(remote) });
}

async function serviceCommand<T>(name: string, args?: Record<string, unknown>): Promise<T> {
  assertNativeRuntime();
  try {
    return args === undefined ? await invoke<T>(name) : await invoke<T>(name, args);
  } catch (cause: unknown) {
    throw normalizeTopicError(cause);
  }
}

export function getTopicServiceInfo(): Promise<ServiceInfo> {
  return serviceCommand<ServiceInfo>('topic_service_info');
}

export function startTopicService(lan: boolean): Promise<ServiceInfo> {
  return serviceCommand<ServiceInfo>('start_topic_service', { lan });
}

export function stopTopicService(): Promise<ServiceInfo> {
  return serviceCommand<ServiceInfo>('stop_topic_service');
}

export const localClient: LiveClient = { rpc: (action, params) => rpc(action, params, null) };

export class RemoteTopicPort implements TopicPort {
  readonly client: LiveClient = { rpc: (action, params) => rpc(action, params, this.remote) };
  readonly remote: Readonly<RemoteService>;

  constructor(remote: RemoteService) {
    const target = sanitizeRemote(remote);
    if (!target?.token) throw new TopicError('UNAUTHORIZED', translate('请重新登录。'));
    this.remote = Object.freeze(target);
  }

  list(): Promise<TopicSummary[]> {
    return rpc<TopicSummary[]>('list_topics', {}, this.remote);
  }

  read(id: string): Promise<LiveDocument> {
    return rpc<LiveDocument>('read_topic', { id }, this.remote);
  }

  create(input: CreateTopicInput): Promise<TopicDocument> {
    const payload: Record<string, unknown> = {
      id: input.id,
      name: input.name,
      text: input.text,
      anchors: cloneAnchors(input.anchors),
    };
    if (input.icon !== undefined) payload.icon = input.icon;
    return rpc<TopicDocument>('create_topic', { input: payload }, this.remote);
  }

  async save(input: SaveTopicInput | GrantedSave): Promise<TopicDocument> {
    const draft = {
      id: input.id,
      expectedRevision: input.expectedRevision,
      operationId: input.operationId,
      text: input.text,
      anchors: cloneAnchors(input.anchors),
    };
    return rpc<TopicDocument>('save_topic', {
      ...('expectedGrantId' in input ? { expectedGrantId: input.expectedGrantId } : {}),
      ...await pendingVisuals(this.client, draft),
      input: draft,
    }, this.remote);
  }

  update(input: UpdateTopicInput): Promise<TopicSummary> {
    const payload: Record<string, unknown> = {
      id: input.id,
      expectedRevision: input.expectedRevision,
      name: input.name,
      archived: input.archived,
    };
    if (input.icon !== undefined) payload.icon = input.icon;
    return rpc<TopicSummary>('update_topic', { input: payload }, this.remote);
  }

  async remove(id: string, expectedRevision: number): Promise<void> {
    await rpc<null>('delete_topic', { id, expectedRevision }, this.remote);
  }
}

function publicEndpoint({ url, certificate }: RemoteService): RemoteService {
  return { url, certificate };
}

export async function describeService(target: RemoteService): Promise<ServiceDescription> {
  const remote: RemoteService = target.url === EMBEDDED_URL
    ? { url: EMBEDDED_URL }
    : normalizeServicePayload(publicEndpoint(target));
  const info = await serviceCommand<ServiceDescription>('topic_rpc', {
    request: { action: 'service_info', params: {} }, remote,
  });
  if (typeof info?.serviceId !== 'string' || !info.serviceId.trim() ||
      info.serviceId === 'local' || info.serviceId.startsWith('legacy:') ||
      !['closed', 'invite', 'open'].includes(info.registration) ||
      (info.verifiedCertificate != null && typeof info.verifiedCertificate !== 'string') ||
      (remote.certificate && !info.verifiedCertificate?.trim())) {
    throw new TopicError('TOPIC_PROTOCOL', translate('主题服务响应无效。'));
  }
  return { ...info, verifiedCertificate: validateCertificate(info.verifiedCertificate) };
}

export function fetchAccountInfo(remote: RemoteService | null): Promise<AccountInfo> {
  return rpc('account_info', {}, remote);
}

export function setRegistrationPolicy(registration: RegistrationPolicy, remote: RemoteService | null): Promise<void> {
  return rpc('set_registration_policy', { registration }, remote);
}

export function setLocalPassword(password: string): Promise<void> {
  return rpc('set_local_password', { password });
}

export function validatePassword(password: string, kind: 'current' | 'new'): void {
  if (!password) throw new Error(translate('请输入密码。'));
  if (kind === 'current') return;
  const length = Array.from(password).length;
  if (length < 12 || length > 128) throw new Error(translate('密码须为 12 至 128 字符。'));
}

export function changePassword(
  params: { oldPassword: string; password: string },
  remote: RemoteService,
): Promise<void> {
  return rpc('change_password', params, remote);
}

export function resetPassword(password: string, remote: RemoteService): Promise<void> {
  return rpc('reset_password', { password }, remote);
}

export function recoverPassword(
  params: { name: string; recoveryCode: string; password: string },
  remote: RemoteService,
): Promise<{ accountId: string; recoveryCode: string }> {
  return rpc('recover_password', params, publicEndpoint(remote));
}

export type AccountClosure = {
  version: string;
  topics: {
    id: string;
    name: string;
    members: { id: string; name: string; disabled: boolean }[];
  }[];
};

export function previewAccountClosure(remote: RemoteService): Promise<AccountClosure> {
  return rpc('account_closure', {}, remote);
}

export function closeAccount(remote: RemoteService, version: string, selections: Record<string, string>): Promise<void> {
  const choices = Object.fromEntries(Object.entries(selections).map(([id, value]) => [
    id, value === 'delete' ? { action: 'delete' } : { action: 'transfer', account: value },
  ]));
  return rpc('close_account', { version, choices }, remote);
}

export function renewRecoveryCode(remote: RemoteService): Promise<{ recoveryCode: string }> {
  return rpc('renew_recovery_code', {}, remote);
}

export function listUsers(remote: RemoteService | null): Promise<ServiceUser[]> {
  return rpc('users', {}, remote);
}

export function setUserDisabled(account: string, disabled: boolean, remote: RemoteService | null): Promise<void> {
  return rpc('set_user_disabled', { account, disabled }, remote);
}

export function revokeUserSessions(account: string, remote: RemoteService | null): Promise<void> {
  return rpc('revoke_user_sessions', { account }, remote);
}

export function revokeOtherSessions(remote: RemoteService | null): Promise<void> {
  return rpc('revoke_other_sessions', {}, remote);
}

export function registerAccount(
  params: { invite: string; name: string; password: string; avatar?: string | null },
  remote: RemoteService,
): Promise<SignedIn> {
  const payload: Record<string, unknown> = {
    invite: params.invite.trim(),
    name: params.name.trim(),
    password: params.password,
  };
  const avatar = normalizeAvatarInput(params.avatar);
  if (avatar !== undefined) payload.avatar = avatar;
  return rpc<SignedIn>('register', payload, publicEndpoint(remote));
}

export function loginAccount(
  params: { name: string; password: string },
  remote: RemoteService,
): Promise<SignedIn> {
  return rpc<SignedIn>('login', { name: params.name.trim(), password: params.password }, publicEndpoint(remote));
}

export function fetchProfile(remote?: RemoteService | null): Promise<Profile> {
  return rpc<Profile>('profile', {}, remote);
}

export function updateProfile(
  params: { name: string; avatar?: string | null },
  remote?: RemoteService | null,
): Promise<Profile> {
  const payload: Record<string, unknown> = { name: params.name.trim() };
  const avatar = normalizeAvatarInput(params.avatar);
  if (avatar !== undefined) payload.avatar = avatar;
  return rpc<Profile>('update_profile', payload, remote);
}

export function createInvite(remote?: RemoteService | null): Promise<Credential> {
  return rpc<Credential>('invite', {}, remote);
}

export function listCredentials(remote?: RemoteService | null): Promise<CredentialInfo[]> {
  return rpc<CredentialInfo[]>('credentials', {}, remote);
}

export async function revokeCredential(id: string, remote?: RemoteService | null): Promise<void> {
  await rpc<null>('revoke', { id }, remote);
}

export async function logoutSession(remote: RemoteService): Promise<void> {
  await rpc<null>('logout', {}, remote);
}

export function findUser(name: string, remote?: RemoteService | null): Promise<Profile | null> {
  return rpc<Profile | null>('find_user', { name: name.trim() }, remote);
}

export function listMemberCandidates(topic: string, remote?: RemoteService | null): Promise<Profile[]> {
  return rpc<Profile[]>('member_candidates', { topic }, remote);
}

export function listTopicMembers(topic: string, remote?: RemoteService | null): Promise<Member[]> {
  return rpc<Member[]>('members', { topic }, remote);
}

export function fetchTopicRole(topic: string, remote?: RemoteService | null): Promise<Role> {
  return rpc<Role>('role', { topic }, remote);
}

export async function setTopicMember(
  topic: string,
  account: string,
  role: ShareableRole | null,
  remote?: RemoteService | null,
): Promise<void> {
  await rpc<null>('set_member', { topic, account, role }, remote);
}

export function createAgent(
  params: { name: string; avatar?: string | null },
  remote?: RemoteService | null,
): Promise<SignedIn> {
  const payload: Record<string, unknown> = { name: params.name.trim() };
  const avatar = normalizeAvatarInput(params.avatar);
  if (avatar !== undefined) payload.avatar = avatar;
  return rpc<SignedIn>('create_agent', payload, remote);
}

export function listAgents(remote?: RemoteService | null): Promise<AgentGrant[]> {
  return rpc<AgentGrant[]>('agents', {}, remote);
}

export function provisionAgent(
  params: { name: string; avatar: string | null },
  remote?: RemoteService | null,
): Promise<Profile> {
  return rpc<Profile>('provision_agent', {
    name: params.name.trim(),
    avatar: normalizeAvatarInput(params.avatar),
  }, remote);
}

export function getAgentBinding(agent: string, remote?: RemoteService | null): Promise<AgentBinding> {
  return rpc<AgentBinding>('agent_binding', { agent }, remote);
}

export function issueAgentPairing(agent: string, remote?: RemoteService | null): Promise<AgentPairing> {
  return rpc<AgentPairing>('issue_agent_pairing', { agent }, remote);
}

export async function cancelAgentPairing(
  agent: string, bindingId: string, remote?: RemoteService | null,
): Promise<void> {
  await rpc<null>('cancel_agent_pairing', { agent, bindingId }, remote);
}

export function listAgentGrants(agent: string, remote?: RemoteService | null): Promise<AgentGrant[]> {
  return rpc<AgentGrant[]>('agent_grants', { agent }, remote);
}

export function listAgentGrantCandidates(agent: string, remote?: RemoteService | null): Promise<Profile[]> {
  return rpc<Profile[]>('agent_grant_candidates', { agent }, remote);
}

export async function setAgentRights(
  agent: string,
  user: string,
  rights: AgentRights,
  remote?: RemoteService | null,
): Promise<void> {
  await rpc<null>('set_agent_rights', {
    agent,
    user,
    rights: { canManage: rights.canManage, canUse: rights.canUse },
  }, remote);
}

export function updateAgent(
  params: { agent: string; name: string; avatar?: string | null },
  remote?: RemoteService | null,
): Promise<Profile> {
  const payload: Record<string, unknown> = {
    agent: params.agent,
    name: params.name.trim(),
  };
  const avatar = normalizeAvatarInput(params.avatar);
  if (avatar !== undefined) payload.avatar = avatar;
  return rpc<Profile>('update_agent', payload, remote);
}

export function rotateAgentSession(agent: string, remote?: RemoteService | null): Promise<SignedIn> {
  return rpc<SignedIn>('rotate_agent_session', { agent }, remote);
}

export async function deleteAgent(agent: string, remote?: RemoteService | null): Promise<void> {
  await rpc<null>('delete_agent', { agent }, remote);
}

export async function revokeAgentSession(agent: string, remote?: RemoteService | null): Promise<void> {
  await rpc<null>('revoke_agent_session', { agent }, remote);
}
