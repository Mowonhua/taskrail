import { hasVisuals, prepareVisuals } from '../assignments/visuals';
import { createDiscussion, type AssignmentSession, type Role, type RowAction } from '../assignments';
import type { EditorController, TaskDelegation, TaskRowOptions } from '../editor';
import { translate } from '../i18n';
import { taskAnchorsEqual } from './save-coordinator';
import type { TopicSession } from './types';

interface Binding {
  account: AssignmentSession;
  topic: string;
  role: Role;
  session: TopicSession;
  editor: EditorController;
  current: () => boolean;
  writable: () => boolean;
  confirmEnd: (action: () => void) => void;
  report: (error: unknown) => void;
  changed: () => void;
  onCommentPosted?: (mentionsAgent: boolean) => void;
  onDelegated?: (missing: string[]) => void;
}

export function bindDiscussion(binding: Binding) {
  const { session, editor, topic, role, account } = binding;
  let rows: TaskRowOptions | null = null;
  let disposed = false;
  let busy = false;
  const current = () => !disposed && binding.current();
  const discussion = createDiscussion({
    ...account, topic, role,
    onCommentPosted: binding.onCommentPosted,
    onCommentCount(task, commentCount) {
      if (!current() || !rows || rows.rows.get(task)?.commentCount === commentCount) return;
      const updated = new Map(rows.rows);
      updated.set(task, { ...updated.get(task), commentCount });
      rows = { ...rows, rows: updated };
      editor.setTaskRows(rows);
    },
  });

  function change(action: RowAction, task: string) {
    const assignment = discussion.activeId(task);
    if (!assignment) return;
    const submit = () => void run(task, () => discussion.change(action, task, assignment));
    if (action === 'force_end') binding.confirmEnd(submit);
    else submit();
  }

  async function run(task: string, action: (revision: number) => Promise<unknown>) {
    if (!current() || busy || !binding.writable() || editor.view.composing) return;
    const { doc, selection } = editor.state;
    const anchors = editor.taskAnchors;
    if (!anchors.some(anchor => anchor.id === task)) return;
    busy = true;
    try {
      if (session.saver.hasProtectedRecovery || !await session.saver.flush()) {
        throw new Error(translate('请先处理未保存的编辑或恢复草稿。'));
      }
      const revision = Number(session.saver.diskSnapshot.revision);
      if (!current()) return;
      if (!binding.writable() || editor.view.composing || revision <= 0 || session.saver.hasLocalChanges ||
          editor.state.doc !== doc || !selection.eq(editor.state.selection) || !taskAnchorsEqual(anchors, editor.taskAnchors)) {
        throw new Error(translate('待办或选区已变化，请重新操作。'));
      }
      await action(revision);
      if (!current()) return;
      binding.changed();
      await session.saver.checkExternal();
    } catch (error) {
      if (current()) binding.report(error);
    } finally {
      busy = false;
      if (current()) await refresh();
    }
  }

  async function refresh() {
    if (!current()) return;
    try {
      const snapshot = await discussion.refresh(editor.taskAnchors, role);
      if (!snapshot || !current()) return;
      rows = binding.writable() ? {
        ...snapshot,
        onDelegate: (request: TaskDelegation) => void run(request.taskId, async revision => {
          const doc = editor.state.doc;
          const root = editor.taskAnchors.find(item => item.id === request.taskId);
          if (!root) return;
          const withImages = [root, ...request.context].some(range => hasVisuals(doc.sliceString(range.from, range.to)));
          const prepared = withImages
            ? await prepareVisuals(account, topic, { task: request.taskId, context: request.context })
            : { visuals: [], missing: [] };
          if (!current() || !binding.writable()) return;
          if (editor.state.doc !== doc || session.saver.hasLocalChanges) {
            throw new Error(translate('待办或选区已变化，请重新操作。'));
          }
          await discussion.delegate({ ...request, visuals: prepared.visuals }, revision);
          if (current()) binding.onDelegated?.(prepared.missing);
        }),
        onAccept: task => change('accept', task),
        onCancel: task => change('cancel', task),
        onRestore: task => change('restore_todo', task),
        onForceEnd: task => change('force_end', task),
      } : { ...snapshot, agents: [] };
      editor.setTaskRows(rows);
      if (binding.writable() && !editor.view.composing && !session.saver.hasLocalChanges && !session.saver.hasProtectedRecovery) {
        editor.normalizeArchive();
      }
    } catch (error) {
      if (current()) binding.report(error);
    }
  }

  return {
    discussion, refresh, session,
    get ready() { return !!rows; },
    rebind() { if (current() && rows) editor.setTaskRows(rows); },
    destroy() {
      if (disposed) return;
      disposed = true;
      editor.setTaskRows(null);
      discussion.destroy();
    },
  };
}
