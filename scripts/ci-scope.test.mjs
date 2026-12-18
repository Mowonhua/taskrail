import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { classify, plan } from './ci-scope.mjs';

const light = { release: false, frontend: false, rust: false, mobile: false, android: false };
const full = { release: true, frontend: true, rust: true, mobile: true, android: true };
const push = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'head' };

test('普通文档、展示图片和轻量检查自身无需构建，打包资源与未知路径不能豁免', () => {
  assert.deepEqual(classify(['AGENTS.md', 'README.md', 'docs/发布.md', 'features/mobile.md', 'assets/readme/mobile.png',
    'scripts/check-docs.mjs', 'scripts/ci-scope.mjs', 'scripts/ci-scope.test.mjs']), light);
  for (const file of ['docs/releases/v1.0.0.md', 'docs/licenses/icons/SOURCES.md', 'themes/paper.json',
    'package-lock.json', 'src-tauri/Cargo.toml', 'src/lib/collaboration/agent-guide.json', 'src/lib/contracts.ts',
    'src-tauri/src/topics/rpc.rs', 'vite.config.ts', '.github/workflows/ci.yml', 'new-component/file']) {
    assert.deepEqual(classify(['README.md', file]), full, file);
  }
  assert.deepEqual(classify(['assets/skills/taskrail/SKILL.md']), { ...light, rust: true });
});

test('独立发布脚本只加跑发布检查，混合提交保留其他检查', () => {
  const release = { ...light, release: true };
  for (const script of ['release.mjs', 'release.test.mjs', 'release-policy.mjs', 'release-policy.test.mjs',
    'release-github.mjs', 'release-github.test.mjs', 'release-fixture.mjs']) {
    assert.deepEqual(classify(['docs/发布.md', `scripts/${script}`]), release, script);
  }
  const policy = 'scripts/release-policy.mjs';
  assert.deepEqual(classify([policy, 'src-tauri/src/storage.rs']), { ...release, rust: true });
  assert.deepEqual(classify(['src/App.svelte', policy]), { ...release, frontend: true, mobile: true });
  assert.deepEqual(classify([policy, 'scripts/release-unknown.mjs']), full);
});

test('混合提交合并各自检查，移动界面不能漏跑前端', () => {
  const desktop = 'src/lib/WindowControls.svelte';
  const rust = 'src-tauri/src/storage.rs';
  assert.deepEqual(classify([desktop]), { ...light, frontend: true });
  assert.deepEqual(classify([rust]), { ...light, rust: true });
  assert.deepEqual(classify([desktop, rust]), { ...light, frontend: true, rust: true });
  assert.deepEqual(classify(['src/lib/updater/tauri.ts', 'src-tauri/installer/cli.nsh']), { ...light, frontend: true, rust: true });
  assert.deepEqual(classify(['src/app.css']), { ...light, frontend: true, mobile: true });
  assert.deepEqual(classify(['src/App.svelte', rust]), { ...full, release: false, android: false });
});

test('Android 原生改动只构建调试包，混合提交保留独立的平台检查', () => {
  const activity = 'src-tauri/gen/android/app/src/main/java/app/taskrail/mobile/MainActivity.kt';
  const native = { ...light, android: true };
  for (const path of [activity, 'src-tauri/plugins/mobile/src/lib.rs', 'src-tauri/plugins/mobile/android/src/main/java/AndroidUpdater.kt',
    'src-tauri/src/topics/client/vault/android.rs', 'scripts/build-android.ps1']) {
    assert.deepEqual(classify([path]), native, path);
  }
  assert.deepEqual(classify(['src-tauri/tauri.android.conf.json', 'docs/releases/android/v0.9.2.md']), { ...native, release: true });
  assert.deepEqual(classify(['src-tauri/src/desktop_update.rs', 'docs/releases/windows/v0.9.2.md']), { ...light, rust: true, release: true });
  assert.deepEqual(classify([activity, 'src/lib/updater/android.ts']), { ...native, frontend: true, mobile: true });
  assert.deepEqual(classify([activity, 'src-tauri/src/desktop_update.rs']), { ...native, rust: true });
  assert.deepEqual(classify([activity, 'src/lib/contracts.ts']), full);
});

test('连续推送覆盖上次成功以来的全部路径，PR 则使用目标分支版本', () => {
  const diff = (...args) => {
    if (args[0] === 'tag') return '';
    assert.ok(args.includes('base') && args.includes('head'));
    return 'README.md\0src-tauri/src/storage.rs\0';
  };
  const previous = () => [{ head_sha: 'base' }];
  assert.deepEqual(plan(push, previous, diff), { ...light, rust: true });
  assert.deepEqual(plan({ ...push, GITHUB_EVENT_NAME: 'pull_request', PR_BASE: 'base' }, assert.fail, diff), { ...light, rust: true });
  assert.deepEqual(plan(push, () => [], diff), full);
});

test('仅同版本 Release 可接管 main，未指定平台的标签、手动和复用调用全检', () => {
  const tag = 'windows-v' + JSON.parse(readFileSync('package.json', 'utf8')).version;
  const androidTag = 'android-v' + JSON.parse(readFileSync('src-tauri/tauri.android.conf.json', 'utf8')).version;
  const run = { head_branch: tag, status: 'in_progress', html_url: 'https://example.org/release' };
  const tagged = release => plan(push, workflow => workflow === 'release' ? [release] : [], () => tag);
  assert.deepEqual(tagged(run), light);
  assert.deepEqual(plan(push, () => [{ ...run, head_branch: androidTag }], () => androidTag), light);
  assert.deepEqual(tagged({ ...run, head_branch: androidTag }), full);
  assert.deepEqual(tagged({ ...run, head_branch: 'v0.0.0-other' }), full);
  assert.deepEqual(tagged({ ...run, status: 'completed', conclusion: 'failure' }), full);
  assert.deepEqual(plan({ ...push, GITHUB_REF: 'refs/tags/' + tag }, assert.fail), full);
  assert.deepEqual(plan({ ...push, GITHUB_EVENT_NAME: 'workflow_dispatch' }, assert.fail), full);
  assert.deepEqual(plan({ ...push, FULL_CHECK: 'true' }, assert.fail), full);
});

test('标签按目标平台检查，正式构建不重复生成 Android 调试包', () => {
  const release = { ...push, GITHUB_REF: 'refs/tags/v1.0.0', FULL_CHECK: 'true' };
  assert.deepEqual(plan({ ...release, GITHUB_REF: 'refs/tags/android-v1.0.1', RELEASE_TARGET: 'android' }), { ...full, rust: false, android: false });
  assert.deepEqual(plan({ ...release, GITHUB_REF: 'refs/tags/windows-v1.0.1', RELEASE_TARGET: 'windows' }), { ...full, mobile: false, android: false });
  assert.deepEqual(plan({ ...release, RELEASE_TARGET: 'both' }), { ...full, android: false });
});
