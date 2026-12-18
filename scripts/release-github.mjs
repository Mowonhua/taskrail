import { readFile, readdir } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { readReleasePlan } from './release.mjs';
import { compareVersions, parseReleaseTag, releaseArtifacts, selectChannelUpdates, sha256, verifyReleaseFiles, verifyReleaseMetadata } from './release-policy.mjs';


/** 将 GitHub 的 JSON、资源上传及二进制下载收敛到可注入的 HTTP 边界。仅显式允许的 404 代表不存在。 */
function githubApi(repository, token, request) {
  return async (path, { method = 'GET', body, binary = false, optional = false } = {}) => {
    const url = path.startsWith('https://') ? path : `https://api.github.com/repos/${repository}${path}`;
    const response = await request(url, {
      method,
      headers: {
        Authorization: `Bearer ${token}`,
        Accept: binary ? 'application/octet-stream' : 'application/vnd.github+json',
        'X-GitHub-Api-Version': '2022-11-28',
        'User-Agent': 'Taskrail-release',
        ...(body ? { 'Content-Type': Buffer.isBuffer(body) ? 'application/octet-stream' : 'application/json' } : {}),
      },
      body: body ? Buffer.isBuffer(body) ? body : JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(120_000),
    });
    if (optional && response.status === 404) return null;
    if (!response.ok) throw new Error(`GitHub ${method} ${new URL(url).pathname} 失败：HTTP ${response.status}`);
    if (response.status === 204) return null;
    return binary ? Buffer.from(await response.arrayBuffer()) : response.json();
  };
}

async function checkPatchHistory(api, { version, target, prerelease }) {
  const [major, minor] = version.split('.');
  const line = `${major}.${minor}.`;
  let hasBase = false;
  for (let page = 1; ; page++) {
    const releases = await api(`/releases?per_page=100&page=${page}`);
    for (const release of releases) {
      if (release.draft) continue;
      const tag = release.tag_name;
      if (!/^(?:android-|windows-)?v\d+\.\d+\.\d+/.test(tag)) continue;
      const previous = parseReleaseTag(tag);
      if (!previous.version.startsWith(line)) continue;
      if (tag === `v${line}0` && !release.prerelease) hasBase = true;
      if (target !== 'both' && previous.target !== 'both' && target !== previous.target) continue;
      if (!prerelease && previous.prerelease) continue;
      if (compareVersions(version, previous.version) <= 0) {
        throw new Error(`所选平台版本 ${version} 未高于已发布的 ${tag}`);
      }
    }
    if (releases.length < 100) break;
  }
  if (target !== 'both' && !hasBase) throw new Error(`单端补丁需要已发布的双端正式版 v${line}0`);
}

function indexAssets(release, artifacts) {
  const expected = new Set([...artifacts.names, 'SHA256SUMS']);
  const assets = new Map();
  for (const asset of release.assets) {
    if (!expected.delete(asset.name) || asset.state !== 'uploaded' ||
        !Number.isSafeInteger(asset.id) || asset.id <= 0 || !Number.isSafeInteger(asset.size) || asset.size <= 0) {
      throw new Error(`Release 资源重名、异常或未上传完成：${asset.name}`);
    }
    if (asset.digest != null && !/^sha256:[a-f0-9]{64}$/.test(asset.digest)) {
      throw new Error(`GitHub 资源摘要格式错误：${asset.name}`);
    }
    assets.set(asset.name, asset);
  }
  if (expected.size) throw new Error(`Release 资源缺失：${[...expected].join('、')}`);
  return assets;
}

async function readAsset(api, asset) {
  const bytes = await api(`/releases/assets/${asset.id}`, { binary: true });
  if (bytes.length !== asset.size) throw new Error(`资源大小不匹配：${asset.name}`);
  return bytes;
}

async function verifyDraft(api, assets, localFiles) {
  const verified = new Map();
  for (const [name, asset] of assets) {
    const bytes = localFiles.get(name);
    if (asset.size !== bytes.length) throw new Error(`草稿资源大小不匹配：${name}`);
    const digest = asset.digest ?? `sha256:${sha256(await readAsset(api, asset))}`;
    if (digest !== `sha256:${sha256(bytes)}`) throw new Error(`草稿资源摘要不匹配：${name}`);
    verified.set(name, { id: asset.id, size: asset.size, digest });
  }
  return verified;
}

// 同一版本重新构建时签名和发布时间可能变化，频道必须引用原发布清单。
async function readPublishedManifest(api, assets, repository, version, target) {
  const { installerName, apkName } = releaseArtifacts(version, target);
  const files = new Map();
  const digests = new Map();
  for (const [name, asset] of assets) {
    const isPackage = name === installerName || name === apkName;
    if (isPackage && asset.digest) {
      digests.set(name, asset.digest.slice('sha256:'.length));
      continue;
    }
    const bytes = await readAsset(api, asset);
    const digest = sha256(bytes);
    if (asset.digest && asset.digest !== `sha256:${digest}`) throw new Error(`已发布资源摘要不匹配：${name}`);
    digests.set(name, digest);
    if (!isPackage) files.set(name, bytes);
  }
  const manifest = verifyReleaseMetadata(files, digests, repository, version, target);
  return { manifest, apkHash: digests.get(apkName) };
}

async function checkPublicDownload(request, url, asset) {
  const response = await request(url, {
    headers: { Range: 'bytes=0-0', 'Accept-Encoding': 'identity' },
    credentials: 'omit',
    signal: AbortSignal.timeout(30_000),
  });
  const reader = response.body?.getReader();
  try {
    const length = response.headers.get('content-length');
    const partial = response.status === 206 && (length === null || length === '1') &&
      response.headers.get('content-range') === `bytes 0-0/${asset.size}`;
    // 部分下载节点忽略 Range 并返回 200，核对整包长度后只读首块，随即取消后续传输。
    const whole = response.status === 200 && length === String(asset.size);
    const html = response.headers.get('content-type')?.toLowerCase().startsWith('text/html');
    const first = (partial || whole) && !html && reader ? await reader.read() : null;
    if (!first?.value?.length || (partial && first.value.length !== 1)) {
      throw new Error(`安装包匿名下载检查失败：${asset.name}（HTTP ${response.status}）`);
    }
  } finally {
    await reader?.cancel();
  }
}

async function promoteChannels(api, manifests, tag) {
  const ref = await api('/git/ref/heads/updates', { optional: true });
  const commit = ref ? await api(`/git/commits/${ref.object.sha}`) : null;
  const updates = {};
  for (const [prefix, manifest] of Object.entries(manifests)) {
    const current = {};
    if (ref) {
      for (const channel of ['stable', 'preview']) {
        const file = await api(`/contents/${prefix}${channel}.json?ref=${ref.object.sha}`, { optional: true });
        if (file) current[channel] = JSON.parse(Buffer.from(file.content, 'base64').toString('utf8'));
      }
    }
    for (const [channel, value] of Object.entries(selectChannelUpdates(current, manifest))) {
      updates[prefix + channel] = value;
    }
  }
  if (Object.keys(updates).length === 0) return [];
  const tree = await api('/git/trees', {
    method: 'POST',
    body: {
      ...(commit ? { base_tree: commit.tree.sha } : {}),
      tree: Object.entries(updates).map(([channel, value]) => ({ path: `${channel}.json`, mode: '100644', type: 'blob', content: `${JSON.stringify(value, null, 2)}\n` })),
    },
  });
  const next = await api('/git/commits', {
    method: 'POST',
    body: {
      message: `chore: 发布更新频道 ${tag}\n\n- 将已验证的 ${tag} 提升至 ${Object.keys(updates).join('、')} 频道`,
      tree: tree.sha,
      parents: ref ? [ref.object.sha] : [],
    },
  });
  if (ref) await api('/git/refs/heads/updates', { method: 'PATCH', body: { sha: next.sha, force: false } });
  if (!ref) await api('/git/refs', { method: 'POST', body: { ref: 'refs/heads/updates', sha: next.sha } });
  return Object.keys(updates);
}


export async function publishRelease({ repository, tag, directory, token, request = fetch, target: expectedTarget, notes }) {
  if (!token) throw new Error('缺少 GITHUB_TOKEN');
  const { version, prerelease, target } = parseReleaseTag(tag);
  if (expectedTarget !== undefined && expectedTarget !== target) throw new Error('发布标签与目标平台不一致');
  const localFiles = new Map(await Promise.all((await readdir(directory)).map(async (name) => [name, await readFile(join(directory, name))])));
  const artifacts = releaseArtifacts(version, target);
  let manifest = verifyReleaseFiles(localFiles, repository, version, target);
  const body = manifest?.notes ?? notes;
  if (typeof body !== 'string' || !body.trim()) throw new Error('缺少发布说明');
  const name = target === 'both' ? `Taskrail ${tag}` : `Taskrail ${target === 'android' ? 'Android' : 'Windows'} v${version}`;
  const api = githubApi(repository, token, request);
  let release = await api(`/releases/tags/${encodeURIComponent(tag)}`, { optional: true });
  if (!release || release.draft) await checkPatchHistory(api, { version, target, prerelease });
  if (!release) {
    release = await api('/releases', { method: 'POST', body: { tag_name: tag, name, body, draft: true, prerelease, make_latest: 'false' } });
  }
  const releaseId = release.id;
  function checkRelease(expectedDraft) {
    if (release.id !== releaseId || release.tag_name !== tag || release.prerelease !== prerelease || release.draft !== expectedDraft) {
      throw new Error('Release 的标识、标签或发布状态与预期不一致');
    }
  }
  let verified;
  if (release.draft) {
    checkRelease(true);
    for (const asset of release.assets) await api(`/releases/assets/${asset.id}`, { method: 'DELETE' });
    const uploadUrl = release.upload_url.replace(/\{.*$/, '');
    for (const [name, bytes] of localFiles) await api(`${uploadUrl}?name=${encodeURIComponent(name)}`, { method: 'POST', body: bytes });
    release = await api(`/releases/${release.id}`);
    checkRelease(true);
    verified = await verifyDraft(api, indexAssets(release, artifacts), localFiles);
    release = await api(`/releases/${release.id}`, { method: 'PATCH', body: { name, draft: false, prerelease, make_latest: prerelease ? 'false' : 'legacy', body } });
  }
  checkRelease(false);
  const assets = indexAssets(release, artifacts);
  const { installerName, apkName } = artifacts;
  let apkHash;
  if (verified) {
    for (const [name, asset] of assets) {
      const draft = verified.get(name);
      if (draft.id !== asset.id || draft.size !== asset.size || (asset.digest && draft.digest !== asset.digest)) {
        throw new Error(`公开后资源发生变化：${name}`);
      }
    }
    if (apkName) apkHash = verified.get(apkName).digest.slice('sha256:'.length);
  } else {
    ({ manifest, apkHash } = await readPublishedManifest(api, assets, repository, version, target));
  }
  const manifests = {};
  if (installerName) {
    await checkPublicDownload(request, manifest.platforms['windows-x86_64'].url, assets.get(installerName));
    manifests[''] = manifest;
  }
  if (apkName) {
    const apk = assets.get(apkName);
    if (apk.browser_download_url?.replace(/%2B/gi, '+') !== `https://github.com/${repository}/releases/download/${tag}/${apkName}`) {
      throw new Error('Android 安装包下载地址与发布资源不一致');
    }
    await checkPublicDownload(request, apk.browser_download_url, apk);
    if (!release.body?.trim() || !Number.isFinite(Date.parse(release.published_at)) || !apkHash) {
      throw new Error('Android 更新清单缺少已发布的说明、日期或摘要');
    }
    manifests['android/'] = {
      version, notes: release.body, pub_date: release.published_at,
      platforms: {
        'android-aarch64': { url: apk.browser_download_url, size: apk.size, sha256: apkHash },
      },
    };
  }
  const channels = await promoteChannels(api, manifests, tag);
  return { url: `https://github.com/${repository}/releases/tag/${tag}`, prerelease, channels };
}


if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const { GITHUB_REPOSITORY: repository, GITHUB_REF_NAME: tag, RELEASE_DIR: directory, GITHUB_TOKEN: token } = process.env;
    if (!repository || !tag || !directory) throw new Error('需要 GITHUB_REPOSITORY、GITHUB_REF_NAME 和 RELEASE_DIR');
    const { target, notes } = await readReleasePlan(process.cwd(), tag);
    console.log(JSON.stringify(await publishRelease({ repository, tag, target, notes, directory: resolve(directory), token }), null, 2));
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
