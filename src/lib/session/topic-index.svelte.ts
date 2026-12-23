import type { EditorState } from '@codemirror/state';
import type { TaskActivity } from '../assignments/types';
import { localClient } from '../collaboration/client';
import { getDocumentModel, getTaskAnchors, type TaskAnchor } from '../editor';
import { parseDocument, searchDocument, taskIsArchived, type DocumentModel, type DocumentSearchResult } from '../markdown';
import type { TopicPort, TopicSummary } from '../topics';
import { ServiceTopics } from './service-topics';
import { topicResourcePath } from './topic-transfer';
import type { AggregateResult, SearchResult } from './types';

interface TopicIndexOptions {
  native: boolean;
  isAllScreen: () => boolean;
  orderedTopics: () => readonly TopicSummary[];
  availableTopics: () => readonly TopicSummary[];
  excludedProjectIds: () => ReadonlySet<string>;
  hasRole: (topicId: string) => boolean;
  checkRole: (topicId: string) => Promise<void>;
  editable: (topicId: string) => boolean;
  libraryFor: (topicId: string) => ServiceTopics | undefined;
  portFor: (topicId: string) => TopicPort;
  sessionStateFor: (topicId: string) => EditorState | undefined;
  topicsDir: () => string;
  onDiscussionFailure: (topicId: string, error: unknown) => void;
}

export type TopicIndex = ReturnType<typeof createTopicIndex>;

export function createTopicIndex(options: TopicIndexOptions) {
  const {
    native, isAllScreen, orderedTopics, availableTopics, excludedProjectIds, hasRole, checkRole,
    editable, libraryFor, portFor, sessionStateFor, topicsDir, onDiscussionFailure,
  } = options;
  let query = $state('');
  let searchOpen = $state(false);
  let tasksOnly = $state(false);
  let includeArchived = $state(false);
  let results = $state<SearchResult[]>([]);
  let resultLimit = $state(100);
  let aggregateResults = $state.raw<AggregateResult[]>([]);
  let aggregateLimits = $state<Record<string, number>>({});
  let aggregateGroupPrompt = $state<AggregateResult | null>(null);
  let indexing = $state(false);
  let indexGeneration = 0;
  const indexCache = new Map<string, { text: string; model: DocumentModel }>();
  let searchTimer: ReturnType<typeof setTimeout> | undefined;

  async function lockedTasks(id: string, anchors: readonly TaskAnchor[]): Promise<Set<string>> {
    const locked = new Set<string>();
    if (!native || !anchors.length || !editable(id)) return locked;
    const port = portFor(id);
    const library = port instanceof ServiceTopics ? port : undefined;
    const client = library?.client ?? localClient;
    try {
      const activity = await client.rpc<TaskActivity[]>('task_activity', { topic: library?.rawId(id) ?? id });
      const roots = new Set(activity.filter(item => item.assignment && item.assignment.state !== 'pending').map(item => item.task));
      const parents = new Map(anchors.map(anchor => [anchor.id, anchor.parentId]));
      for (const anchor of anchors) {
        if (!roots.has(anchor.id) && !(anchor.parentId && roots.has(anchor.parentId))) continue;
        roots.add(anchor.id);
        let task: string | null | undefined = anchor.id;
        while (task && !locked.has(task)) {
          locked.add(task);
          task = parents.get(task);
        }
      }
      return locked;
    } catch (error) {
      if (library && libraryFor(id) !== library) return new Set(anchors.map(anchor => anchor.id));
      onDiscussionFailure(id, error);
      return new Set(anchors.map(anchor => anchor.id));
    }
  }

  function schedule(): void {
    clearTimeout(searchTimer);
    searchTimer = setTimeout(() => { void update(); }, 350);
  }
  function modelForTopic(topicId: string, text: string): DocumentModel {
    const state = sessionStateFor(topicId);
    if (state) return getDocumentModel(state);
    const previous = indexCache.get(topicId);
    if (previous?.text === text) return previous.model;
    const model = parseDocument(text); indexCache.set(topicId, { text, model }); return model;
  }
  function toSearchResult(topicId: string, topicName: string, hit: DocumentSearchResult, topicArchived: boolean): SearchResult {
    const snippet = (hit.kind === 'task' || hit.kind === 'list') && hit.excerpt !== hit.title ? hit.excerpt : '';
    return {
      projectId: topicId,
      projectName: topicName,
      kind: hit.kind,
      from: hit.from,
      title: hit.title,
      snippet,
      section: hit.heading,
      partition: hit.partition,
      checked: Boolean(hit.checked),
      topicArchived,
    };
  }

  async function update(): Promise<void> {
    const generation = ++indexGeneration;
    const runSearch = searchOpen && query.trim().length > 0;
    const runAggregate = isAllScreen();
    if (!runSearch && !runAggregate) {
      if (searchOpen && !query.trim()) { results = []; resultLimit = 100; }
      indexing = false;
      return;
    }
    indexing = true;
    const found: SearchResult[] = [];
    const allFound: AggregateResult[] = [];
    const candidates = runSearch && includeArchived ? orderedTopics() : availableTopics();
    for (const topic of candidates) {
      if (generation !== indexGeneration) return;
      const needsSearch = runSearch && (includeArchived || !topic.archived);
      const needsAggregate = runAggregate && !topic.archived && !excludedProjectIds().has(topic.id);
      if (!needsSearch && !needsAggregate) continue;
      try {
        if (needsAggregate && !hasRole(topic.id) && !libraryFor(topic.id)) await checkRole(topic.id);
        if (generation !== indexGeneration) return;
        const state = sessionStateFor(topic.id);
        const snapshot = state
          ? { text: getDocumentModel(state).text, anchors: getTaskAnchors(state) }
          : await portFor(topic.id).read(topic.id);
        if (generation !== indexGeneration) return;
        const model = modelForTopic(topic.id, snapshot.text);
        if (needsSearch) {
          for (const hit of searchDocument(model, query, { topicName: topic.name, tasksOnly, includeArchived, topicArchived: Boolean(topic.archived) })) {
            found.push(toSearchResult(topic.id, topic.name, hit, Boolean(topic.archived)));
          }
        }
        if (needsAggregate) {
          const locked = await lockedTasks(topic.id, snapshot.anchors);
          if (generation !== indexGeneration) return;
          const ids = new Map(snapshot.anchors.map(anchor => [anchor.from, anchor.id]));
          const chain: DocumentModel['headings'] = [];
          let headingIndex = -1;
          const resourcePath = topicResourcePath(topicsDir(), topic.id);
          const ancestorTos: number[] = [];
          for (const item of model.tasks) {
            if (taskIsArchived(model, item)) continue;
            while (ancestorTos.length && item.from >= ancestorTos.at(-1)!) ancestorTos.pop();
            while (headingIndex + 1 < model.headings.length && model.headings[headingIndex + 1].from < item.from) {
              const heading = model.headings[++headingIndex];
              while (chain.length && chain.at(-1)!.level >= heading.level) chain.pop();
              if (heading.level > 1) chain.push(heading);
            }
            const taskId = ids.get(item.from);
            if (taskId) allFound.push({
              taskId,
              locked: locked.has(taskId),
              projectId: topic.id,
              projectName: topic.name,
              from: item.from,
              title: model.text.slice(item.contentFrom, item.firstLineTo),
              section: chain.at(-1)?.text ?? '',
              checked: false,
              model,
              item,
              path: resourcePath,
              depth: ancestorTos.length,
              ancestorTos: [...ancestorTos],
              sectionChain: chain.map(({ from, text }) => ({ from, text })),
            });
            ancestorTos.push(item.to);
          }
        }
      } catch { }
      await new Promise(resolve => setTimeout(resolve, 0));
    }
    if (generation === indexGeneration) {
      if (runSearch) { results = found; resultLimit = 100; }
      else if (searchOpen && !query.trim()) { results = []; resultLimit = 100; }
      if (runAggregate) aggregateResults = allFound;
      indexing = false;
    }
  }

  function invalidate(topicId: string): void {
    indexCache.delete(topicId);
  }

  function removeTopics(ids: ReadonlySet<string>): void {
    ++indexGeneration;
    for (const id of ids) {
      invalidate(id);
      delete aggregateLimits[id];
    }
    if (aggregateGroupPrompt && ids.has(aggregateGroupPrompt.projectId)) aggregateGroupPrompt = null;
    aggregateResults = aggregateResults.filter(item => !ids.has(item.projectId));
    results = results.filter(item => !ids.has(item.projectId));
  }

  function retireTopic(topicId: string): void {
    ++indexGeneration;
    results = results.filter(item => item.projectId !== topicId);
    excludeTopic(topicId);
  }

  function excludeTopic(topicId: string): void {
    aggregateResults = aggregateResults.filter(item => item.projectId !== topicId);
  }

  function cancel(): void {
    ++indexGeneration;
    clearTimeout(searchTimer);
  }

  return {
    get query() { return query; },
    set query(value: string) { query = value; },
    get searchOpen() { return searchOpen; },
    set searchOpen(value: boolean) { searchOpen = value; },
    get tasksOnly() { return tasksOnly; },
    set tasksOnly(value: boolean) { tasksOnly = value; },
    get includeArchived() { return includeArchived; },
    set includeArchived(value: boolean) { includeArchived = value; },
    get results() { return results; },
    get resultLimit() { return resultLimit; },
    get aggregateResults() { return aggregateResults; },
    get aggregateLimits() { return aggregateLimits; },
    get aggregateGroupPrompt() { return aggregateGroupPrompt; },
    set aggregateGroupPrompt(value: AggregateResult | null) { aggregateGroupPrompt = value; },
    get indexing() { return indexing; },
    lockedTasks, schedule, update, invalidate, removeTopics, retireTopic, excludeTopic, cancel,
    clearPrompt() { aggregateGroupPrompt = null; },
    closeSearch() { searchOpen = false; },
    showMoreSearch() { resultLimit += 100; },
    showMoreTopic(topicId: string) { aggregateLimits[topicId] = (aggregateLimits[topicId] ?? 100) + 100; },
  };
}
