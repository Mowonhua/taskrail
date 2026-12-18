import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { classify, plan } from './ci-scope.mjs';

const light = { frontend: false, rust: false, mobile: false };
const full = { frontend: true, rust: true, mobile: true };
const push = { GITHUB_EVENT_NAME: 'push', GITHUB_REF: 'refs/heads/main', GITHUB_SHA: 'head' };

test('仅普通文档和展示图片走轻量检查，打包资源与未知路径不能豁免', () => {
  assert.deepEqual(classify(['AGENTS.md', 'README.md', 'docs/发布.md', 'features/mobile.md', 'assets/readme/mobile.png']), light);
  for (const file of ['docs/releases/v1.0.0.md', 'docs/licenses/icons/SOURCES.md', 'themes/paper.json',
    'package-lock.json', 'src-tauri/Cargo.toml', 'src/lib/collaboration/agent-guide.json', 'src/lib/contracts.ts',
    'src-tauri/src/topics/rpc.rs', 'vite.config.ts', '.github/workflows/ci.yml', 'new-component/file']) {
    assert.deepEqual(classify(['README.md', file]), full, file);
  }
  assert.deepEqual(classify(['assets/skills/taskrail/SKILL.md']), { ...light, rust: true });
});

test('混合提交合并各自检查，移动界面不能漏跑前端', () => {
  const desktop = 'src/lib/WindowControls.svelte';
  const rust = 'src-tauri/src/storage.rs';
  assert.deepEqual(classify([desktop]), { ...light, frontend: true });
  assert.deepEqual(classify([rust]), { ...light, rust: true });
  assert.deepEqual(classify([desktop, rust]), { ...full, mobile: false });
  assert.deepEqual(classify(['src/app.css']), { ...full, rust: false });
  assert.deepEqual(classify(['src/App.svelte', rust]), full);
  assert.deepEqual(classify(['src-tauri/plugins/mobile/src/lib.rs']), full);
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

test('仅同版本 Release 可接管 main，标签、手动和复用调用始终全检', () => {
  const tag = 'v' + JSON.parse(readFileSync('package.json', 'utf8')).version;
  const run = { head_branch: tag, status: 'in_progress', html_url: 'https://example.org/release' };
  const tagged = release => plan(push, workflow => workflow === 'release' ? [release] : [], () => tag);
  assert.deepEqual(tagged(run), light);
  assert.deepEqual(tagged({ ...run, head_branch: 'v0.0.0-other' }), full);
  assert.deepEqual(tagged({ ...run, status: 'completed', conclusion: 'failure' }), full);
  assert.deepEqual(plan({ ...push, GITHUB_REF: 'refs/tags/' + tag }, assert.fail), full);
  assert.deepEqual(plan({ ...push, GITHUB_EVENT_NAME: 'workflow_dispatch' }, assert.fail), full);
  assert.deepEqual(plan({ ...push, FULL_CHECK: 'true' }, assert.fail), full);
});
