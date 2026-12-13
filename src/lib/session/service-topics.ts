import { RemoteTopicPort, type Role } from '../collaboration/client';
import { serviceScopeKey, type ServiceConnection } from '../collaboration/connections';
import { translate } from '../i18n';
import { TopicError } from '../topics/errors';
import type { CreateTopicInput, SaveTopicInput, TopicPort, TopicSummary, UpdateTopicInput } from '../topics';

const uuid = /^[0-9a-f]{8}-(?:[0-9a-f]{4}-){3}[0-9a-f]{12}$/i;

export function canWrite(role: Role | undefined): boolean {
  return role === 'owner' || role === 'editor';
}

export function disconnected(): TopicError {
  return new TopicError('UNAUTHORIZED', translate('请重新登录。'));
}

/** 每次登录单独绑定端口。相同账户重登后恢复阅读位置，旧请求不能跨会话生效。 */
export class ServiceTopics implements TopicPort {
  private closed = false;

  private constructor(
    readonly prefix: string,
    readonly connectionId: string,
    private readonly port: TopicPort,
  ) {}

  static async connect(connection: ServiceConnection): Promise<ServiceTopics> {
    if (!connection.remote || connection.profile.kind !== 'user') throw disconnected();
    const port = new RemoteTopicPort(connection.remote);
    const key = serviceScopeKey(port.remote, connection.profile.id);
    if (key !== connection.id) throw disconnected();
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(key));
    const hash = Array.from(new Uint8Array(digest), byte => byte.toString(16).padStart(2, '0')).join('');
    return new ServiceTopics('r_' + hash + '_', key, port);
  }

  close(): void {
    this.closed = true;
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

  private scoped<T extends TopicSummary>(value: T, expected?: string): T {
    const id = this.virtualId(value.id);
    if (expected && id !== expected) throw new TopicError('TOPIC_INVALID', translate('主题标识无效。'));
    return { ...value, id };
  }

  async list() {
    if (this.closed) throw disconnected();
    const summaries = await this.port.list();
    if (this.closed) throw disconnected();
    return summaries.map(summary => this.scoped(summary));
  }

  async read(id: string) {
    return this.scoped(await this.port.read(this.rawId(id)), id);
  }

  async create(input: CreateTopicInput) {
    return this.scoped(await this.port.create({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async save(input: SaveTopicInput) {
    return this.scoped(await this.port.save({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async update(input: UpdateTopicInput) {
    return this.scoped(await this.port.update({ ...input, id: this.rawId(input.id) }), input.id);
  }

  async remove(id: string, expectedRevision: number) {
    await this.port.remove(this.rawId(id), expectedRevision);
    if (this.closed) throw disconnected();
  }
}
