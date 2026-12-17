import { Annotation, StateEffect, StateField, Transaction, type ChangeSet, type EditorState, type Extension, type Range, type TransactionSpec } from '@codemirror/state';
import { Decoration, EditorView, type DecorationSet, type ViewUpdate } from '@codemirror/view';
import { diffChars } from 'diff';
import { refreshSourceScope } from './source-scope';

export interface SyncEdit { from: number; to: number; insert: string }

const MAX_STEPS = 8;
const REVEAL_DURATION = 160;
const MIN_STEP_INTERVAL = 12;
const REVEAL_MIN_LINES = 4;
const LINES_PER_GROUP = 3;
const MAX_LINE_GROUPS = 6;
const MAX_CHAR_GROUPS = 8;
const MIN_REVEAL_CHARS = 4;
const MAX_ARRIVAL_LINES = 60;
const ARRIVAL_STEP = 40;
const ARRIVAL_STAGGER = 6;
const ARRIVAL_LIFETIME = 720;

export const syncStreamTransaction = Annotation.define<boolean>();

export function isSyncStreamUpdate(update: ViewUpdate): boolean {
  return update.transactions.length > 0 && update.transactions.every(transaction => transaction.annotation(syncStreamTransaction) === true);
}

export function diffEdits(current: string, target: string): SyncEdit[] {
  if (current === target) return [];
  const parts = diffChars(current, target, { timeout: 100, maxEditLength: 10000 });
  if (!parts) return [{ from: 0, to: current.length, insert: target }];
  const edits: SyncEdit[] = [];
  let offset = 0;
  for (const part of parts) {
    if (part.removed) { edits.push({ from: offset, to: offset + part.value.length, insert: '' }); offset += part.value.length; }
    else if (part.added) edits.push({ from: offset, to: offset, insert: part.value });
    else offset += part.value.length;
  }
  return edits;
}

export function planSyncSteps(edits: readonly SyncEdit[], anchor: number | null = null, text = ''): SyncEdit[][] {
  const immediate = anchor === null ? [] : edits.filter(edit => edit.from <= anchor);
  const staged = edits.filter(edit => !immediate.includes(edit));
  const units: { edit: SyncEdit; split: number }[] = [];
  staged.forEach((edit, index) => {
    const pieces = revealPieces(edit, text);
    for (const piece of pieces) units.push({ edit: piece, split: pieces.length > 1 ? index : -1 });
  });
  if (!units.length && !immediate.length) return [];
  const perStep = Math.ceil(units.length / Math.max(1, MAX_STEPS - (immediate.length ? 1 : 0)));
  const steps: SyncEdit[][] = [];
  let current: SyncEdit[] = [];
  let previousSplit = -1;
  for (const unit of units) {
    if (current.length && (current.length >= perStep || unit.split >= 0 && unit.split === previousSplit)) { steps.push(current); current = []; }
    current.push(unit.edit);
    previousSplit = unit.split;
  }
  if (current.length) steps.push(current);
  if (immediate.length) steps.unshift(immediate);
  return steps;
}

function revealPieces(edit: SyncEdit, text: string): SyncEdit[] {
  if (edit.to !== edit.from || !edit.insert) return [edit];
  const lines = linePieces(edit.insert);
  if (lines.length > 1) return lines.map(insert => ({ from: edit.from, to: edit.from, insert }));
  if (edit.insert.length < MIN_REVEAL_CHARS) return [edit];
  if (edit.insert.includes('\n') || edit.from === 0 || text.charCodeAt(edit.from - 1) === 10) return [edit];
  return charPieces(edit.insert).map(insert => ({ from: edit.from, to: edit.from, insert }));
}

function linePieces(insert: string): string[] {
  const breaks: number[] = [];
  for (let index = 0; index < insert.length; index++) if (insert.charCodeAt(index) === 10) breaks.push(index + 1);
  const lines = breaks.length + (breaks[breaks.length - 1] === insert.length ? 0 : 1);
  if (lines < REVEAL_MIN_LINES) return [insert];
  const groups = Math.min(MAX_LINE_GROUPS, Math.ceil(lines / LINES_PER_GROUP));
  const perGroup = Math.ceil(breaks.length / groups);
  const endOfGroup = (group: number): number => {
    const boundary = (group + 1) * perGroup;
    return boundary >= breaks.length ? insert.length : breaks[boundary - 1];
  };
  const pieces: string[] = [];
  let start = 0;
  for (let group = 0; group < groups; group++) {
    const end = endOfGroup(group);
    if (end > start) pieces.push(insert.slice(start, end));
    start = end;
  }
  if (start < insert.length) pieces.push(insert.slice(start));
  return pieces;
}

function charPieces(insert: string): string[] {
  const groups = Math.min(MAX_CHAR_GROUPS, insert.length);
  const perGroup = Math.ceil(insert.length / groups);
  const pieces: string[] = [];
  let start = 0;
  while (start < insert.length) {
    let end = Math.min(insert.length, start + perGroup);
    const last = insert.charCodeAt(end - 1);
    if (end < insert.length && last >= 0xd800 && last <= 0xdbff) end += 1;
    pieces.push(insert.slice(start, end));
    start = end;
  }
  return pieces;
}

interface SyncArrivalRange { from: number; to: number }

const setSyncArrival = StateEffect.define<readonly SyncArrivalRange[] | null>();

const syncArrivalField = StateField.define<DecorationSet>({
  create: () => Decoration.none,
  update(value, transaction) {
    for (const effect of transaction.effects) {
      if (!effect.is(setSyncArrival)) continue;
      return effect.value?.length ? arrivalDecorations(transaction.state, effect.value) : Decoration.none;
    }
    return transaction.docChanged ? value.map(transaction.changes) : value;
  },
  provide: field => EditorView.decorations.from(field),
});

export const syncArrivalExtension: Extension = syncArrivalField;

function arrivalDecorations(state: EditorState, ranges: readonly SyncArrivalRange[]): DecorationSet {
  const decorations: Range<Decoration>[] = [];
  const seen = new Set<number>();
  for (const range of ranges) {
    const first = state.doc.lineAt(Math.min(range.from, state.doc.length));
    const last = state.doc.lineAt(Math.min(range.to, state.doc.length));
    for (let number = first.number; number <= last.number; number++) {
      if (seen.has(number) || seen.size >= MAX_ARRIVAL_LINES) continue;
      seen.add(number);
      decorations.push(Decoration.line({ class: 'fm-sync-arrival', attributes: { style: `--fm-sync-delay:${Math.min(seen.size - 1, ARRIVAL_STAGGER) * ARRIVAL_STEP}ms` } }).range(state.doc.line(number).from));
    }
  }
  return Decoration.set(decorations, true);
}

export interface SyncStreamHost { settled(): void }

function canAnimate(view: EditorView): boolean {
  const win = view.dom.ownerDocument.defaultView;
  if (!win || typeof win.requestAnimationFrame !== 'function') return false;
  return !(win.matchMedia?.('(prefers-reduced-motion: reduce)').matches ?? false);
}

function now(view: EditorView): number {
  return view.dom.ownerDocument.defaultView?.performance.now() ?? Date.now();
}

export class SyncStream {
  private steps: readonly (readonly SyncEdit[])[] = [];
  private index = 0;
  private applied: { at: number; shift: number }[] = [];
  private target = '';
  private anchor: number | null = null;
  private arrivals: SyncArrivalRange[] = [];
  private timer: ReturnType<typeof setTimeout> | undefined;
  private startedAt = 0;
  private interval = 0;
  private arrivalsTimer: ReturnType<typeof setTimeout> | undefined;
  private generation = 0;
  private deferred = false;
  private streaming = false;
  private alive = true;

  constructor(private readonly view: EditorView, private readonly host: SyncStreamHost) {}

  run(target: string): void {
    if (!this.alive) return;
    this.cancel();
    this.generation++;
    this.target = target;
    this.arrivals = [];
    this.applied = [];
    const edits = diffEdits(this.text, target);
    if (!edits.length) { this.host.settled(); return; }
    this.captureAnchor();
    if (!canAnimate(this.view)) { this.apply(this.view.state.changes(edits), []); this.host.settled(); return; }
    this.steps = planSyncSteps(edits, this.anchor, this.text);
    this.index = 0; this.streaming = true;
    this.startedAt = now(this.view);
    this.interval = Math.max(MIN_STEP_INTERVAL, REVEAL_DURATION / Math.max(1, this.steps.length));
    this.write();
  }

  interrupt(): void {
    if (!this.streaming || this.deferred) return;
    this.deferred = true;
    queueMicrotask(() => { this.deferred = false; this.finish(); });
  }

  abandon(): void {
    this.generation++;
    this.cancel();
    this.streaming = false;
    this.steps = []; this.index = 0;
    this.arrivals = [];
    this.applied = [];
    this.anchor = null;
    if (this.alive && this.view.state.field(syncArrivalField, false)?.size) this.dispatchArrival(null);
  }

  destroy(): void {
    this.alive = false;
    this.cancel();
    this.streaming = false;
    this.steps = []; this.index = 0;
    this.arrivals = [];
    this.applied = [];
    this.anchor = null;
  }

  private get text(): string { return this.view.state.doc.toString(); }

  private write(): void {
    const batch = this.steps[this.index++] ?? [];
    const edits: SyncEdit[] = [];
    const arrivals: SyncArrivalRange[] = [];
    for (const edit of batch) {
      const from = this.position(edit.from);
      edits.push({ from, to: this.position(edit.to), insert: edit.insert });
      if (edit.insert) arrivals.push({ from, to: from + edit.insert.length });
    }
    for (const edit of batch) this.applied.push({ at: edit.from, shift: edit.insert.length - (edit.to - edit.from) });
    this.apply(this.view.state.changes(edits), arrivals);
    if (this.index < this.steps.length) this.schedule();
    else this.settle();
  }

  private position(position: number): number {
    let shift = 0;
    for (const entry of this.applied) if (entry.at <= position) shift += entry.shift;
    return position + shift;
  }

  private captureAnchor(): void {
    const dom = this.view.scrollDOM;
    const snapshot = dom.scrollHeight <= dom.clientHeight ? undefined : this.view.scrollSnapshot();
    this.anchor = snapshot ? snapshot.value.range.head : null;
  }

  private apply(changes: ChangeSet, arrivals: readonly SyncArrivalRange[]): void {
    this.arrivals = this.arrivals.map(range => {
      const from = changes.mapPos(range.from, 1);
      return { from, to: Math.max(from, changes.mapPos(range.to, -1)) };
    }).concat(arrivals).slice(-MAX_ARRIVAL_LINES);
    const effects: StateEffect<unknown>[] = [refreshSourceScope.of(null)];
    const snapshot = this.view.scrollSnapshot();
    const scroll = snapshot?.map(changes);
    if (scroll) effects.push(scroll);
    effects.push(setSyncArrival.of(this.arrivals));
    const spec: TransactionSpec = {
      changes,
      effects,
      annotations: [Transaction.remote.of(true), Transaction.addToHistory.of(false), syncStreamTransaction.of(true)],
      filter: false,
    };
    this.view.dispatch(spec);
  }

  private dispatchArrival(arrivals: readonly SyncArrivalRange[] | null): void {
    if (!this.alive) return;
    this.view.dispatch({ effects: setSyncArrival.of(arrivals) });
  }

  private schedule(): void {
    const wait = Math.max(0, this.startedAt + this.index * this.interval - now(this.view));
    this.timer = setTimeout(() => { this.timer = undefined; this.write(); }, wait);
  }

  private settle(): void {
    this.streaming = false;
    this.steps = []; this.index = 0;
    this.host.settled();
    this.scheduleArrivalClear();
  }

  private finish(): void {
    if (!this.streaming) return;
    this.cancel();
    this.streaming = false;
    this.steps = []; this.index = 0;
    const remaining = diffEdits(this.text, this.target);
    this.applied = [];
    if (remaining.length) {
      this.captureAnchor();
      this.apply(this.view.state.changes(remaining), []);
    }
    this.settle();
  }

  private scheduleArrivalClear(): void {
    if (!this.arrivals.length) return;
    const generation = this.generation;
    this.arrivalsTimer = setTimeout(() => {
      this.arrivalsTimer = undefined;
      if (generation !== this.generation || !this.alive) return;
      this.arrivals = [];
      this.dispatchArrival(null);
    }, ARRIVAL_LIFETIME);
  }

  private cancel(): void {
    if (this.timer !== undefined) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.arrivalsTimer !== undefined) { clearTimeout(this.arrivalsTimer); this.arrivalsTimer = undefined; }
  }
}
