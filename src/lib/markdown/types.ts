import type { Tree } from '@lezer/common';

export interface TextChange { from: number; to: number; insert: string }
export interface ListItem {
  from: number; to: number; firstLineTo: number;
  markerFrom: number; markerTo: number; contentFrom: number;
  moveFrom: number; moveTo: number;
  parentFrom: number | null; listFrom: number; listTo: number; depth: number;
  task: { checked: boolean; from: number; to: number } | null;
  children: number[];
}
export interface DocumentModel {
  text: string; tree: Tree; items: ListItem[]; tasks: ListItem[];
  headings: { from: number; to: number; level: number; text: string }[];
}
export interface HiddenRange { from: number; to: number; parentFrom: number | null; count: number }
export interface TaskSearchResult { item: ListItem; from: number; to: number; title: string; excerpt: string; heading: string; archived: boolean; depth: number; ancestorTos: number[] }
export type DocumentPartition = 'todo' | 'archive';
export type DocumentSearchKind = 'topic' | 'heading' | 'task' | 'list' | 'text';
export interface DocumentSearchOptions {
  topicName?: string;
  tasksOnly?: boolean;
  includeArchived?: boolean;
  topicArchived?: boolean;
}
export interface DocumentSearchResult {
  kind: DocumentSearchKind;
  from: number;
  to: number;
  title: string;
  excerpt: string;
  heading: string;
  partition: DocumentPartition;
  archived: boolean;
  checked?: boolean;
}
