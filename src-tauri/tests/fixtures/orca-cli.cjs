const fs = require('node:fs');
const assert = require('node:assert/strict');
const { syncBuiltinESMExports } = require('node:module');

const file = process.env.MOCK_ORCA;
const state = JSON.parse(fs.readFileSync(file, 'utf8'));
const respond = result => ({ status: 0, stdout: JSON.stringify({ ok: true, result }) });

require('node:child_process').spawnSync = (exe, args, options) => {
  assert.equal(exe, file);
  assert.equal(options.env.ORCA_TERMINAL_HANDLE, undefined);
  assert.equal(args.at(-1), '--json');
  const flag = name => args[args.indexOf(name) + 1];
  if (args[0] === 'bot' && args[1] === 'chats') {
    const bot = flag('--bot');
    const chats = state.chats.filter(chat => chat.bot === bot);
    if (!state.noHome) chats.push({ id: 'home-' + bot, home: true });
    return respond({ bot, chats: state.hidden ? [] : chats });
  }
  if (args[0] === 'orchestration' && args[1] === 'send') {
    assert.equal(flag('--type'), 'handoff');
    assert.equal(flag('--chat'), 'new');
    assert.equal(flag('--from'), flag('--to'));
    const bot = flag('--to').slice(4);
    state.chats.push({ id: String(state.chats.length + 1), bot, title: flag('--subject') });
    state.sent.push([bot, flag('--body')]);
  } else {
    assert.deepEqual(args.slice(0, 2), ['agent', 'send']);
    if (state.fail) return { status: 1, stdout: '{"ok":false,"error":{"code":"runtime_unavailable"}}' };
    if (args.includes('--now') && state.busy) {
      return { status: 1, stdout: '{"ok":false,"error":{"code":"agent_unavailable"}}' };
    }
    state.sent.push([args[2], args[3], args.includes('--now')]);
  }
  fs.writeFileSync(file, JSON.stringify(state));
  return respond({ status: 'accepted' });
};
syncBuiltinESMExports();
