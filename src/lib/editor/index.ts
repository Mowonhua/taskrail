import { translate, locale } from '../i18n';
import { Compartment, EditorSelection, EditorState, Transaction, type Extension } from '@codemirror/state';
import { EditorView, drawSelection, dropCursor, keymap, placeholder } from '@codemirror/view';
import { defaultKeymap, history, historyKeymap, redo, undo, isolateHistory, indentMore, indentLess } from '@codemirror/commands';
import { bracketMatching, HighlightStyle, indentOnInput, syntaxHighlighting } from '@codemirror/language';
import { closeBrackets, closeBracketsKeymap } from '@codemirror/autocomplete';
import { tags } from '@lezer/highlight';
import { markdown, markdownKeymap } from '@codemirror/lang-markdown';
import { archiveSections, completedChildGroups, foldKey, getHiddenRanges, markdownExtensions, moveItemChanges, moveItemPosition, taskIsArchived, taskIsComplete, taskToggleChanges, type DocumentModel } from '../markdown';
import { actionsFacet, documentField, expandedCompletedGroupsField, foldHistory, foldsField, headingAddFacet, modeFacet, resourcesFacet, revalidateSoftBreaks, setExpandedCompletedGroups, setFolds, sourceViewFacet, softBreaksField, softBreakHistory } from './state';
import { previewField, previewComposition, headingAddHover } from './preview';
import { archiveLayoutSpec } from './archive-layout';
import { refreshSourceScope, sourceScopeExtension, sourceScopeField } from './source-scope';
import { isSyncStreamUpdate, SyncStream, syncArrivalExtension } from './sync-stream';
import { captureSourcePosition, restoreSourcePosition, setSourceReturn, sourcePositionHistory, sourceReturnField } from './source-position';
import { markerGestures } from './gestures';
import { draftFencedBlocksField, draftFencedBlockHistory } from './fenced-block-state';
import { taskKeymap, indentTask } from './commands';
import { paragraphAt, paragraphLayout } from './paragraphs';
import { contentVisibility } from './visibility';
import { foldMotion } from './fold-motion';
import { codeSelection } from './selection';
import { bracketCompletion, compositionBracketCompletion, matchingBrackets, pairedSymbols, pairingCaret, quoteDirection, singleSymbolPairs } from './paired-symbols';
import { clipboard } from '../clipboard';
import { EditorContextMenu } from './context-menu';
import { taskDelegationKeymap } from './task-menu';
import { previewWindowField, previewWindowPlugin, setPreviewWindow } from './viewport';
import { revealViewport } from './reveal';
import { CanvasEditor, canvasEditing, moveCanvasBlock } from './canvas';
import { getTaskAnchors, mapTaskAnchors, mapTaskMarker, setTaskAnchors, taskAnchorsExtension, type TaskAnchor } from './task-anchors';
import type { DragKind, EditorOptions, ProjectView, ViewMode } from './types';
import { changesLockedTasks, interceptTaskToggle, openCommentsField, setTaskComments, setTaskRows, taskMoveHistory, taskRowsField, type TaskRowOptions } from './task-rows';
export type { TaskDelegation, TaskRowAgent, TaskRowMeta, TaskRowOptions } from './task-rows';
import 'katex/dist/katex.min.css';
import './editor.css';
export type { EditorOptions } from './types';
export { createTaskAnchors, getTaskAnchors, type TaskAnchor } from './task-anchors';

const themeHighlightStyle = HighlightStyle.define([
  { tag: [tags.meta, tags.comment], color: 'var(--muted)' },
  { tag: tags.link, color: 'var(--accent)', textDecoration: 'underline' },
  { tag: tags.heading, color: 'var(--ink)', fontWeight: 'bold' },
  { tag: tags.emphasis, fontStyle: 'italic' },
  { tag: tags.strong, fontWeight: 'bold' },
  { tag: tags.strikethrough, textDecoration: 'line-through' },
  { tag: [tags.keyword, tags.atom, tags.bool, tags.url, tags.contentSeparator, tags.labelName, tags.literal, tags.inserted, tags.regexp, tags.escape, tags.typeName, tags.namespace, tags.className, tags.macroName], color: 'var(--accent)' },
  { tag: [tags.variableName, tags.propertyName], color: 'var(--ink)' },
  { tag: [tags.deleted, tags.invalid], color: 'var(--danger)' },
]);

export function getDocumentModel(state: EditorState): DocumentModel { return state.field(documentField); }

export class EditorController {
  readonly view: EditorView;
  private readonly mode = new Compartment();
  private readonly language = new Compartment();
  private readonly headingAdd = new Compartment();
  private headingAddEnabled = false;
  private readonly unsubscribeLocale: () => void;
  private readonly options: EditorOptions;
  private groupPrompt: HTMLElement | null = null;
  private positionGeneration = 0;
  private pendingSettle?: () => void;
  private streamInstance?: SyncStream;
  private readonly contextMenu?: EditorContextMenu;
  private readonly canvasEditor: CanvasEditor;

  constructor(parent: HTMLElement, options: EditorOptions) {
    this.options = options;
    this.headingAddEnabled = options.headingAddEnabled ?? false;
    this.view = new EditorView({
      parent, state: this.createState(options.text, options.mode, options.taskAnchors),
      dispatchTransactions(transactions, view) {
        if (transactions.some(changesLockedTasks)) {
          view.update([]);
          options.onStatus?.(translate('受托任务已锁定'));
          return;
        }
        view.update(transactions);
      },
    });
    this.canvasEditor = new CanvasEditor(this.view, options.openCanvas);
    this.contextMenu = new EditorContextMenu(this.view, { nativeSelection: options.nativeSelection, clipboard: options.clipboard ?? clipboard,
      undo: () => this.undo(), redo: () => this.redo(), onStatus: options.onStatus,
      canvas: options.openCanvas ? { canInsert: () => this.canvasEditor.canInsert(), insert: () => this.insertCanvas(), remove: from => this.canvasEditor.remove(from) } : undefined });
    this.unsubscribeLocale = locale.subscribe(() => this.refreshLanguage());
    this.view.dom.addEventListener('keydown', this.historyKey, true);
    this.view.scrollDOM.addEventListener('wheel', this.cancelPositionRestore, { passive: true });
    this.view.scrollDOM.addEventListener('pointerdown', this.cancelPositionRestore);
    this.view.dom.addEventListener('keydown', this.cancelPositionRestore, true);
  }
  get state(): EditorState { return this.view.state; }
  get text(): string { return this.state.doc.toString(); }
  get model(): DocumentModel { return getDocumentModel(this.state); }
  get taskAnchors(): readonly TaskAnchor[] { return getTaskAnchors(this.state); }

  setTaskRows(options: TaskRowOptions | null): void {
    this.contextMenu?.invalidate();
    this.closeGroupPrompt();
    this.view.dispatch({ effects: setTaskRows.of(options), annotations: Transaction.addToHistory.of(false) });
  }

  setTaskComments(taskId: string, open: boolean): void {
    setTaskComments(this.view, taskId, open);
  }

  openDelegation(task: TaskAnchor): void {
    this.contextMenu?.openDelegation(task);
  }

  private get stream(): SyncStream {
    this.streamInstance ??= new SyncStream(this.view, { settled: () => this.settleSynchronizedText() });
    return this.streamInstance;
  }

  mobileCommand(command: 'task' | 'indent' | 'outdent' | 'up' | 'down' | 'undo' | 'redo'): void {
    if (this.view.composing) return;
    if (command === 'task') this.insertTask();
    else if (command === 'indent' || command === 'outdent') {
      if (!indentTask(this.view, command === 'indent' ? 1 : -1)) (command === 'indent' ? indentMore : indentLess)(this.view);
    }
    else if (command === 'undo') this.undo();
    else if (command === 'redo') this.redo();
    else {
      const position = this.state.selection.main.head;
      const item = this.model.items.filter(item => position >= item.from && position <= item.to).at(-1);
      if (item) this.moveItem(item.from, command);
    }
    this.view.focus();
  }

  createState(text: string, mode: ViewMode, taskAnchors?: readonly TaskAnchor[]): EditorState {
    return EditorState.create({ doc: text, extensions: [
      markdown({ extensions: markdownExtensions, addKeymap: false }),
      EditorState.transactionFilter.of(transaction => {
        if (!transaction.docChanged || transaction.annotation(Transaction.remote) || transaction.isUserEvent('undo')
          || transaction.isUserEvent('redo') || transaction.state.facet(modeFacet) === 'source') return transaction;
        const before = transaction.startState.field(documentField);
        const after = transaction.state.field(documentField);
        const checked = new Set(after.tasks.filter(item => taskIsComplete(after, item)).map(item => item.from));
        const completedFrom = before.tasks.filter(item => !taskIsComplete(before, item))
          .map(item => transaction.changes.mapPos(item.from, 1)).filter(from => checked.has(from));
        const layout = archiveLayoutSpec(transaction.state, completedFrom);
        return layout ? [transaction, layout] : transaction;
      }),
      // Android 由系统维护选字手柄与操作菜单；桌面选区绘制会隐藏原生选区，导致长按菜单消失。
      history(), this.options.nativeSelection ? [] : [drawSelection(), codeSelection], bracketMatching({ brackets: matchingBrackets }), indentOnInput(), syntaxHighlighting(themeHighlightStyle), pairedSymbols, pairingCaret,
      // 桌面键盘用 closeBrackets 补齐成对符号；手机输入法不在编辑器内配对，改由 singleSymbolPairs 补齐。
      // closeBrackets 在桌面组合输入期间跳过，compositionBracketCompletion 只登记中文输入法提交的全角符号，
      // 等组合结束后再补：组合期间改写正文会与输入法写回的文本竞争，编辑器收不到组合结束就会停在组合态并吞掉按键。
      // quoteDirection 在 closeBrackets 之前接管方向性闭引号：输入法只维护自己的左右翻转状态，
      // 编辑器补出的闭引号不在其中，同一个符号在新位置仍会带出闭引号，这里按行内配对深度改回开引号。
      // bracketCompletion 为三者提供含全角符号的配对表，并让 Backspace 一次删除整对；
      // pairingCaret 抵消输入法回发把刚补齐的光标推到闭符号之后的行为。
      this.options.nativeSelection ? singleSymbolPairs : [quoteDirection, compositionBracketCompletion, closeBrackets()], bracketCompletion,
      this.mode.of(this.modeExtensions(mode)),
      this.headingAdd.of(headingAddFacet.of(this.headingAddEnabled)),
      resourcesFacet.of(this.options),
      actionsFacet.of({ toggleTask: (from, group) => this.toggleTask(from, group), toggleFold: from => this.toggleFold(from), toggleCompletedGroup: from => this.toggleCompletedGroup(from), moveItem: (from, direction) => this.moveItem(from, direction), moveTo: (from, boundary) => this.moveTo(from, boundary), moveDrag: (kind, from, boundary) => this.moveDrag(kind, from, boundary), placeCaret: (from, scroll) => this.placeCaret(from, scroll), insertTaskAt: position => this.insertTaskAt(position), openCanvas: from => { this.canvasEditor.open(from); } }),
      documentField, taskAnchorsExtension(taskAnchors), canvasEditing, foldsField, expandedCompletedGroupsField, foldHistory, softBreaksField, softBreakHistory, draftFencedBlocksField, draftFencedBlockHistory, sourceScopeExtension, sourceReturnField, sourcePositionHistory, previewWindowField, revealViewport, contentVisibility, previewField, previewComposition, previewWindowPlugin, headingAddHover, markerGestures, foldMotion, syncArrivalExtension,
      taskRowsField, openCommentsField, taskMoveHistory, taskDelegationKeymap,
      keymap.of([...taskKeymap, ...closeBracketsKeymap, ...markdownKeymap, ...historyKeymap, ...defaultKeymap]),
      EditorView.lineWrapping,
      this.language.of(this.languageExtensions()),
      EditorView.updateListener.of(update => {
        this.canvasEditor?.update(update);
        if (update.docChanged || getTaskAnchors(update.state) !== getTaskAnchors(update.startState) || !update.state.selection.eq(update.startState.selection)
          || update.transactions.some(transaction => transaction.reconfigured)) this.contextMenu?.invalidate();
        if (update.docChanged && isSyncStreamUpdate(update)) return;
        if (update.docChanged) {
          this.stream.interrupt();
          this.options.onChange(update.state.doc.toString());
        }
        else if (update.state.field(expandedCompletedGroupsField) !== update.startState.field(expandedCompletedGroupsField)
          || update.state.field(foldsField) !== update.startState.field(foldsField)) this.options.onUIChange?.();
      }),
    ] });
  }

  private languageExtensions(): Extension[] {
    return [placeholder(translate('写下第一件事，或输入 - [ ] 创建任务…')), EditorView.contentAttributes.of({ 'aria-label': translate('Markdown 任务文档'), spellcheck: 'false' })];
  }
  private refreshLanguage(): void {
    if (this.groupPrompt) {
      this.groupPrompt.children[0].textContent = translate('还有未完成子任务');
      this.groupPrompt.children[1].textContent = translate('完成整组');
      this.groupPrompt.children[2].textContent = translate('取消');
    }
    this.view.dispatch({ effects: this.language.reconfigure(this.languageExtensions()), annotations: Transaction.addToHistory.of(false) });
  }

  private modeExtensions(mode: ViewMode, sourceView: 'todo' | 'archive' = mode === 'archive' ? 'archive' : 'todo'): Extension[] {
    const editable = mode !== 'archive';
    return [
      modeFacet.of(mode), sourceViewFacet.of(sourceView),
      EditorState.readOnly.of(!editable), EditorView.editable.of(editable),
      editable && !this.options.nativeSelection ? dropCursor() : [],
    ];
  }
  toggleSource(organize = true): void {
    this.setMode(this.state.facet(modeFacet) === 'source' ? this.state.facet(sourceViewFacet) : 'source', organize);
  }
  setMode(mode: ViewMode, organize = true): void {
    this.contextMenu?.invalidate();
    const previous = this.state.facet(modeFacet);
    if (previous === mode) return;
    const enteringSource = mode === 'source';
    const leavingSource = previous === 'source';
    const origin = enteringSource ? previous as 'todo' | 'archive' : this.state.facet(sourceViewFacet);
    const current = captureSourcePosition(this.view);
    const returning = leavingSource && mode === origin;
    const target = returning ? this.state.field(sourceReturnField) ?? current : current;
    const generation = ++this.positionGeneration;
    this.view.dispatch({
      effects: [
        this.mode.reconfigure(this.modeExtensions(mode, enteringSource ? origin : mode as 'todo' | 'archive')),
        setSourceReturn.of(enteringSource ? current : returning ? target : null),
        setPreviewWindow.of({ from: Math.max(0, target.anchor - 3000), to: Math.min(this.state.doc.length, target.anchor + 3000) }),
      ],
      selection: returning ? { anchor: Math.min(target.cursor, this.state.doc.length) } : undefined,
      annotations: Transaction.addToHistory.of(false),
    });
    if (leavingSource && organize) this.normalizeArchive();
    const mappedTarget = returning ? this.state.field(sourceReturnField) ?? target : target;
    if (leavingSource) this.view.dispatch({ effects: setSourceReturn.of(null), annotations: Transaction.addToHistory.of(false) });
    if (enteringSource || returning) restoreSourcePosition(this.view, mappedTarget, () => generation === this.positionGeneration);
  }

  setHeadingAddEnabled(enabled: boolean): void {
    if (this.headingAddEnabled === enabled) return;
    this.headingAddEnabled = enabled;
    this.view.dispatch({ effects: this.headingAdd.reconfigure(headingAddFacet.of(enabled)), annotations: Transaction.addToHistory.of(false) });
  }

  normalizeArchive(): void {
    if (this.state.facet(modeFacet) === 'source') return;
    const spec = archiveLayoutSpec(this.state);
    if (spec) this.view.dispatch({ ...spec, annotations: isolateHistory.of('full'), filter: false });
    const warning = this.archiveLayoutWarning();
    if (warning) this.options.onStatus?.(warning);
  }

  /** 未闭合语法可能吞掉追加标题；共享内核拒绝移动时必须让用户知道尚未完成布局整理。 */
  private archiveLayoutWarning(): string | null {
    if (this.state.facet(modeFacet) === 'source') return null;
    const model = this.model;
    const sections = archiveSections(model);
    return model.tasks.some(item => taskIsArchived(model, item) && !sections.some(section => item.from >= section.headingTo && item.to <= section.to))
      ? translate('暂缓整理归档：请检查源码中的代码围栏或 HTML 是否完整。') : null;
  }

  setSynchronizedText(text: string, settled?: () => void): void {
    if (this.view.composing) throw new Error('SYNC_BUSY: 正在组合输入');
    this.contextMenu?.invalidate();
    this.pendingSettle = settled;
    this.stream.run(text);
  }

  private settleSynchronizedText(): void {
    if (this.state.facet(modeFacet) !== 'source') {
      const layout = archiveLayoutSpec(this.state);
      if (layout) this.view.dispatch({ ...layout, annotations: Transaction.addToHistory.of(false), filter: false });
    }
    this.applyUIState(this.getUIState(), false);
    const settled = this.pendingSettle;
    this.pendingSettle = undefined;
    settled?.();
  }

  setText(text: string, resetHistory = false, taskAnchors?: readonly TaskAnchor[]): void {
    this.canvasEditor.invalidate();
    this.stream.abandon();
    this.pendingSettle = undefined;
    this.contextMenu?.invalidate();
    this.positionGeneration++;
    const ui = this.getUIState();
    if (resetHistory) { this.view.setState(this.createState(text, ui.mode, taskAnchors)); this.setUIState(ui); return; }
    const effects = taskAnchors ? [refreshSourceScope.of(null), setTaskAnchors.of(taskAnchors)] : refreshSourceScope.of(null);
    this.view.dispatch({ changes: { from: 0, to: this.state.doc.length, insert: text }, effects, annotations: isolateHistory.of('full') });
    this.setUIState(ui);
  }
  restoreState(state: EditorState, ui?: ProjectView): void {
    this.canvasEditor.invalidate();
    this.stream.abandon();
    this.pendingSettle = undefined;
    this.contextMenu?.invalidate();
    this.positionGeneration++;
    this.closeGroupPrompt();
    if (state.field(taskRowsField)) state = state.update({ effects: setTaskRows.of(null), annotations: Transaction.addToHistory.of(false) }).state;
    this.view.setState(state);
    this.refreshLanguage();
    if (ui) this.setUIState(ui);
    if (this.view.state.facet(headingAddFacet) !== this.headingAddEnabled)
      this.view.dispatch({ effects: this.headingAdd.reconfigure(headingAddFacet.of(this.headingAddEnabled)), annotations: Transaction.addToHistory.of(false) });
  }
  getUIState(): ProjectView {
    const model = this.state.field(documentField);
    const folded = [...this.state.field(foldsField)].flatMap(from => { const item = model.items.find(item => item.from === from); const key = item ? foldKey(model, item) : ''; return key ? [key] : []; });
    const mode = this.state.facet(modeFacet);
    const sourceReturn = this.state.field(sourceReturnField);
    const expandedCompletedGroups = [...this.state.field(expandedCompletedGroupsField)].flatMap(from => {
      const item = model.items.find(item => item.from === from); const key = item ? foldKey(model, item) : ''; return key ? [key] : [];
    });
    return { mode, cursor: this.state.selection.main.head, scrollTop: this.view.scrollDOM.scrollTop, folded,
      ...(expandedCompletedGroups.length ? { expandedCompletedGroups } : {}),
      ...(mode === 'source' ? { sourceView: this.state.facet(sourceViewFacet), ...(sourceReturn ? { sourceReturn } : {}) } : {}),
    };
  }
  setUIState(ui: ProjectView): void { this.applyUIState(ui, true); }

  private applyUIState(ui: ProjectView, restoreScroll: boolean): void {
    this.contextMenu?.invalidate();
    this.positionGeneration++;
    const model = this.state.field(documentField);
    const keys = new Set(ui.folded.filter(Boolean));
    const folded = keys.size ? model.items.filter(item => keys.has(foldKey(model, item))).map(item => item.from) : [];
    const groupKeys = new Set(ui.expandedCompletedGroups ?? []);
    const expandedGroups = model.items.filter(item => groupKeys.has(foldKey(model, item))).map(item => item.from);
    const sourceReturn = ui.sourceReturn ? { ...ui.sourceReturn, cursor: Math.min(ui.sourceReturn.cursor, this.state.doc.length), anchor: Math.min(ui.sourceReturn.anchor, this.state.doc.length) } : null;
    this.view.dispatch({ selection: { anchor: Math.max(0, Math.min(ui.cursor, this.state.doc.length)) }, effects: [this.mode.reconfigure(this.modeExtensions(ui.mode, ui.sourceView ?? (ui.mode === 'archive' ? 'archive' : 'todo'))), setFolds.of(folded), setExpandedCompletedGroups.of(expandedGroups), setSourceReturn.of(ui.mode === 'source' ? sourceReturn : null)], annotations: Transaction.addToHistory.of(false) });
    if (restoreScroll) this.restoreScrollTop(ui.scrollTop);
  }

  /**
   * 项目状态重建后，CodeMirror 会重新估算行高并补偿滚动。立即写入只供同步读取使用，
   * 最终位置须在测量和补偿之后恢复，否则每次切回都会叠加高度差。
   * 连续两帧无需校正才停止；用户操作、切换项目或显式定位通过代次取消旧恢复。
   */
  private restoreScrollTop(scrollTop: number): void {
    const generation = this.positionGeneration;
    const current = () => generation === this.positionGeneration;
    const scroll = this.view.scrollDOM;
    scroll.scrollTop = scrollTop;
    let attempts = 0;
    let stable = 0;
    const measure = (): void => this.view.requestMeasure({
      key: this,
      read: () => current() ? Math.max(0, Math.min(scrollTop, scroll.scrollHeight - scroll.clientHeight)) : null,
      write: target => {
        if (target === null || !current()) return;
        this.view.dom.ownerDocument.defaultView!.requestAnimationFrame(() => {
          if (!current()) return;
          stable = Math.abs(scroll.scrollTop - target) <= 0.5 ? stable + 1 : 0;
          scroll.scrollTop = target;
          if (stable < 2 && ++attempts < 30) measure();
        });
      },
    });
    measure();
  }
  focusAt(pos: number): void {
    this.positionGeneration++;
    const anchor = Math.max(0, Math.min(pos, this.state.doc.length));
    const model = this.state.field(documentField);
    const folds = [...this.state.field(foldsField)].filter(from => { const item = model.items.find(item => item.from === from); return !item || anchor <= item.firstLineTo || anchor > item.to; });
    const expandedGroups = new Set(this.state.field(expandedCompletedGroupsField));
    for (const group of completedChildGroups(model)) if (anchor >= group.from && anchor < group.to) expandedGroups.add(group.parentFrom!);
    const window = this.state.field(previewWindowField);
    const viewportEffect = anchor < window.from || anchor > window.to ? [setPreviewWindow.of({ from: Math.max(0, anchor - 3000), to: Math.min(this.state.doc.length, anchor + 3000) })] : [];
    this.view.dispatch({ selection: { anchor }, effects: [setFolds.of(folds), setExpandedCompletedGroups.of([...expandedGroups]), ...viewportEffect, EditorView.scrollIntoView(anchor, { y: 'center' })], annotations: Transaction.addToHistory.of(false) });
    this.view.focus();
  }
  placeCaret(pos: number, scroll?: 'nearest'): void {
    const anchor = Math.max(0, Math.min(pos, this.state.doc.length));
    const effects = scroll ? EditorView.scrollIntoView(anchor, { y: scroll, yMargin: 0, xMargin: 0 }) : undefined;
    this.view.dispatch({ selection: { anchor }, effects, annotations: Transaction.addToHistory.of(false) });
    this.view.focus();
  }
  insertTask(): void {
    if (this.state.facet(modeFacet) === 'archive' || this.state.facet(sourceViewFacet) === 'archive') this.setMode('todo');
    const { state, model } = this;
    const cursor = state.selection.main.head;
    const line = state.doc.lineAt(cursor);
    const layout = paragraphLayout(state);
    const paragraph = layout.paragraphs[paragraphAt(layout, cursor)];
    let position = line.to;
    let indent = '';
    const emptyLine = !line.text.trim() && paragraph?.kind !== 'literal';
    if (!emptyLine) {
      const item = model.items.filter(item => cursor >= item.from && cursor <= item.to).at(-1);
      if (item) {
        position = item.moveTo;
        indent = state.doc.sliceString(state.doc.lineAt(item.from).from, item.markerFrom);
      } else {
        position = Math.min(state.doc.length, state.doc.lineAt(paragraph?.to ?? cursor).to + 1);
      }
    }
    this.writeTaskInsert(position, indent, emptyLine);
  }
  insertCanvas(): boolean { return this.canvasEditor.insert(); }
  insertTaskAt(position: number): void {
    if (this.state.facet(modeFacet) === 'archive' || this.state.facet(sourceViewFacet) === 'archive') this.setMode('todo');
    this.writeTaskInsert(Math.min(position, this.state.doc.length), '');
  }
  private writeTaskInsert(position: number, indent: string, reuseLine = false): void {
    const { state } = this;
    const hiddenRanges = state.facet(modeFacet) === 'source' ? state.field(sourceScopeField) : getHiddenRanges(this.model, 'todo');
    const hidden = hiddenRanges.find(range => position > range.from && position <= range.to);
    if (hidden) { position = hidden.from; indent = ''; }
    const prefix = !reuseLine && position && state.doc.sliceString(position - 1, position) !== '\n' ? '\n' : '';
    const taskLineFrom = reuseLine ? state.doc.lineAt(position).from : position + prefix.length;
    const insert = `${prefix}${indent}- [ ] `;
    const followingBreaks = /^\n*/.exec(state.doc.sliceString(position, position + 2))![0].length;
    const suffix = position < state.doc.length ? '\n'.repeat(Math.max(0, 2 - followingBreaks)) : '';
    const glued = taskLineFrom > 0 && !!state.field(softBreaksField, false)?.includes(taskLineFrom - 1);
    const changes = glued && taskLineFrom !== position
      ? [{ from: taskLineFrom, insert: '\n' }, { from: position, insert: insert + suffix }]
      : { from: position, insert: `${glued ? '\n' : ''}${insert}${suffix}` };
    const breaks = taskLineFrom > 0 ? revalidateSoftBreaks(state, changes, pos => pos === taskLineFrom - 1) : null;
    this.view.dispatch({ changes, selection: { anchor: position + insert.length + (glued ? 1 : 0) }, annotations: isolateHistory.of('full'), effects: breaks ? [breaks] : undefined, scrollIntoView: true });
    this.view.focus();
  }
  undo(): boolean { return this.runHistory(undo); }
  redo(): boolean { return this.runHistory(redo); }

  private runHistory(command: (view: EditorView) => boolean): boolean {
    const mode = this.state.facet(modeFacet);
    if (mode !== 'archive') return command(this.view);
    this.view.dispatch({ effects: this.mode.reconfigure([modeFacet.of(mode), sourceViewFacet.of('archive'), EditorState.readOnly.of(false), EditorView.editable.of(false)]), annotations: Transaction.addToHistory.of(false) });
    try { return command(this.view); }
    finally { this.view.dispatch({ effects: this.mode.reconfigure(this.modeExtensions(mode)), annotations: Transaction.addToHistory.of(false) }); }
  }
  private historyKey = (event: KeyboardEvent): void => {
    if (event.target instanceof Element && event.target.closest('.fm-code-language, .fm-task-comments')) return;
    if (!(event.ctrlKey || event.metaKey) || event.altKey || event.isComposing || this.view.composing) return;
    const key = event.key.toLowerCase();
    if (key !== 'z' && key !== 'y') return;
    event.preventDefault(); event.stopPropagation();
    if (key === 'y' || event.shiftKey) this.redo(); else this.undo();
  };

  toggleTask(itemFrom: number, group = false): void {
    const model = this.state.field(documentField);
    const item = model.items.find(item => item.from === itemFrom);
    if (!item?.task || interceptTaskToggle(this.state, itemFrom)) return;
    try {
      const changes = taskToggleChanges(model, itemFrom, group);
      const current = this.state.selection.main;
      const anchorInside = current.from >= item.from && current.to <= item.to;
      const next = model.tasks.find(candidate => candidate.from > item.to && !candidate.task?.checked);
      const mapping = this.state.changes(changes);
      const selection = { anchor: mapping.mapPos(!item.task.checked && anchorInside ? next?.contentFrom ?? model.text.length : current.head) };
      const completing = group || !item.task.checked;
      const expanded = new Set<number>();
      if (!completing) {
        const byFrom = new Map(model.items.map(entry => [entry.from, entry]));
        for (let ancestor: number | null = item.from; ancestor !== null; ancestor = byFrom.get(ancestor)!.parentFrom) expanded.add(ancestor);
      }
      const effects = expanded.size ? setFolds.of([...this.state.field(foldsField)].filter(from => !expanded.has(from)).map(from => mapping.mapPos(from, 1))) : undefined;
      this.view.dispatch({ changes, selection, effects, annotations: isolateHistory.of('full'), userEvent: 'input.complete' });
      if (this.model === model) return;
      this.closeGroupPrompt();
      this.options.onStatus?.(this.archiveLayoutWarning() ?? (completing ? group ? translate('整组已完成，可撤销') : translate('任务已完成，可撤销') : translate('任务已恢复，可撤销')));
    } catch (error) {
      if (error instanceof Error && error.message.includes('TASK_GROUP_REQUIRED')) {
        this.view.dispatch({ selection: { anchor: this.state.selection.main.head }, annotations: Transaction.addToHistory.of(false) });
        this.showGroupPrompt(itemFrom); return;
      }
      this.options.onStatus?.(error instanceof Error ? error.message : translate('任务操作失败'));
    }
  }

  private showGroupPrompt(from: number): void {
    this.closeGroupPrompt();
    const prompt = document.createElement('div'); prompt.className = 'fm-group-prompt'; prompt.setAttribute('role', 'status');
    const label = document.createElement('span'); label.textContent = translate('还有未完成子任务');
    const complete = document.createElement('button'); complete.textContent = translate('完成整组'); complete.onclick = () => this.toggleTask(from, true);
    const cancel = document.createElement('button'); cancel.textContent = translate('取消'); cancel.onclick = () => this.closeGroupPrompt();
    prompt.append(label, complete, cancel); this.view.dom.append(prompt); this.groupPrompt = prompt;
    window.addEventListener('pointerdown', this.dismissGroupPrompt, true);
  }

  private dismissGroupPrompt = (event: Event): void => {
    if (event.target instanceof Node && !this.groupPrompt?.contains(event.target)) this.closeGroupPrompt();
  };

  private closeGroupPrompt(): void {
    window.removeEventListener('pointerdown', this.dismissGroupPrompt, true);
    this.groupPrompt?.remove(); this.groupPrompt = null;
  }

  moveItem(itemFrom: number, direction: 'up' | 'down'): void {
    if (this.state.facet(modeFacet) !== 'todo') return;
    const model = this.state.field(documentField);
    const item = model.items.find(item => item.from === itemFrom);
    if (!item) return;
    const hidden = getHiddenRanges(model, 'todo');
    const siblings = model.items.filter(candidate => candidate.listFrom === item.listFrom && candidate.parentFrom === item.parentFrom);
    const visible = siblings.filter(candidate => !hidden.some(range => candidate.from >= range.from && candidate.from < range.to));
    const index = visible.indexOf(item);
    if (direction === 'up' && index > 0) this.moveTo(itemFrom, visible[index - 1].from);
    if (direction === 'down' && index >= 0 && index < visible.length - 1) {
      const next = visible[index + 1];
      this.moveTo(itemFrom, siblings[siblings.indexOf(next) + 1]?.from ?? null);
    }
  }

  private moveTo(from: number, boundary: number | null): void {
    if (this.state.facet(modeFacet) !== 'todo') return;
    const model = this.state.field(documentField);
    const item = model.items.find(item => item.from === from);
    if (!item) return;
    try {
      const changes = this.state.changes(moveItemChanges(model, from, boundary));
      if (changes.empty) return;
      const map = (position: number): number => position >= item.moveFrom && position < item.moveTo ? moveItemPosition(model, from, boundary, position) : changes.mapPos(position, 1);
      const selection = EditorSelection.create(this.state.selection.ranges.map(range => EditorSelection.range(map(range.anchor), map(range.head))), this.state.selection.mainIndex);
      const folds = [...this.state.field(foldsField)].map(map);
      const expandedGroups = [...this.state.field(expandedCompletedGroupsField)].map(map);
      const anchors = mapTaskAnchors(getTaskAnchors(this.state), marker =>
        marker >= item.moveFrom && marker < item.moveTo
          ? moveItemPosition(model, from, boundary, marker)
          : mapTaskMarker(changes, marker),
      );
      this.view.dispatch({ changes, selection, effects: [setFolds.of(folds), setExpandedCompletedGroups.of(expandedGroups), setTaskAnchors.of(anchors)], annotations: isolateHistory.of('full'), userEvent: 'move' });
    } catch (error) { this.options.onStatus?.(error instanceof Error ? error.message : translate('无法移动条目')); }
  }

  private moveDrag(kind: DragKind, from: number, boundary: number | null): void {
    if (kind === 'canvas') this.moveCanvas(from, boundary);
    else this.moveTo(from, boundary);
  }

  private moveCanvas(from: number, boundary: number | null): void {
    if (this.state.facet(modeFacet) !== 'todo') return;
    try { moveCanvasBlock(this.view, from, boundary); }
    catch (error) { this.options.onStatus?.(error instanceof Error ? error.message : translate('无法移动画布')); }
  }

  toggleFold(itemFrom: number): void {
    const item = this.state.field(documentField).items.find(item => item.from === itemFrom);
    if (!item || item.to <= item.firstLineTo) return;
    const folds = new Set(this.state.field(foldsField));
    const willFold = !folds.has(itemFrom);
    if (willFold) folds.add(itemFrom); else folds.delete(itemFrom);
    const selection = this.state.selection.main;
    const intersects = selection.to > item.firstLineTo && selection.from < item.to;
    const change = () => this.view.dispatch({ effects: setFolds.of([...folds]), selection: { anchor: willFold && intersects ? item.firstLineTo : selection.head }, annotations: Transaction.addToHistory.of(false) });
    const motion = this.view.plugin(foldMotion);
    if (motion) motion.run(change, willFold ? { from: item.firstLineTo + 1, to: item.to } : undefined); else change();
  }
  toggleCompletedGroup(parentFrom: number): void {
    if (this.state.facet(modeFacet) === 'source') return;
    const groups = completedChildGroups(this.model).filter(group => group.parentFrom === parentFrom);
    if (!groups.length) return;
    const expanded = new Set(this.state.field(expandedCompletedGroupsField));
    const collapsing = expanded.has(parentFrom);
    if (collapsing) expanded.delete(parentFrom); else expanded.add(parentFrom);
    const selected = this.state.selection.main;
    const hidden = collapsing ? groups.find(group => selected.to > group.from && selected.from < group.to) : undefined;
    const parent = this.model.items.find(item => item.from === parentFrom)!;
    this.view.dispatch({ effects: setExpandedCompletedGroups.of([...expanded]), selection: { anchor: hidden ? parent.firstLineTo : selected.head }, annotations: Transaction.addToHistory.of(false) });
  }
  private cancelPositionRestore = (): void => { this.positionGeneration++; };
  destroy(): void {
    this.canvasEditor.invalidate();
    this.streamInstance?.destroy();
    this.pendingSettle = undefined;
    this.contextMenu?.destroy();
    this.unsubscribeLocale();
    this.positionGeneration++; this.closeGroupPrompt();
    this.view.dom.removeEventListener('keydown', this.historyKey, true);
    this.view.dom.removeEventListener('keydown', this.cancelPositionRestore, true);
    this.view.scrollDOM.removeEventListener('wheel', this.cancelPositionRestore);
    this.view.scrollDOM.removeEventListener('pointerdown', this.cancelPositionRestore);
    this.view.destroy();
  }
}
