import assert from 'node:assert/strict';
import { mkdtemp, mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { prepareRelease, readReleasePlan, readReleaseVersion } from './release.mjs';
import { verifyReleaseFiles } from './release-policy.mjs';

async function releaseRoot(context) {
  const root = await mkdtemp(join(tmpdir(), 'taskrail-release-'));
  context.after(() => rm(root, { recursive: true, force: true }));
  const version = '0.7.1';
  const bundle = join(root, 'src-tauri/target/release/bundle/nsis');
  await mkdir(bundle, { recursive: true });
  await mkdir(join(root, 'docs/releases'), { recursive: true });
  await writeFile(join(root, 'package.json'), JSON.stringify({ version }));
  await writeFile(join(root, 'package-lock.json'), JSON.stringify({ version, packages: { '': { version } } }));
  await writeFile(join(root, 'src-tauri/tauri.conf.json'), JSON.stringify({ version }));
  await writeFile(join(root, 'src-tauri/tauri.android.conf.json'), JSON.stringify({ version }));
  await writeFile(join(root, 'src-tauri/Cargo.toml'), `[package]\nname = "taskrail"\nversion = "${version}"\n`);
  await writeFile(join(root, 'src-tauri/Cargo.lock'), `version = 4\n\n[[package]]\nname = "dependency"\nversion = "9.0.0"\n\n[[package]]\nname = "taskrail"\nversion = "${version}"\n`);
  await writeFile(join(root, `docs/releases/v${version}.md`), '首个预发布版本。\n');
  await writeFile(join(bundle, `Taskrail_${version}_x64-setup.exe`), 'installer');
  await writeFile(join(bundle, `Taskrail_${version}_x64-setup.exe.sig`), 'signature');
  return { root, version, bundle, tag: `v${version}`, repository: 'Mowonhua/taskrail', output: join(root, 'output') };
}

test('发布整理要求同版本 APK 并产生可校验的五项资源，清单与 lockfile 漂移立即失败', async (context) => {
  const { root, version, output } = await releaseRoot(context);
  assert.equal((await readReleaseVersion(root, `v${version}`)).version, version);
  await assert.rejects(prepareRelease({ root, output, repository: 'Mowonhua/taskrail', tag: `v${version}` }), /ENOENT/);
  await mkdir(join(root, 'dist-android'));
  await writeFile(join(root, `dist-android/Taskrail-${version}-arm64.apk`), 'signed APK');
  await prepareRelease({ root, output, repository: 'Mowonhua/taskrail', tag: `v${version}` });
  const files = new Map(await Promise.all((await readdir(output)).map(async (name) => [name, await readFile(join(output, name))])));
  assert.equal(files.size, 5);
  assert.equal(verifyReleaseFiles(files, 'Mowonhua/taskrail', version).notes, '首个预发布版本。\n');
  await writeFile(join(root, 'src-tauri/Cargo.lock'), '[[package]]\nname = "taskrail"\nversion = "0.1.0"\n');
  await assert.rejects(readReleaseVersion(root), /Cargo.lock/);
});

test('单端整理要求标签与说明匹配，无需另一端的构建目录', async context => {
  for (const target of ['android', 'windows']) {
    const plan = await releaseRoot(context);
    const { root, version, tag, output, repository, bundle } = plan;
    const notes = join(root, 'docs/releases', tag + '.md');
    const platformNotes = join(root, 'docs/releases', target, tag + '.md');
    await mkdir(join(root, 'docs/releases', target));
    await writeFile(platformNotes, '单端更新');
    plan.tag = target + '-' + tag;
    await assert.rejects(readReleasePlan(root, tag), /冲突/);
    await assert.rejects(readReleasePlan(root, plan.tag), /冲突/);
    await rm(notes);
    assert.equal((await readReleasePlan(root, plan.tag)).target, target);
    if (target === 'android') {
      await rename(bundle, join(root, 'unused'));
      await mkdir(join(root, 'dist-android'));
      await writeFile(join(root, 'dist-android', `Taskrail-${version}-arm64.apk`), 'signed APK');
    }
    await prepareRelease(plan);
    const files = new Map(await Promise.all((await readdir(output)).map(async name => [name, await readFile(join(output, name))])));
    assert.equal(files.size, target === 'android' ? 2 : 4);
    assert.equal(verifyReleaseFiles(files, repository, version, target)?.notes, target === 'android' ? undefined : '单端更新');
    assert.throws(() => verifyReleaseFiles(files, repository, version), /资源/);
    await writeFile(platformNotes, '  ');
    await assert.rejects(readReleasePlan(root, plan.tag), /为空/);
    await rm(platformNotes);
    await assert.rejects(readReleasePlan(root, plan.tag), /缺少/);
  }
});

test('同号补丁按标签读取各自说明，Android 可继续升级而 Windows 保持原版本', async context => {
  const { root, tag } = await releaseRoot(context);
  const releases = join(root, 'docs/releases');
  await rm(join(releases, tag + '.md'));
  for (const platform of ['android', 'windows']) {
    await mkdir(join(releases, platform));
    await writeFile(join(releases, platform, tag + '.md'), platform);
  }
  for (const platform of ['android', 'windows']) {
    assert.equal((await readReleasePlan(root, platform + '-' + tag)).notes, platform);
  }
  await writeFile(join(root, 'src-tauri/tauri.android.conf.json'), '{"version":"0.7.2"}');
  await writeFile(join(releases, 'android/v0.7.2.md'), '新补丁');
  assert.equal((await readReleasePlan(root, 'android-v0.7.2')).version, '0.7.2');
  assert.equal((await readReleasePlan(root, 'windows-v0.7.1')).version, '0.7.1');
  await assert.rejects(readReleasePlan(root, 'v0.7.2'), /Windows/);
  await assert.rejects(readReleasePlan(root, 'android-v0.7.1'), /Android/);
});
