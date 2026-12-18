import { createHash } from 'node:crypto';


function parseVersion(version) {
  const match = typeof version === 'string' && /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)(?:-([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?(?:\+([0-9A-Za-z-]+(?:\.[0-9A-Za-z-]+)*))?$/.exec(version);
  if (!match) throw new Error(`非法 SemVer：${version}`);
  const prerelease = match[4]?.split('.') ?? [];
  if (prerelease.some((part) => /^\d+$/.test(part) && part.length > 1 && part.startsWith('0'))) throw new Error(`非法 SemVer：${version}`);
  return { core: match.slice(1, 4), prerelease };
}


export function parseReleaseTag(tag) {
  const match = typeof tag === 'string' && /^(?:(android|windows)-)?v(.+)$/.exec(tag);
  if (!match) throw new Error(`发布标签无效：${tag}`);
  const [, target = 'both', version] = match;
  const { core, prerelease } = parseVersion(version);
  if (target !== 'both' && core[2] === '0') throw new Error('新主次版本必须使用双端标签，单端补丁号须大于零');
  return { version, target, prerelease: prerelease.length > 0 };
}

export function validateReleaseVersions(versions, tag, androidVersion = versions.npm) {
  const windowsVersion = versions.npm;
  const windows = parseVersion(windowsVersion);
  const android = parseVersion(androidVersion);
  for (const [name, actual] of Object.entries(versions)) {
    if (actual !== windowsVersion) throw new Error(`版本不一致：${name} 为 ${actual}，应为 ${windowsVersion}`);
  }
  if (android.core[0] !== windows.core[0] || android.core[1] !== windows.core[1]) {
    throw new Error(`两端主次版本不一致：Windows ${windowsVersion}，Android ${androidVersion}`);
  }
  if (tag === undefined) return { version: windowsVersion, prerelease: windows.prerelease.length > 0 };
  const { target, version, prerelease } = parseReleaseTag(tag);
  if (target !== 'android' && version !== windowsVersion) throw new Error(`标签 ${tag} 与 Windows 版本 ${windowsVersion} 不一致`);
  if (target !== 'windows' && version !== androidVersion) throw new Error(`标签 ${tag} 与 Android 版本 ${androidVersion} 不一致`);
  if (releaseArtifacts(version, target).apkName) {
    const [major, minor, patch] = android.core.map(Number);
    if (major > 20 || minor > 99 || patch > 999) throw new Error('版本超出 Android 构建号可编码范围');
    if (prerelease && !/^(alpha|beta|rc)(\.(0|[1-9]\d?))?$/.test(android.prerelease.join('.'))) {
      throw new Error('Android 预发布版本须使用 alpha、beta 或 rc，可附加 .0 至 .99');
    }
  }
  return { version, prerelease };
}

export function compareVersions(left, right) {
  const a = parseVersion(left);
  const b = parseVersion(right);
  for (let index = 0; index < 3; index += 1) {
    if (a.core[index] !== b.core[index]) return BigInt(a.core[index]) > BigInt(b.core[index]) ? 1 : -1;
  }
  if (a.prerelease.length === 0 || b.prerelease.length === 0) return Math.sign(b.prerelease.length) - Math.sign(a.prerelease.length);
  for (let index = 0; index < Math.max(a.prerelease.length, b.prerelease.length); index += 1) {
    const x = a.prerelease[index];
    const y = b.prerelease[index];
    if (x === y) continue;
    if (x === undefined) return -1;
    if (y === undefined) return 1;
    const xNumeric = /^\d+$/.test(x);
    const yNumeric = /^\d+$/.test(y);
    if (xNumeric && yNumeric) return BigInt(x) > BigInt(y) ? 1 : -1;
    if (xNumeric !== yNumeric) return xNumeric ? -1 : 1;
    return x > y ? 1 : -1;
  }
  return 0;
}

export function releaseArtifacts(version, target = 'both') {
  parseVersion(version);
  if (!['both', 'android', 'windows'].includes(target)) throw new Error('发布平台无效');
  const installerName = target === 'android' ? null : `Taskrail_${version}_x64-setup.exe`;
  const signatureName = installerName ? `${installerName}.sig` : null;
  // v0.7.1 之前的历史发布没有 APK。
  const includeAndroid = target === 'android' || (target === 'both' && compareVersions(version, '0.7.1-0') >= 0);
  const apkName = includeAndroid ? `Taskrail-${version}-arm64.apk` : null;
  const names = installerName ? [installerName, signatureName, 'latest.json'] : [];
  if (apkName) names.push(apkName);
  return { installerName, signatureName, apkName, names };
}

export function createUpdateManifest({ repository, version, target = 'both', installerName, signature, notes, publishedAt }) {
  const artifacts = releaseArtifacts(version, target);
  const tag = target === 'windows' ? `windows-v${version}` : `v${version}`;
  if (!/^[A-Za-z0-9_-]+\/[A-Za-z0-9_.-]+$/.test(repository)) throw new Error('GitHub 仓库名称无效');
  if (!artifacts.installerName || installerName !== artifacts.installerName) throw new Error('安装包文件名与版本不一致');
  if (typeof signature !== 'string' || signature.trim().length === 0) throw new Error('缺少更新签名正文');
  if (typeof notes !== 'string' || !Number.isFinite(Date.parse(publishedAt))) throw new Error('发布说明或日期无效');
  return {
    version,
    notes,
    pub_date: publishedAt,
    platforms: {
      'windows-x86_64': {
        signature: signature.trim(),
        url: `https://github.com/${repository}/releases/download/${tag}/${encodeURIComponent(installerName)}`,
      },
    },
  };
}

export function sha256(bytes) {
  return createHash('sha256').update(bytes).digest('hex');
}

export function verifyReleaseFiles(files, repository, version, target = 'both') {
  const { names } = releaseArtifacts(version, target);
  if (files.size !== names.length + 1 || [...names, 'SHA256SUMS'].some((name) => !files.get(name)?.length)) throw new Error('发布资源缺失或包含意外文件');
  const digests = new Map(names.map(name => [name, sha256(files.get(name))]));
  return verifyReleaseMetadata(files, digests, repository, version, target);
}

export function verifyReleaseMetadata(files, digests, repository, version, target = 'both') {
  const { installerName, signatureName, names } = releaseArtifacts(version, target);
  const rows = files.get('SHA256SUMS').toString('utf8').trim().split(/\r?\n/);
  if (rows.length !== names.length) throw new Error('资源摘要数量不正确');
  const checksums = new Map(rows.map((row) => {
    const match = /^([a-f0-9]{64}) {2}([^/\\]+)$/.exec(row);
    if (!match) throw new Error('资源摘要格式不正确');
    return [match[2], match[1]];
  }));
  for (const name of names) {
    if (!digests.has(name) || checksums.get(name) !== digests.get(name)) throw new Error(`资源摘要不匹配：${name}`);
  }
  if (!installerName) return null;
  const manifest = JSON.parse(files.get('latest.json').toString('utf8'));
  if (manifest.version !== version) throw new Error('更新清单版本与标签不一致');
  const expected = createUpdateManifest({ repository, version, target, installerName, signature: files.get(signatureName).toString('utf8'), notes: manifest.notes, publishedAt: manifest.pub_date });
  if (Object.keys(manifest.platforms ?? {}).length !== 1 || manifest.platforms?.['windows-x86_64']?.url !== expected.platforms['windows-x86_64'].url) throw new Error('更新清单下载地址与发布资源不一致');
  if (manifest.platforms['windows-x86_64'].signature !== expected.platforms['windows-x86_64'].signature) throw new Error('更新清单签名与发布资源不一致');
  return manifest;
}

export function selectChannelUpdates(current, manifest) {
  const { prerelease } = validateReleaseVersions({ npm: manifest.version });
  const updates = {};
  for (const channel of prerelease ? ['preview'] : ['stable', 'preview']) {
    if (!current[channel] || compareVersions(manifest.version, current[channel].version) > 0) updates[channel] = manifest;
  }
  return updates;
}
