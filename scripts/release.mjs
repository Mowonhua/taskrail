import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseArtifacts, createUpdateManifest, parseReleaseTag, sha256, validateReleaseVersions, verifyReleaseFiles } from './release-policy.mjs';


export async function readReleaseVersion(root, tag) {
  const [npmText, npmLockText, tauriText, cargoText, cargoLockText, androidText] = await Promise.all(
    ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock', 'src-tauri/tauri.android.conf.json'].map((name) => readFile(join(root, name), 'utf8')),
  );
  const npmLock = JSON.parse(npmLockText);
  const cargoPackage = cargoText.split('[package]')[1]?.split(/\r?\n\[/)[0];
  const cargoLockPackage = cargoLockText.split('[[package]]').find((block) => /^name\s*=\s*"taskrail"\s*$/m.test(block));
  const windowsVersion = JSON.parse(npmText).version;
  const androidVersion = JSON.parse(androidText).version;
  if (!androidVersion) throw new Error('tauri.android.conf.json 缺少 Android 版本');
  const info = validateReleaseVersions({
    npm: windowsVersion,
    'package-lock.json': npmLock.version,
    'package-lock.json packages': npmLock.packages?.['']?.version,
    'tauri.conf.json': JSON.parse(tauriText).version,
    'Cargo.toml': cargoPackage?.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
    'Cargo.lock': cargoLockPackage?.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
  }, tag, androidVersion);
  return { ...info, windowsVersion, androidVersion };
}

export async function readReleasePlan(root, tag) {
  if (!tag) throw new Error('缺少发布标签');
  const info = await readReleaseVersion(root, tag);
  const { target } = parseReleaseTag(tag);
  const filename = `v${info.version}.md`;
  let notes;
  for (const scope of ['both', 'android', 'windows']) {
    if (target !== 'both' && scope !== 'both' && scope !== target) continue;
    const path = join(root, 'docs/releases', scope === 'both' ? '' : scope, filename);
    try {
      notes = await readFile(path, 'utf8');
      if (scope !== target) throw new Error(`双端与单端发布说明冲突：${path}`);
      if (!notes.trim()) throw new Error(`发布说明为空：${path}`);
    } catch (error) {
      if (error.code !== 'ENOENT') throw error;
    }
  }
  if (!notes) throw new Error(`${tag} 缺少对应平台的发布说明 ${filename}`);
  return { ...info, target, notes };
}

export async function prepareRelease({ root, repository, tag, output }) {
  const { version, target, notes } = await readReleasePlan(root, tag);
  const { installerName, signatureName, apkName } = releaseArtifacts(version, target);
  const files = new Map();
  if (installerName) {
    const bundle = join(root, 'src-tauri/target/release/bundle/nsis');
    const signature = await readFile(join(bundle, signatureName));
    const manifest = createUpdateManifest({ repository, version, target, installerName, signature: signature.toString('utf8'), notes, publishedAt: new Date().toISOString() });
    files.set(installerName, await readFile(join(bundle, installerName)));
    files.set(signatureName, signature);
    files.set('latest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`));
  }
  if (apkName) {
    files.set(apkName, await readFile(join(root, 'dist-android', apkName)));
  }
  const sums = [...files].map(([name, bytes]) => `${sha256(bytes)}  ${name}`).join('\n');
  files.set('SHA256SUMS', Buffer.from(`${sums}\n`));
  verifyReleaseFiles(files, repository, version, target);
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).some((name) => !files.has(name))) throw new Error('发布输出目录包含其他文件，请选择独立空目录');
  await Promise.all([...files].map(([name, bytes]) => writeFile(join(output, name), bytes)));
  return output;
}


if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined] = process.argv.slice(2);
    if (command === 'validate') {
      const info = tag ? await readReleasePlan(process.cwd(), tag) : await readReleaseVersion(process.cwd());
      console.log(`Windows ${info.windowsVersion}，Android ${info.androidVersion}，发布范围 ${info.target ?? '未选定'}`);
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${info.version}\nprerelease=${info.prerelease}\ntarget=${info.target ?? ''}\n`);
    } else if (command === 'prepare') {
      if (!process.env.GITHUB_REPOSITORY || !process.env.RELEASE_DIR || !tag) throw new Error('prepare 需要 GITHUB_REPOSITORY、RELEASE_DIR 和版本标签');
      console.log(await prepareRelease({ root: process.cwd(), repository: process.env.GITHUB_REPOSITORY, tag, output: resolve(process.env.RELEASE_DIR) }));
    } else {
      throw new Error('用法：node scripts/release.mjs validate [v版本] | prepare [v版本]');
    }
  } catch (error) {
    console.error(error.message);
    process.exitCode = 1;
  }
}
