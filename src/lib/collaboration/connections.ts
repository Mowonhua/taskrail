import { translate } from '../i18n';
import type { ServicePayload, Profile, RemoteService, SignedIn } from './client';
import { TopicError } from '../topics/errors';

export const LOCAL_CONNECTION_ID = 'local';
export const EMBEDDED_URL = 'taskrail://embedded';
const MAX_SERVICE_PAYLOAD_LENGTH = 24 * 1024;
const MAX_CERTIFICATE_LENGTH = 16 * 1024;
const MAX_AVATAR_BYTES = 192 * 1024;
const BASE64_PATTERN = /^[A-Za-z0-9+/]+={0,2}$/;
const SAFE_DATA_IMAGE_PATTERN = /^data:image\/(?:png|jpeg|webp|gif);base64,[A-Za-z0-9+/=]+$/;

export type ServiceScopeKey = string;

interface Connection {
  id: string;
  label: string;
  profile: Profile;
}

export type ServiceConnection = Connection & (
  | { kind: 'local'; remote: null }
  | { kind: 'remote'; remote: RemoteService; sessionId: string; sessionExpires: number }
);

export type ConnectionChange =
  | { type: 'sign-in' | 'disconnect' | 'logout'; connection: ServiceConnection }
  | { type: 'profile'; connection: ServiceConnection; profile: Profile };

function isLoopback(host: string): boolean {
  return host === 'localhost' || /^127\.\d+\.\d+\.\d+$/.test(host) || host === '[::1]';
}

export function normalizeServiceUrl(raw: string): string {
  const trimmed = raw.trim();
  if (!trimmed) {
    throw new TopicError('TOPIC_INVALID', translate('请输入服务地址。'));
  }
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new TopicError('TOPIC_INVALID', translate('服务地址格式无效。'));
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new TopicError('TOPIC_INVALID', translate('服务地址仅支持 HTTP 或 HTTPS。'));
  }
  if (parsed.protocol === 'http:' && !isLoopback(parsed.hostname)) {
    throw new TopicError('TOPIC_INVALID', translate('远端服务请使用 HTTPS 地址。'));
  }
  if (parsed.username || parsed.password) {
    throw new TopicError('TOPIC_INVALID', translate('服务地址不能包含内嵌凭据。'));
  }
  if (trimmed.includes('?') || trimmed.includes('#')) {
    throw new TopicError('TOPIC_INVALID', translate('服务地址不能包含查询参数或锚点。'));
  }
  if (parsed.pathname !== '/') throw new TopicError('TOPIC_INVALID', translate('服务地址不能包含路径。'));
  return parsed.origin;
}

export function validateCertificate(raw?: string | null): string | undefined {
  if (raw === undefined || raw === null) return undefined;
  const trimmed = raw.trim();
  if (!trimmed) return undefined;
  if (trimmed.length > MAX_CERTIFICATE_LENGTH || !BASE64_PATTERN.test(trimmed)) {
    throw new TopicError('TOPIC_INVALID', translate('证书格式无效，请提供 Base64 DER 编码。'));
  }
  return trimmed;
}

export function serviceDisplayLabel(url: string): string {
  if (url === EMBEDDED_URL) return translate('本机内嵌');
  return new URL(normalizeServiceUrl(url)).host;
}

export function serviceScopeKey(remote: RemoteService | null, accountId: string): ServiceScopeKey {
  if (!accountId.trim()) throw new TopicError('UNAUTHORIZED', translate('请重新登录。'));
  if (!remote && accountId === LOCAL_CONNECTION_ID) return LOCAL_CONNECTION_ID;
  const origin = remote?.url === EMBEDDED_URL ? EMBEDDED_URL : remote ? normalizeServiceUrl(remote.url) : null;
  return JSON.stringify([origin, remote?.certificate?.trim() || null, accountId]);
}

export function createLocalConnection(profile: Profile, label = translate('本机内嵌')): ServiceConnection {
  return {
    id: LOCAL_CONNECTION_ID,
    kind: 'local',
    label,
    remote: null,
    profile,
  };
}

export function createRemoteConnection(
  remote: RemoteService,
  signedIn: SignedIn,
  label?: string,
): ServiceConnection {
  if (signedIn.profile.kind !== 'user' || !signedIn.session.token?.trim()) {
    throw new TopicError('UNAUTHORIZED', translate('请重新登录。'));
  }
  const url = remote.url === EMBEDDED_URL ? EMBEDDED_URL : normalizeServiceUrl(remote.url);
  const certificate = validateCertificate(remote.certificate);
  const scopedRemote: RemoteService = {
    url,
    token: signedIn.session.token,
    ...(certificate ? { certificate } : {}),
  };
  return {
    id: serviceScopeKey(scopedRemote, signedIn.profile.id),
    kind: 'remote',
    label: label?.trim() || serviceDisplayLabel(url),
    remote: Object.freeze(scopedRemote),
    profile: signedIn.profile,
    sessionId: signedIn.session.id,
    sessionExpires: signedIn.session.expires,
  };
}

export function upsertConnection(
  list: readonly ServiceConnection[],
  next: ServiceConnection,
): ServiceConnection[] {
  const index = list.findIndex(item => item.id === next.id);
  if (index === -1) return [...list, next];
  return list.map((item, current) => (current === index ? next : item));
}

export function applyConnectionChange(
  list: ServiceConnection[],
  change: ConnectionChange,
): ServiceConnection[] {
  const { connection } = change;
  if (change.type === 'sign-in') return upsertConnection(list, connection);
  const current = list.find(item => item.id === connection.id && item.remote?.token === connection.remote?.token);
  if (!current) return list;
  if (change.type === 'profile') return upsertConnection(list, { ...current, profile: change.profile });
  return list.filter(item => item !== current);
}

export function normalizeServicePayload(payload: ServicePayload): ServicePayload {
  const url = normalizeServiceUrl(payload.url);
  const pin = payload.certificate?.trim();
  let certificate: string | undefined;
  if (pin?.startsWith('sha256:')) {
    if (!url.startsWith('https:') || !/^sha256:[A-Za-z0-9+/]{43}=$/.test(pin)) {
      throw new TopicError('TOPIC_INVALID', translate('服务信息中的证书格式无效。'));
    }
    certificate = pin;
  } else {
    certificate = validateCertificate(pin);
  }
  const invite = payload.invite?.trim();
  if (payload.invite !== undefined && (!invite || invite.length > 512 || /[\u0000-\u001f\u007f]/.test(invite))) {
    throw new TopicError('TOPIC_INVALID', translate('邀请码无效。'));
  }
  return { url, ...(certificate ? { certificate } : {}), ...(invite ? { invite } : {}) };
}

export async function encodeServicePayload(payload: ServicePayload): Promise<string> {
  const service = normalizeServicePayload(payload);
  if (service.certificate && !service.certificate.startsWith('sha256:')) {
    const der = Uint8Array.from(atob(service.certificate), char => char.charCodeAt(0));
    const digest = await crypto.subtle.digest('SHA-256', der);
    service.certificate = 'sha256:' + btoa(String.fromCharCode(...new Uint8Array(digest)));
  }
  return JSON.stringify(service);
}

export function decodeServicePayload(text: string): ServicePayload {
  const trimmed = text.trim();
  if (!trimmed || trimmed.length > MAX_SERVICE_PAYLOAD_LENGTH) {
    throw new TopicError('TOPIC_INVALID', translate('服务信息无效或过长。'));
  }
  let parsed: unknown;
  try {
    parsed = JSON.parse(trimmed);
  } catch {
    throw new TopicError('TOPIC_INVALID', translate('服务信息不是有效的 JSON。'));
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed) || 'code' in parsed) {
    throw new TopicError('TOPIC_INVALID', translate('服务信息格式无效。'));
  }
  const { url, certificate, invite } = parsed as Record<string, unknown>;
  if (typeof url !== 'string') throw new TopicError('TOPIC_INVALID', translate('请输入服务地址。'));
  if (certificate != null && typeof certificate !== 'string') {
    throw new TopicError('TOPIC_INVALID', translate('服务信息中的证书格式无效。'));
  }
  if (invite !== undefined && typeof invite !== 'string') {
    throw new TopicError('TOPIC_INVALID', translate('邀请码无效。'));
  }
  return normalizeServicePayload({ url, certificate: certificate ?? undefined, invite });
}

export function filterLanUrls(urls: readonly string[]): string[] {
  return urls.filter(raw => {
    try {
      const parsed = new URL(raw);
      return parsed.protocol === 'https:' && !isLoopback(parsed.hostname);
    } catch {
      return false;
    }
  });
}

export function isSafeAvatarDataUrl(value?: string | null): value is string {
  return typeof value === 'string' && SAFE_DATA_IMAGE_PATTERN.test(value) && value.length <= 256 * 1024;
}

export function readAvatarImageFile(file: File): Promise<string> {
  if (!['image/png', 'image/jpeg', 'image/webp', 'image/gif'].includes(file.type)) {
    return Promise.reject(new TopicError('TOPIC_INVALID', translate('头像仅支持 PNG、JPEG、WebP 或 GIF 图片。')));
  }
  if (file.size > MAX_AVATAR_BYTES) {
    return Promise.reject(new TopicError('TOPIC_INVALID', translate('头像图片不能超过 192 KiB。')));
  }
  return new Promise((resolve, reject) => {
    const reader = new FileReader();
    reader.onerror = () => reject(new TopicError('TOPIC_IO', translate('无法读取头像图片。')));
    reader.onload = () => {
      const result = typeof reader.result === 'string' ? reader.result : '';
      if (!isSafeAvatarDataUrl(result)) {
        reject(new TopicError('TOPIC_INVALID', translate('头像图片格式无效或超出大小限制。')));
        return;
      }
      resolve(result);
    };
    reader.readAsDataURL(file);
  });
}

export function formatCredentialExpiry(unixSeconds: number, locale: string): string {
  if (!Number.isFinite(unixSeconds) || unixSeconds <= 0) return '';
  try {
    return new Intl.DateTimeFormat(locale, {
      month: 'numeric',
      day: 'numeric',
      hour: '2-digit',
      minute: '2-digit',
    }).format(new Date(unixSeconds * 1000));
  } catch {
    return String(unixSeconds);
  }
}
