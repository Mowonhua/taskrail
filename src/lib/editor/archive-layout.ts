/**
 * 文件职责：将源文归档布局整理接入编辑器事务。
 * 定义范围：布局事务、选区、折叠与待办锚点身份的精确坐标映射。
 */
import { EditorSelection, type EditorState, type TransactionSpec } from '@codemirror/state';
import { planArchiveLayout, type ListItem } from '../markdown';
import { documentField, expandedCompletedGroupsField, foldsField, setExpandedCompletedGroups, setFolds } from './state';
import { setSourceReturn, sourceReturnField } from './source-position';
import { mapTaskAnchors, setTaskAnchors, taskAnchorsField } from './task-anchors';

/**
 * 函数职责：生成相对当前状态的布局整理事务。
 * 输入说明：状态必须包含文档模型与折叠字段；completedFrom 使用状态中本次新完成项的坐标。
 * 输出说明：无布局或完成状态变化返回 null；有变化保留精确来源映射的选区、折叠和待办 UUID。
 * 实现思路：直接消费共享 Markdown 内核生成的来源坐标映射，不按正文或标题猜测身份，也不二次解析全文。
 */
export function archiveLayoutSpec(state: EditorState, completedFrom: readonly number[] = []): TransactionSpec | null {
  const before = state.field(documentField);
  const plan = planArchiveLayout(before, completedFrom);
  if (!plan && !completedFrom.length) return null;
  const changes = state.changes(plan?.changes ?? []);
  const after = plan?.model ?? before;
  const afterByFrom = new Map(after.items.map(item => [item.from, item]));
  const matches = new Map<number, ListItem>();
  if (plan) {
    for (const [oldFrom, newFrom] of plan.itemMap) {
      const target = afterByFrom.get(newFrom);
      if (target) matches.set(oldFrom, target);
    }
  } else {
    for (const item of before.items) matches.set(item.from, item);
  }
  const map = (position: number): number => {
    const item = before.items.filter(item => position >= item.from && position <= item.to && matches.has(item.from)).at(-1);
    if (!item) return changes.mapPos(position, -1);
    const target = matches.get(item.from)!;
    const line = state.doc.lineAt(position);
    const first = state.doc.lineAt(item.moveFrom);
    const nextLines = after.text.slice(target.moveFrom, target.moveTo).split('\n');
    const offset = line.number - first.number;
    const lineFrom = target.moveFrom + nextLines.slice(0, offset).reduce((length, text) => length + text.length + 1, 0);
    const removedIndent = (item.markerFrom - item.moveFrom) - (target.markerFrom - target.moveFrom);
    return Math.min(target.to, lineFrom + Math.max(0, position - line.from - removedIndent));
  };
  const sourceReturn = state.field(sourceReturnField, false);
  const folds = new Set([...state.field(foldsField)].flatMap(from => matches.has(from) ? [matches.get(from)!.from] : []));
  const expandedGroups = new Set([...state.field(expandedCompletedGroupsField)].flatMap(from => matches.has(from) ? [matches.get(from)!.from] : []));
  const byFrom = new Map(before.items.map(item => [item.from, item]));
  // 新增完成子任务后重新收起相关摘要；使用布局映射后的父项身份，不能沿旧坐标误收起别的任务。
  for (const from of completedFrom) {
    const parent = byFrom.get(from)?.parentFrom;
    if (parent !== null && parent !== undefined && matches.has(parent)) expandedGroups.delete(matches.get(parent)!.from);
  }
  const anchors = state.field(taskAnchorsField, false);
  const anchorEffects = anchors && plan
    ? [setTaskAnchors.of(mapTaskAnchors(anchors, marker => plan.taskMarkerMap.get(marker) ?? null))]
    : [];
  return {
    changes,
    selection: EditorSelection.create(state.selection.ranges.map(range => EditorSelection.range(map(range.anchor), map(range.head))), state.selection.mainIndex),
    effects: [
      setFolds.of([...folds]),
      setExpandedCompletedGroups.of([...expandedGroups]),
      ...anchorEffects,
      // 布局移动会覆盖一大片旧坐标，返回预览的阅读锚点必须与选区使用同一身份映射。
      ...(sourceReturn ? [setSourceReturn.of({ ...sourceReturn, cursor: map(sourceReturn.cursor), anchor: map(sourceReturn.anchor) })] : []),
    ],
    sequential: true,
  };
}
