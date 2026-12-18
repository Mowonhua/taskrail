import { createHash, webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { decodeServicePayload, encodeServicePayload } from '../collaboration/connections';

afterEach(() => { vi.unstubAllGlobals(); });

it('连接二维码仅携带 DER 证书指纹，不带旧会话，拒绝损坏的指纹和不安全地址', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const certificate = Buffer.from(Array.from({ length: 400 }, (_, i) => i % 256)).toString('base64');
  const pair = { url: 'https://192.168.1.2:1234', certificate };
  const withSession = { ...pair, token: 'old' };
  const text = await encodeServicePayload(withSession);
  const fingerprint = 'sha256:' + createHash('sha256').update(Buffer.from(certificate, 'base64')).digest('base64');
  expect(JSON.parse(text)).toEqual({ ...pair, certificate: fingerprint });
  expect(decodeServicePayload(text)).toEqual({ ...pair, certificate: fingerprint });
  expect(() => decodeServicePayload(text.replace(fingerprint, 'sha256:AA=='))).toThrow();
  expect(() => decodeServicePayload(text.replace(pair.url, 'http://localhost'))).toThrow();
  expect(decodeServicePayload(JSON.stringify(pair))).toEqual(pair);
  expect(() => decodeServicePayload('{}')).toThrow();
  expect(() => decodeServicePayload(JSON.stringify({ ...pair, code: 'legacy' }))).toThrow();
  const invitation = await encodeServicePayload({ ...withSession, invite: 'invite' });
  expect(decodeServicePayload(invitation)).toEqual({ ...pair, certificate: fingerprint, invite: 'invite' });
});
