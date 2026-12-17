import type { EditorState } from '@codemirror/state';
import type { Project, ProjectView } from '../contracts';
import type { DocumentPartition, DocumentSearchKind } from '../markdown';
import type { TopicSummary } from '../topics';
import type { SaveCoordinator, SaveStatus } from './save-coordinator';

export interface TopicSession {
  topic: TopicSummary;
  resourcePath: string;
  state: EditorState;
  ui: ProjectView;
  saver: SaveCoordinator;
  status: SaveStatus;
  recoveryWarning?: string;
}

export interface ProjectSession {
  project: Project;
  state: EditorState;
  ui: ProjectView;
  saver: SaveCoordinator;
  status: SaveStatus;
  recoveryWarning?: string;
  stopWatch: () => void;
}

export interface TaskResult { projectId: string; projectName: string; from: number; title: string; section: string; checked: boolean }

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
