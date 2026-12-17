import { createHash } from 'node:crypto';
import { compareVersions, createUpdateManifest } from './release-policy.mjs';

export function releaseFixture(version = '0.1.0-alpha.1') {
  const repository = 'Mowonhua/taskrail';
  const installerName = `Taskrail_${version}_x64-setup.exe`;
  const signature = Buffer.from('untrusted comment: signature from minisign secret key\nRWQtest\n').toString('base64');
  const manifest = createUpdateManifest({ repository, version, installerName, signature, notes: '发布说明', publishedAt: '2026-09-12T00:00:00Z' });
  const files = new Map([
    [installerName, Buffer.from('test installer bytes')],
    [`${installerName}.sig`, Buffer.from(signature)],
    ['latest.json', Buffer.from(JSON.stringify(manifest))],
  ]);
  if (compareVersions(version, '0.7.1-0') >= 0) files.set(`Taskrail-${version}-arm64.apk`, Buffer.from('test signed APK bytes'));
  const sums = [...files].map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}`).join('\n');
  files.set('SHA256SUMS', Buffer.from(`${sums}\n`));
  return { repository, version, manifest, files, installerName };
}
