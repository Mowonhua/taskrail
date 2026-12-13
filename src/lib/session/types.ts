/**
 * 文件职责：定义主题与旧版项目编辑会话以及搜索结果契约。
 * 定义范围：不可变 EditorState、保存状态和查询定位信息。
 */
import type { EditorState } from '@codemirror/state';
import type { Project, ProjectView } from '../contracts';
import type { DocumentPartition, DocumentSearchKind } from '../markdown';
import type { TopicSummary } from '../topics';
import type { SaveCoordinator, SaveStatus } from './save-coordinator';

/** 结构职责：保留主题的唯一编辑状态；挂载后 state 与 EditorView 当前状态同步。 */
export interface TopicSession {
  topic: TopicSummary;
  /** 画布附件与恢复草稿共享的虚拟文档地址（appDataDir/topics/<id>.md 或 topics/<id>.md），不对应真实 md 文件。 */
  resourcePath: string;
  state: EditorState;
  ui: ProjectView;
  saver: SaveCoordinator;
  status: SaveStatus;
  /** 恢复读取失败独立于正文保存反馈，避免已保存状态掩盖损坏草稿提示。 */
  recoveryWarning?: string;
}

/** 结构职责：兼容旧版文件同步端口的会话形状。 */
export interface ProjectSession {
  project: Project;
  state: EditorState;
  ui: ProjectView;
  saver: SaveCoordinator;
  status: SaveStatus;
  recoveryWarning?: string;
  stopWatch: () => void;
}

/** 结构职责：表示只读搜索投影；from 仅作为定位锚点，不允许直接修改搜索副本。 */
export interface TaskResult { projectId: string; projectName: string; from: number; title: string; section: string; checked: boolean }

/** 结构职责：表示跨文档全文搜索命中；partition 指示原文所在分区，topicArchived 指示所属主题已归档。 */
export interface SearchResult {
  projectId: string;
  projectName: string;
  kind: DocumentSearchKind;
  from: number;
  title: string;
  snippet: string;
  section: string;
  partition: DocumentPartition;
  checked: boolean;
  topicArchived: boolean;
}
