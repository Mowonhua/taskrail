import { OfflineTopicPort, type OfflineOptions, type LiveClient } from '../live';
import { RemoteTopicPort, rpc, type Role } from '../collaboration/client';
import { serviceScopeKey, type ServiceConnection } from '../collaboration/connections';
import { translate } from '../i18n';
import { TopicError } from '../topics/errors';
import type { CreateTopicInput, SaveTopicInput, TopicPort, TopicSummary, UpdateTopicInput } from '../topics';

const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/;
type Events = Omit<OfflineOptions, 'scope' | 'port' | 'client'>;

export function canWrite(role: Role | undefined): boolean {
  return role === 'owner' || role === 'editor';
}

export function disconnected(): TopicError {
  return new TopicError('UNAUTHORIZED', translate('请重新登录。'));
}

export class ServiceTopics implements TopicPort {
  private closed = false;

  readonly client: LiveClient;
  readonly offline: OfflineTopicPort;

  private constructor(
    readonly prefix: string,
    readonly connectionId: string,
    remote: RemoteTopicPort,
    events: (library: ServiceTopics) => Events,
  ) {
    this.client = { rpc: (action, params) => rpc(action, params, remote.remote) };
    this.offline = new OfflineTopicPort({ scope: prefix, client: this.client, port: remote, ...events(this) });
  }

  static async connect(
    connection: ServiceConnection,
    events: (library: ServiceTopics) => Events = () => ({}),
    savedScope?: string,
  ): Promise<ServiceTopics> {
    if (!connection.remote || connection.profile.kind !== 'user') throw disconnected();
    const port = new RemoteTopicPort(connection.remote);
    const key = serviceScopeKey(port.remote, connection.profile.id);
    if (key !== connection.id) throw disconnected();
    if (savedScope !== undefined) {
      if (!/^[a-f0-9]{64}$/.test(savedScope)) throw disconnected();
      return new ServiceTopics('r_' + savedScope + '_', key, port, events);
    }
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return new ServiceTopics('r_' + hash + '_', key, port, events);
  }

  close(): Promise<void> {
    this.closed = true;
    return this.offline.dispose();
  }

  virtualId(id: string): string {
    if (this.closed) throw disconnected();
    if (!uuid.test(id)) throw new TopicError('TOPIC_INVALID', translate('主题标识无效。'));
    return this.prefix + id;
  }

  rawId(id: string): string {
    const raw = id.slice(this.prefix.length);
    if (this.virtualId(raw) !== id) throw disconnected();
    return raw;
  }

  scoped<T extends TopicSummary>(value: T, expected?: string): T {
    const id = this.virtualId(value.id);
    if (expected && id !== expected) throw new TopicError('TOPIC_INVALID', translate('主题标识无效。'));
    return { ...value, id };
  }

  async list() {
    if (this.closed) throw disconnected();
    const summaries = await this.offline.list();
    if (this.closed) throw disconnected();
    return summaries.map(summary => this.scoped(summary));
  }

  async read(id: string) {
    return this.scoped(await this.offline.read(this.rawId(id)), id);
  }

  async create(input: CreateTopicInput) {
    return this.scoped(await this.offline.create({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async save(input: SaveTopicInput) {
    return this.scoped(await this.offline.save({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async update(input: UpdateTopicInput) {
    return this.scoped(await this.offline.update({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async remove(id: string, expectedRevision: number) {
    await this.offline.remove(this.rawId(id), expectedRevision);
    if (this.closed) throw disconnected();
  }
}
