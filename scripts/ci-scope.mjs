import { execFileSync } from 'node:child_process';
import { appendFileSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const full = { release: true, frontend: true, rust: true, mobile: true, android: true };
const light = { release: false, frontend: false, rust: false, mobile: false, android: false };

const lightweightScripts = new Set([
  'scripts/check-docs.mjs',
  'scripts/ci-scope.mjs',
  'scripts/ci-scope.test.mjs',
]);

const releaseScripts = new Set([
  'scripts/release.mjs',
  'scripts/release.test.mjs',
  'scripts/release-policy.mjs',
  'scripts/release-policy.test.mjs',
  'scripts/release-github.mjs',
  'scripts/release-github.test.mjs',
  'scripts/release-fixture.mjs',
]);

const androidFiles = new Set([
  'scripts/build-android.ps1',
  'scripts/configure-android.mjs',
  'scripts/gradle-mirror.init.gradle',
  'src-tauri/tauri.android.conf.json',
  'src-tauri/capabilities/android.json',
  'src-tauri/src/topics/client/vault/android.rs',
]);

const windowsFiles = new Set([
  'scripts/check-windows-cli.ps1',
  'src-tauri/installer/cli.nsh',
  'src-tauri/icons/icon.ico',
  'src/lib/updater/tauri.ts',
  'src/lib/updater/tauri.test.ts',
]);

const sharedFiles = new Set([
  'src/lib/contracts.ts',
  'src/lib/assignments/types.ts',
  'src/lib/live/protocol.ts',
  'src/lib/collaboration/agent-guide.json',
  'src/lib/collaboration/client.ts',
  'src/lib/collaboration/vault.ts',
  'src/lib/topics/types.ts',
  'src/lib/topics/tauri.ts',
  'src/lib/topics/backups.ts',
  'src/lib/session/topic-transfer.ts',
  'src/lib/canvas/assets.ts',
  'src-tauri/src/lib.rs',
  'src-tauri/src/topics/client.rs',
  'src-tauri/src/topics/commands.rs',
  'src-tauri/src/topics/rpc.rs',
  'src-tauri/src/topics/mod.rs',
]);

// 只豁免明确不参与打包的文档。许可、发行说明和嵌入二进制的 Skill 仍需验证。
function isDocumentation(file) {
  return ['README.md', 'AGENTS.md'].includes(file) ||
    /^(?:docs\/(?!releases\/|licenses\/)|features\/).+\.md$/.test(file) ||
    /^assets\/readme\/.+\.(?:png|webp|gif|svg|jpe?g)$/i.test(file);
}

export function classify(files, log) {
  const checks = { ...light };
  for (const file of files) {
    if (isDocumentation(file) || lightweightScripts.has(file)) continue;
    if (releaseScripts.has(file) || /^docs\/releases\/(android|windows)\/v[^/]+\.md$/.test(file)) {
      checks.release = true;
      continue;
    }
    if (androidFiles.has(file) || file.startsWith('src-tauri/gen/android/') || file.startsWith('src-tauri/plugins/mobile/')) {
      checks.android = true;
      if (file === 'src-tauri/tauri.android.conf.json') checks.release = true;
      continue;
    }
    if (windowsFiles.has(file)) {
      checks.frontend = true;
      checks.rust = true;
      continue;
    }
    if (/^src\/lib\/(?:files|updater)\/android(?:\.test)?\.ts$/.test(file)) {
      checks.frontend = true;
      checks.mobile = true;
      continue;
    }
    if (sharedFiles.has(file) || file.startsWith('src/lib/files/') || file.startsWith('src/lib/updater/') ||
        /\.config\.[cm]?[jt]s$/.test(file)) {
      log?.(`共享代码或配置触发全量检查 ${JSON.stringify(file)}`);
      return full;
    }
    if (file.startsWith('src-tauri/src/') || file.startsWith('src-tauri/tests/') || file.startsWith('assets/skills/')) {
      checks.rust = true;
    } else if (file.startsWith('tests/') || /^src\/.+\.(?:test|spec)\.ts$/.test(file) ||
               /^src\/lib\/(?:WindowControls\.svelte|window-material\.ts|card-window\.ts)$/.test(file)) {
      checks.frontend = true;
    } else if (file.startsWith('src/') || file === 'index.html' ||
               file.startsWith('scripts/test-mobile-') || file === 'scripts/test-android-selection.mjs') {
      checks.frontend = true;
      checks.mobile = true;
    } else {
      log?.(`未单独分流的路径触发全量检查 ${JSON.stringify(file)}`);
      return full;
    }
  }
  return checks;
}

const git = (...args) => execFileSync('git', args, { encoding: 'utf8' });

function runs(workflow, query) {
  const endpoint = `repos/${process.env.GITHUB_REPOSITORY}/actions/workflows/${workflow}.yml/runs?event=push&${query}`;
  return JSON.parse(execFileSync('gh', ['api', endpoint], { encoding: 'utf8', timeout: 15000 })).workflow_runs;
}

export function plan(env, listRuns = runs, gitCommand = git) {
  const { GITHUB_SHA: head, GITHUB_EVENT_NAME: event, GITHUB_REF: ref, PR_BASE, FULL_CHECK } = env;
  if (event === 'push' && ref?.startsWith('refs/tags/') && env.RELEASE_TARGET) {
    // Release 在检查通过后直接构建所选平台，避免再构建一次 Android 调试包。
    const target = env.RELEASE_TARGET;
    return { ...full, rust: target !== 'android', mobile: target !== 'windows', android: false };
  }
  if (FULL_CHECK === 'true' || ref?.startsWith('refs/tags/') || event === 'workflow_dispatch') return full;
  let base;
  if (event === 'pull_request') {
    // checkout 使用 PR 的合并提交，直接与本次事件的目标分支版本比较。
    base = PR_BASE;
  } else if (event === 'push' && ref === 'refs/heads/main') {
    const windows = JSON.parse(readFileSync('package.json', 'utf8')).version;
    const android = JSON.parse(readFileSync('src-tauri/tauri.android.conf.json', 'utf8')).version;
    const candidates = [`windows-v${windows}`, `android-v${android}`];
    if (windows === android) candidates.push(`v${windows}`);
    const tags = gitCommand('tag', '--points-at', head).split(/\r?\n/).filter(tag => candidates.includes(tag));
    if (tags.length) {
      const release = listRuns('release', `head_sha=${head}`).find(run =>
        tags.includes(run.head_branch) && (['queued', 'in_progress'].includes(run.status) || run.conclusion === 'success'));
      if (release) {
        console.log(`同一提交由 Release 执行所选平台检查：${release.html_url}`);
        return light;
      }
    }
    // 连续推送会取消前一次 CI，不能只比较本次 push 的 before。
    base = listRuns('ci', 'branch=main&status=success&per_page=1')[0]?.head_sha;
  }
  if (!base || base === head) return full;
  gitCommand('merge-base', '--is-ancestor', base, head);
  const files = gitCommand('diff', '--name-only', '--no-renames', '-z', base, head, '--').split('\0').filter(Boolean);
  console.log(`检查范围 ${base}..${head}，共 ${files.length} 个文件`);
  return classify(files, console.log);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  let checks = full;
  try {
    checks = plan(process.env);
  } catch (error) {
    console.warn('无法确定变更范围，执行全量检查。', error.message);
  }
  for (const [key, value] of Object.entries(checks)) {
    console.log(`${key}=${value}`);
    appendFileSync(process.env.GITHUB_OUTPUT, `${key}=${value}\n`);
  }
}
