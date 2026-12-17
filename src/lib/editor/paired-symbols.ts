import { insertBracket } from '@codemirror/autocomplete';
import { CharCategory, EditorState, Prec, Transaction, codePointAt, codePointSize } from '@codemirror/state';
import { EditorView } from '@codemirror/view';

const OPENINGS: ReadonlyMap<string, string> = new Map([
  ['(', ')'], ['[', ']'], ['{', '}'], ['<', '>'], ['"', '"'], ["'", "'"],
  ['（', '）'], ['［', '］'], ['｛', '｝'], ['〈', '〉'], ['《', '》'], ['【', '】'],
  ['〔', '〕'], ['〖', '〗'], ['「', '」'], ['『', '』'], ['“', '”'], ['‘', '’'],
]);

const CLOSINGS: ReadonlyMap<string, string> = new Map([...OPENINGS].map(([open, close]) => [close, open]));

/** 输入法可能一次整体提交的成对文本到开符号；只有整段提交才会命中，逐个键入不受影响。 */
const PAIRS: ReadonlyMap<string, string> = new Map([...OPENINGS].map(([open, close]) => [open + close, open]));

/**
 * 方向性引号的开闭对应，与 OPENINGS 中的中文引号条目一致，单独列出供方向修正反查。
 * 说明：这两个符号的左右形状不同，输入法提交的闭引号不一定代表用户想收尾。
 */
const QUOTE_PAIRS: ReadonlyMap<string, string> = new Map([['“', '”'], ['‘', '’']]);
const QUOTE_CLOSINGS: ReadonlyMap<string, string> = new Map([...QUOTE_PAIRS].map(([open, close]) => [close, open]));

const PAIRABLE_BEFORE = new Set([...CLOSINGS.keys(), ':', ';', '，', '。', '、', '：', '；', '！', '？', '…', '—']);

/**
 * closeBrackets 的配对配置。
 * 说明：closeBrackets 只从语言数据的 `closeBrackets` 字段读取配对表，其默认表不含全角符号，这里补上。
 *   `<` 在 Markdown 中表示 HTML 标签与自动链接，交给键盘补齐会把 `<http://a>` 写成 `<http://a|>`，因此不纳入。
 *   优先级高于语言包，避免同名字段被覆盖。
 */
export const bracketCompletion = Prec.high(EditorState.languageData.of(() => [{
  closeBrackets: { brackets: [...OPENINGS.keys()].filter(open => open !== '<'), before: [...PAIRABLE_BEFORE].join('') },
}]));

const pendingSymbols = new WeakMap<EditorView, string>();

export const compositionBracketCompletion = [
  EditorView.inputHandler.of((view, from, to, text) => {
    if (!view.compositionStarted || view.state.readOnly) return false;
    const { main } = view.state.selection;
    if (text.length > 2 || text.length === 2 && codePointSize(codePointAt(text, 0)) === 1 || !main.empty || to !== main.to) return false;
    if (OPENINGS.has(text) || CLOSINGS.has(text)) pendingSymbols.set(view, text);
    else pendingSymbols.delete(view);
    return false;
  }),
  EditorView.domEventHandlers({
    compositionstart: (_event, view) => { pendingSymbols.delete(view); },
    compositionend: (_event, view) => { completeComposingSymbol(view); },
  }),
];

function completeComposingSymbol(view: EditorView): void {
  const text = pendingSymbols.get(view);
  pendingSymbols.delete(view);
  if (text === undefined || view.compositionStarted || view.state.readOnly) return;
  const state = view.state;
  const { main } = state.selection;
  const start = main.head - text.length;
  if (!main.empty || start < 0 || state.sliceDoc(start, main.head) !== text) return;
  // 方向性闭引号：输入法在新位置仍会提交上一次补齐留下的闭引号，按行内配对深度改写成开符号。
  const open = OPENINGS.has(text) ? text : quoteOpening(state, start, text);
  const close = open === undefined ? undefined : OPENINGS.get(open);
  if (open !== undefined && close !== undefined && close !== open) {
    const pair = insertBracket(state.update({ changes: { from: start, to: main.head } }).state, open);
    if (!pair) {
      // 右侧是普通文字，不补闭符号；但方向仍需修正，替换掉输入法提交的闭引号。
      if (open === text) return;
      view.dispatch(state.update({ changes: { from: start, to: main.head, insert: open }, selection: { anchor: start + open.length }, scrollIntoView: true, userEvent: 'input.type' }));
      return;
    }
    const changes = open === text
      ? { from: main.head, insert: close }
      : [{ from: start, to: main.head, insert: open }, { from: main.head, insert: close }];
    view.dispatch(state.update({
      changes,
      selection: { anchor: start + open.length },
      effects: pair.effects,
      scrollIntoView: true,
      userEvent: 'input.type',
    }));
    return;
  }
  if (!CLOSINGS.has(text) || state.sliceDoc(main.head, Math.min(main.head + text.length, state.doc.length)) !== text) return;
  view.dispatch({ changes: { from: start, to: main.head }, selection: { anchor: main.head }, scrollIntoView: true, userEvent: 'input.type' });
}

export const matchingBrackets = [...OPENINGS]
  .filter(([open, close]) => open !== close && open !== '<')
  .map(([open, close]) => open + close).join('');

function nextChar(state: EditorState, pos: number): string {
  return [...state.sliceDoc(pos, Math.min(pos + 2, state.doc.length))][0] ?? '';
}

function prevChar(state: EditorState, pos: number): string {
  return [...state.sliceDoc(Math.max(0, pos - 2), pos)].pop() ?? '';
}

function isWordChar(state: EditorState, pos: number, char: string): boolean {
  return char !== '' && state.charCategorizer(pos)(char) === CharCategory.Word;
}

function isAsciiWordChar(char: string): boolean {
  return /[0-9A-Za-z_]/.test(char);
}

function pairableAfter(after: string): boolean {
  return after === '' || /\s/.test(after) || PAIRABLE_BEFORE.has(after);
}

function startsNewQuote(state: EditorState, from: number, open: string, close: string): boolean {
  let depth = 0;
  for (const char of state.sliceDoc(state.doc.lineAt(from).from, from)) {
    if (char === open) depth += 1;
    else if (char === close) depth -= 1;
  }
  return depth <= 0;
}

function quoteOpening(state: EditorState, from: number, text: string): string | undefined {
  const open = QUOTE_CLOSINGS.get(text);
  if (open === undefined || !startsNewQuote(state, from, open, text)) return undefined;
  if (text === '’' && isAsciiWordChar(prevChar(state, from))) return undefined;
  return open;
}

function movePast(view: EditorView, from: number, text: string, userEvent?: string): void {
  view.dispatch({ changes: { from, to: from + text.length, insert: text }, selection: { anchor: from + text.length }, scrollIntoView: true, userEvent });
}

/**
 * 补齐之后需要守住的光标位置。
 * 说明：闭符号是编辑器补的，输入法并不知情；它之后把插入点重新同步到新文本末尾时可能只改选区而没有输入事件，
 *   这种同步会把刚补齐的光标推到闭符号之后，只能在事务层面移回去，后续输入才会落在两个符号之间。
 */
interface CaretTarget {
  tail: number;
  caret: number;
  expiresAt: number;
  /** 剩余纠正次数，防止与输入法的回发互相覆盖。 */
  attempts: number;
}

/** 保位窗口（毫秒）：覆盖一次输入法回发的延迟，又不至于干扰用户随后的光标操作。 */
const CARET_GUARD_WINDOW = 300;

/** 保位窗口内最多纠正的次数：输入法不回发时不会触发，反复回发时也不会形成死循环。 */
const CARET_GUARD_ATTEMPTS = 2;

const caretTargets = new WeakMap<EditorView, CaretTarget>();

/**
 * 最近一次补齐留下的回发预期。
 * 说明：编辑器把输入法没有提交的闭符号写回 EditContext 之后，Android 会把这笔写入当成新的输入再回发一次 textupdate；
 *   它的形态与用户真的输入同一个闭符号完全一致（位置在闭符号处，内容就是该闭符号），只能靠它紧跟在补齐之后来区分。
 */
interface EchoExpectation {
  from: number;
  text: string;
  expiresAt: number;
}

const ECHO_WINDOW = 50;

const echoExpectations = new WeakMap<EditorView, EchoExpectation>();

function consumeEcho(view: EditorView, from: number, text: string, userEvent?: string): boolean {
  const expectation = echoExpectations.get(view);
  if (!expectation) return false;
  if (performance.now() > expectation.expiresAt) {
    echoExpectations.delete(view);
    return false;
  }
  if (from !== expectation.from || text !== expectation.text) return false;
  echoExpectations.delete(view);
  view.dispatch({ changes: { from, to: from + text.length, insert: text }, selection: { anchor: from }, scrollIntoView: true, userEvent });
  keepCaret(view, from, from + text.length);
  return true;
}

function keepCaret(view: EditorView, caret: number, tail: number): void {
  caretTargets.set(view, { caret, tail, expiresAt: performance.now() + CARET_GUARD_WINDOW, attempts: CARET_GUARD_ATTEMPTS });
}

export const pairingCaret = EditorView.updateListener.of(update => {
  const target = caretTargets.get(update.view);
  if (!target) return;
  if (update.docChanged || performance.now() > target.expiresAt || target.attempts <= 0) {
    caretTargets.delete(update.view);
    return;
  }
  if (!update.selectionSet || !update.transactions.some(transaction => transaction.isUserEvent('select'))) return;
  const { main } = update.state.selection;
  if (!main.empty || main.head !== target.tail) return;
  if (update.transactions.some(transaction => transaction.isUserEvent('select.pointer'))) {
    caretTargets.delete(update.view);
    return;
  }
  target.attempts -= 1;
  requestAnimationFrame(() => {
    const { main: current } = update.view.state.selection;
    if (!current.empty || current.head !== target.tail) return;
    update.view.dispatch({ selection: { anchor: target.caret }, scrollIntoView: true });
  });
});

export const pairedSymbols = EditorView.inputHandler.of((view, from, to, text, insert) => {
  if (view.state.readOnly || view.state.selection.ranges.length !== 1) return false;
  const opening = PAIRS.get(text);
  if (opening === undefined) return false;
  const inserted = insert();
  const { main } = inserted.state.selection;
  if (!main.empty || main.head !== from + text.length) {
    view.dispatch(inserted);
    return true;
  }
  view.dispatch(inserted.startState.update({
    changes: inserted.changes,
    selection: { anchor: from + opening.length },
    scrollIntoView: true,
    userEvent: inserted.annotation(Transaction.userEvent),
  }));
  keepCaret(view, from + opening.length, from + text.length);
  return true;
});

export const quoteDirection = Prec.high(EditorView.inputHandler.of((view, from, to, text) => {
  const state = view.state;
  const { main } = state.selection;
  if (state.readOnly || view.compositionStarted || text.length !== 1 || from !== to || !main.empty || main.from !== from) return false;
  const opening = quoteOpening(state, from, text);
  if (opening === undefined) return false;
  const pair = insertBracket(state, opening);
  if (pair) view.dispatch(pair);
  else view.dispatch({ changes: { from, insert: opening }, selection: { anchor: from + opening.length }, scrollIntoView: true, userEvent: 'input.type' });
  return true;
}));

export const singleSymbolPairs = EditorView.inputHandler.of((view, from, to, text, insert) => {
  if (view.state.readOnly || from !== to || text.length !== 1 || view.state.selection.ranges.length !== 1) return false;
  const userEvent = insert().annotation(Transaction.userEvent);
  if (consumeEcho(view, from, text, userEvent)) return true;
  const close = OPENINGS.get(text);
  if (close === undefined && !CLOSINGS.has(text)) return false;
  const state = view.state;
  const after = nextChar(state, from);
  // 方向性闭引号落在没有未闭合的开引号的位置时，输入法只是把上一次补齐后没有按下的闭引号带到了新位置：
  // 按行内配对深度改写成开引号，右侧仍可插入时再补一枚闭引号，与补齐普通开符号的结局一致。
  const quote = close === undefined ? quoteOpening(state, from, text) : undefined;
  if (quote !== undefined) {
    const pair = pairableAfter(after);
    view.dispatch({ changes: { from, insert: quote + (pair ? text : '') }, selection: { anchor: from + quote.length }, scrollIntoView: true, userEvent });
    if (pair) {
      keepCaret(view, from + quote.length, from + quote.length + text.length);
      echoExpectations.set(view, { from: from + quote.length, text, expiresAt: performance.now() + ECHO_WINDOW });
    }
    return true;
  }
  if (close === undefined) {
    if (after !== text) return false;
    movePast(view, from, text, userEvent);
    return true;
  }
  if (close === text && after === text) {
    movePast(view, from, text, userEvent);
    return true;
  }
  if (close === text) {
    if (isAsciiWordChar(prevChar(state, from)) || isWordChar(state, from, after)) return false;
  } else if (!pairableAfter(after)) return false;
  view.dispatch({ changes: { from, insert: text + close }, selection: { anchor: from + text.length }, scrollIntoView: true, userEvent });
  keepCaret(view, from + text.length, from + text.length + close.length);
  echoExpectations.set(view, { from: from + text.length, text: close, expiresAt: performance.now() + ECHO_WINDOW });
  return true;
});
