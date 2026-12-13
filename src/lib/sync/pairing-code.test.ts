import { expect, it } from 'vitest';
import { decodePairingPayload, encodePairingPayload } from '../collaboration/connections';

it('扫码和粘贴配对信息保留证书全部字节，拒绝缺少地址或配对码的内容', () => {
  const certificate = Buffer.from(Array.from({ length: 400 }, (_, i) => i % 256)).toString('base64');
  const pair = { url: 'https://192.168.1.2:1234', certificate, code: 'f'.repeat(64) };
  expect(decodePairingPayload(encodePairingPayload(pair))).toEqual(pair);
  expect(decodePairingPayload(JSON.stringify(pair))).toEqual(pair);
  expect(() => decodePairingPayload('{}')).toThrow('配对信息缺少服务地址或配对码');
});
