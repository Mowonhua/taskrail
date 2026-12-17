import { createHash } from 'node:crypto';
import { appendFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import { join, resolve } from 'node:path';
import { pathToFileURL } from 'node:url';
import { releaseArtifacts, createUpdateManifest, validateReleaseVersions, verifyReleaseFiles } from './release-policy.mjs';


export async function readReleaseVersion(root, tag) {
  const [npmText, npmLockText, tauriText, cargoText, cargoLockText] = await Promise.all(
    ['package.json', 'package-lock.json', 'src-tauri/tauri.conf.json', 'src-tauri/Cargo.toml', 'src-tauri/Cargo.lock'].map((name) => readFile(join(root, name), 'utf8')),
  );
  const npmLock = JSON.parse(npmLockText);
  const cargoPackage = cargoText.split('[package]')[1]?.split(/\r?\n\[/)[0];
  const cargoLockPackage = cargoLockText.split('[[package]]').find((block) => /^name\s*=\s*"taskrail"\s*$/m.test(block));
  return validateReleaseVersions({
    npm: JSON.parse(npmText).version,
    'package-lock.json': npmLock.version,
    'package-lock.json packages': npmLock.packages?.['']?.version,
    'tauri.conf.json': JSON.parse(tauriText).version,
    'Cargo.toml': cargoPackage?.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
    'Cargo.lock': cargoLockPackage?.match(/^version\s*=\s*"([^"]+)"/m)?.[1],
  }, tag);
}

export async function prepareRelease({ root, repository, tag, output }) {
  const { version } = await readReleaseVersion(root, tag);
  const { installerName, signatureName, apkName } = releaseArtifacts(version);
  const bundle = join(root, 'src-tauri/target/release/bundle/nsis');
  const [installer, signature, notes] = await Promise.all([
    readFile(join(bundle, installerName)),
    readFile(join(bundle, signatureName)),
    readFile(join(root, `docs/releases/${tag}.md`), 'utf8'),
  ]);
  const manifest = createUpdateManifest({ repository, version, installerName, signature: signature.toString('utf8'), notes, publishedAt: new Date().toISOString() });
  const files = new Map([
    [installerName, installer],
    [signatureName, signature],
    ['latest.json', Buffer.from(`${JSON.stringify(manifest, null, 2)}\n`)],
  ]);
  if (apkName) {
    files.set(apkName, await readFile(join(root, 'dist-android', apkName)));
  }
  const sums = [...files].map(([name, bytes]) => `${createHash('sha256').update(bytes).digest('hex')}  ${name}`).join('\n');
  files.set('SHA256SUMS', Buffer.from(`${sums}\n`));
  verifyReleaseFiles(files, repository, version);
  await mkdir(output, { recursive: true });
  if ((await readdir(output)).some((name) => !files.has(name))) throw new Error('发布输出目录包含其他文件，请选择独立空目录');
  await Promise.all([...files].map(([name, bytes]) => writeFile(join(output, name), bytes)));
  return output;
}


if (process.argv[1] && import.meta.url === pathToFileURL(resolve(process.argv[1])).href) {
  try {
    const [command, tag = process.env.GITHUB_REF_TYPE === 'tag' ? process.env.GITHUB_REF_NAME : undefined] = process.argv.slice(2);
    if (command === 'validate') {
      const info = await readReleaseVersion(process.cwd(), tag);
      console.log(`发布版本：${info.version}；预发布：${info.prerelease}`);
      if (process.env.GITHUB_OUTPUT) await appendFile(process.env.GITHUB_OUTPUT, `version=${info.version}\nprerelease=${info.prerelease}\n`);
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
