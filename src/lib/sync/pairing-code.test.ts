import { createHash, webcrypto } from 'node:crypto';
import { afterEach, expect, it, vi } from 'vitest';
import { decodePairingPayload, encodePairingPayload } from '../collaboration/connections';

afterEach(() => { vi.unstubAllGlobals(); });

it('配对信息仅携带 DER 证书指纹，不带旧会话，拒绝损坏的指纹和不安全地址', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const certificate = Buffer.from(Array.from({ length: 400 }, (_, i) => i % 256)).toString('base64');
  const pair = { url: 'https://192.168.1.2:1234', certificate, code: 'f'.repeat(64) };
  const withSession = { ...pair, token: 'old' };
  const text = await encodePairingPayload(withSession);
  const fingerprint = 'sha256:' + createHash('sha256').update(Buffer.from(certificate, 'base64')).digest('base64');
  expect(JSON.parse(text)).toEqual({ ...pair, certificate: fingerprint });
  expect(decodePairingPayload(text)).toEqual({ ...pair, certificate: fingerprint });
  expect(() => decodePairingPayload(text.replace(fingerprint, 'sha256:AA=='))).toThrow();
  expect(() => decodePairingPayload(text.replace(pair.url, 'http://localhost'))).toThrow();
  expect(decodePairingPayload(JSON.stringify(pair))).toEqual(pair);
  expect(() => decodePairingPayload('{}')).toThrow('配对信息缺少服务地址或配对码');
});
