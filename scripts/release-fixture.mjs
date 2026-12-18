import { createHash } from 'node:crypto';
import { compareVersions, createUpdateManifest } from './release-policy.mjs';

export function releaseFixture(version = '0.1.0-alpha.1', target = 'both') {
  const repository = 'Mowonhua/taskrail';
  const installerName = `Taskrail_${version}_x64-setup.exe`;
  const signature = Buffer.from('untrusted comment: signature from minisign secret key\nRWQtest\n').toString('base64');
  const notes = '发布说明';
  const files = new Map();
  let manifest = null;
  if (target !== 'android') {
    manifest = createUpdateManifest({ repository, version, target, installerName, signature, notes, publishedAt: '2026-09-12T00:00:00Z' });
    files.set(installerName, Buffer.from('test installer bytes'));
    files.set(`${installerName}.sig`, Buffer.from(signature));
    files.set('latest.json', Buffer.from(JSON.stringify(manifest)));
  }
  if (target !== 'windows' && compareVersions(version, '0.7.1-0') >= 0) files.set(`Taskrail-${version}-arm64.apk`, Buffer.from('test signed APK bytes'));
  const sums = [...files].map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}`).join('\n');
  files.set('SHA256SUMS', Buffer.from(`${sums}\n`));
  return { repository, version, manifest, files, installerName, notes, target };
}
