import { spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { mkdirSync, readFileSync, renameSync, rmSync, writeFileSync } from 'node:fs';
import { dirname, isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { parseArgs } from 'node:util';

const deadline = Date.now() + 27000;
const environment = { ...process.env };
for (const name of Object.keys(environment)) {
  if (/^(ORCA|TASKRAIL)_/i.test(name)) delete environment[name];
}

function digest(...values) {
  return createHash('sha256').update(JSON.stringify(values)).digest('hex');
}

function invoke(executable, args) {
  const remaining = deadline - Date.now();
  if (remaining <= 0) throw new Error('Orca 调用超时');
  const result = spawnSync(executable, [...args, '--json'], {
    encoding: 'utf8', windowsHide: true, env: environment,
    timeout: Math.min(10000, remaining), maxBuffer: 8 * 1024 * 1024,
  });
  if (result.error || result.signal) throw new Error('无法调用 Orca');
  const response = JSON.parse(result.stdout);
  if (args.includes('--now') && response.error?.code === 'agent_unavailable') {
    return { status: 'refused' };
  }
  if (result.status !== 0 || response.ok !== true || !response.result) {
    throw new Error('Orca 未确认请求');
  }
  return response.result;
}

function listChats(executable, bot) {
  const result = invoke(executable, ['bot', 'chats', '--bot', bot]);
  if (result.bot !== bot || !Array.isArray(result.chats)) throw new Error('Orca Bot 不匹配');
  return result.chats.filter(chat => !chat.closed && typeof chat.id === 'string' && chat.id);
}

function send(executable, chatId, message) {
  const args = ['agent', 'send', 'orca_session_id:' + chatId, message];
  const result = invoke(executable, [...args, '--now']);
  if (result.status === 'accepted') return;
  if (result.status === 'refused' && invoke(executable, args).status === 'accepted') return;
  throw new Error('Orca 未接收通知');
}

function readState(file) {
  try {
    return JSON.parse(readFileSync(file, 'utf8'));
  } catch (error) {
    if (error.code !== 'ENOENT') throw error;
    return { sessions: {}, processed: [] };
  }
}

function saveState(file, state) {
  const temporary = file + '.' + randomUUID();
  try {
    writeFileSync(temporary, JSON.stringify(state), { mode: 0o600, flag: 'wx' });
    renameSync(temporary, file);
  } finally {
    rmSync(temporary, { force: true });
  }
}

function deliver() {
  const { values: { bot, orca } } = parseArgs({
    options: { bot: { type: 'string' }, orca: { type: 'string' } },
  });
  if (!bot?.trim() || bot === '<Bot 名称>' || (orca !== undefined && !isAbsolute(orca))) {
    throw new Error('请指定 --bot 和有效的 Orca 命令');
  }
  const executable = orca ?? (process.platform === 'linux' ? 'orca-ide' : 'orca');
  const event = JSON.parse(readFileSync(0, 'utf8'));
  const { bindingId, agentId, kind, message, idempotencyKey, conversationKey } = event;
  const required = [bindingId, agentId, message, idempotencyKey, kind];
  required.push(kind === 'test' ? event.notifyCode : conversationKey);
  if (event.version !== 1 || required.some(value => typeof value !== 'string' || !value.trim())) {
    throw new Error('无效的 Taskrail 通知');
  }

  const directory = join(dirname(fileURLToPath(import.meta.url)), 'orca-state');
  mkdirSync(directory, { recursive: true, mode: 0o700 });
  const scope = digest(bindingId, agentId, bot);
  const file = join(directory, scope + '.json');
  const state = readState(file);
  if (state.processed.includes(idempotencyKey)) return;

  const chats = listChats(executable, bot);
  if (kind === 'test') {
    const home = chats.find(chat => chat.home);
    if (!home) throw new Error('Orca Home Chat 不可用');
    send(executable, home.id, message);
  } else {
    const key = digest(scope, conversationKey);
    const current = chats.find(chat => chat.id === state.sessions[key]);
    if (current) {
      send(executable, current.id, message);
    } else {
      const subject = 'Taskrail ' + digest(key, idempotencyKey).slice(0, 20);
      const matches = chat => !chat.home && (chat.title?.includes(subject) || chat.lastAsked?.includes(subject));
      let created = chats.find(matches);
      if (!created && state.pending?.[key] !== subject) {
        const address = 'bot:' + bot;
        invoke(executable, [
          'orchestration', 'send', '--from', address, '--to', address, '--chat', 'new',
          '--type', 'handoff', '--subject', subject, '--body', message,
        ]);
        state.pending ??= {};
        state.pending[key] = subject;
        saveState(file, state);
        created = listChats(executable, bot).find(matches);
      }
      if (!created) throw new Error('未找到新建的 Orca 会话');
      if (state.pending) delete state.pending[key];
      state.sessions[key] = created.id;
    }
  }
  state.processed.push(idempotencyKey);
  state.processed = state.processed.slice(-1000);
  saveState(file, state);
}

try {
  deliver();
} catch {
  console.error('Orca 未确认投递，请检查目标 Bot、Orca 运行状态及命令路径。');
  process.exitCode = 1;
}
