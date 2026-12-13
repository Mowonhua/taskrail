/**
 * 文件职责：验证全文检索的原文分区、UTF-16 坐标、父子去重与内部标记过滤。
 * 定义范围：searchDocument 纯函数行为，并确认原 searchTasks 契约保持不变。
 */
import { describe, expect, it } from 'vitest';
import { parseDocument, searchDocument, searchTasks } from './index';

describe('全文检索 searchDocument', () => {
  it('按文档顺序检索主题名、各级标题、普通段落、列表与待办正文，并返回精确 UTF-16 坐标', () => {
    const source = [
      '# 研发路线',
      '',
      '## 阶段目标',
      '',
      '🚀 段落含表情与关键词alpha用于校验坐标。',
      '',
      '> 引用段落里的beta说明',
      '',
      '- 普通列表项 gamma',
      '  列表续行补充',
      '- [ ] 待办首行 delta',
      '  待办续行 epsilon',
      '',
    ].join('\n');
    const model = parseDocument(source);

    const topicHits = searchDocument(model, '专项主题', { topicName: '专项主题' });
    expect(topicHits).toEqual([
      expect.objectContaining({ kind: 'topic', from: 0, to: 0, title: '专项主题', partition: 'todo', archived: false }),
    ]);

    const headingHits = searchDocument(model, '阶段目标', { topicName: '专项主题' });
    expect(headingHits).toEqual([
      expect.objectContaining({ kind: 'heading', from: source.indexOf('## 阶段目标'), title: '阶段目标', heading: '研发路线', partition: 'todo', archived: false }),
    ]);

    const paragraphHits = searchDocument(model, 'alpha', { topicName: '专项主题' });
    expect(paragraphHits).toHaveLength(1);
    expect(paragraphHits[0]).toMatchObject({ kind: 'text', heading: '阶段目标', partition: 'todo', archived: false });
    expect(source.slice(paragraphHits[0].from, paragraphHits[0].from + 5)).toBe('alpha');

    const quoteHits = searchDocument(model, 'beta', { topicName: '专项主题' });
    expect(quoteHits).toHaveLength(1);
    expect(quoteHits[0]).toMatchObject({ kind: 'text', heading: '阶段目标', partition: 'todo' });
    expect(source.slice(quoteHits[0].from, quoteHits[0].from + 4)).toBe('beta');

    const listHits = searchDocument(model, 'gamma', { topicName: '专项主题' });
    expect(listHits).toHaveLength(1);
    expect(listHits[0]).toMatchObject({ kind: 'list', from: source.indexOf('- 普通列表项 gamma'), title: '普通列表项 gamma', partition: 'todo' });

    const taskFirstLineHits = searchDocument(model, 'delta', { topicName: '专项主题' });
    expect(taskFirstLineHits).toHaveLength(1);
    expect(taskFirstLineHits[0]).toMatchObject({ kind: 'task', from: source.indexOf('- [ ] 待办首行 delta'), title: '待办首行 delta', checked: false, partition: 'todo' });

    // 待办续行命中必须落在首行之后，使编辑器定位自动展开折叠正文。
    const taskBodyHits = searchDocument(model, 'epsilon', { topicName: '专项主题' });
    expect(taskBodyHits).toHaveLength(1);
    expect(taskBodyHits[0]).toMatchObject({ kind: 'task', title: '待办首行 delta', checked: false, partition: 'todo' });
    expect(taskBodyHits[0].from).toBe(source.indexOf('epsilon'));
    expect(taskBodyHits[0].from).toBeGreaterThan(model.tasks[0].firstLineTo);
  });

  it('避免父子重复命中，且同名文档一级标题不与主题名重复返回', () => {
    const source = [
      '# 架构升级',
      '',
      '- [ ] 父待办',
      '  父项直属段落唯一词',
      '  - 子列表唯一词',
      '  - [ ] 子待办唯一词',
      '',
    ].join('\n');
    const model = parseDocument(source);

    expect(searchDocument(model, '架构升级', { topicName: '架构升级' })).toEqual([
      expect.objectContaining({ kind: 'topic', from: 0, title: '架构升级' }),
    ]);
    expect(searchDocument(model, '父项直属段落唯一词').map(hit => [hit.kind, hit.title])).toEqual([['task', '父待办']]);
    expect(searchDocument(model, '子列表唯一词').map(hit => [hit.kind, hit.title])).toEqual([['list', '子列表唯一词']]);
    expect(searchDocument(model, '子待办唯一词').map(hit => [hit.kind, hit.title])).toEqual([['task', '子待办唯一词']]);
  });

  it('过滤注释、画布 JSON、系统归档头与块语法标记，不泄露内部标记', () => {
    const source = [
      '# 笔记 <!-- secret-heading -->',
      '',
      '正常段落 <!-- secret-inline --> 正文',
      '',
      '```canvas',
      '{"version":1,"id":"canvas-secret-id","title":"白板","elements":[],"files":{}}',
      '```',
      '',
      '- [x] 勾选任务',
      '',
      '# 归档',
      '<!-- taskrail:archive -->',
      '',
      '- [x] 归档内任务',
      '',
    ].join('\n');
    const model = parseDocument(source);

    for (const marker of ['secret-heading', 'secret-inline', 'canvas-secret-id', 'taskrail:archive', '[x]']) {
      expect(searchDocument(model, marker, { includeArchived: true }), marker).toEqual([]);
    }
    // 系统一级“# 归档”分区头不作为普通标题命中；任务本身包含“归档”仍可命中。
    const archiveWord = searchDocument(model, '归档', { includeArchived: true });
    expect(archiveWord.map(hit => [hit.kind, hit.title])).toEqual([['task', '归档内任务']]);
    expect(searchDocument(model, '正常段落')[0].title).toBe('正常段落 正文');
  });

  it('支持只搜待办与包含归档筛选，并区分已归档主题内正文与归档分区', () => {
    const source = [
      '## 活跃章节',
      '',
      '普通正文共用词',
      '',
      '- [ ] 活跃待办共用词',
      '  - 子备注专属词',
      '',
      '# 归档',
      '<!-- taskrail:archive -->',
      '',
      '## 历史章节',
      '',
      '归档备注共用词',
      '',
      '- [x] 归档待办共用词',
      '',
    ].join('\n');
    const model = parseDocument(source);

    // 默认排除归档分区与已归档任务。
    expect(searchDocument(model, '共用词', { topicName: '共用词主题' }).map(hit => [hit.kind, hit.title, hit.partition])).toEqual([
      ['topic', '共用词主题', 'todo'],
      ['text', '普通正文共用词', 'todo'],
      ['task', '活跃待办共用词', 'todo'],
    ]);

    // 只搜待办仅返回待办命中，同时保留任务附属普通子列表的可搜性。
    expect(searchDocument(model, '共用词', { topicName: '共用词主题', tasksOnly: true }).map(hit => hit.title)).toEqual([
      '活跃待办共用词',
    ]);
    expect(searchDocument(model, '子备注专属词', { tasksOnly: true }).map(hit => [hit.kind, hit.title])).toEqual([
      ['task', '活跃待办共用词'],
    ]);

    // 开启包含归档后可检索归档分区内的标题、备注和任务，且归档分区保持 archive。
    expect(searchDocument(model, '共用词', { includeArchived: true }).map(hit => [hit.kind, hit.title, hit.partition, hit.archived])).toEqual([
      ['text', '普通正文共用词', 'todo', false],
      ['task', '活跃待办共用词', 'todo', false],
      ['text', '归档备注共用词', 'archive', true],
      ['task', '归档待办共用词', 'archive', true],
    ]);

    // 已归档主题默认完全不返回；开启包含归档后仍保留原文分区以便正确打开对应视图。
    expect(searchDocument(model, '共用词', { topicName: '旧主题', topicArchived: true })).toEqual([]);
    expect(searchDocument(model, '共用词', { topicName: '旧主题', topicArchived: true, includeArchived: true }).map(hit => [hit.kind, hit.partition, hit.archived])).toEqual([
      ['text', 'todo', true],
      ['task', 'todo', true],
      ['text', 'archive', true],
      ['task', 'archive', true],
    ]);

    // 仅含系统归档分区（从偏移 0 起头）的文档在开启包含归档时仍可正常遍历内部内容。
    const archiveOnly = parseDocument('# 归档\n<!-- taskrail:archive -->\n\n- [x] 顶格归档任务\n');
    expect(searchDocument(archiveOnly, '顶格归档任务', { includeArchived: true })).toEqual([
      expect.objectContaining({ kind: 'task', title: '顶格归档任务', partition: 'archive', archived: true, checked: true }),
    ]);

    // 确认原 searchTasks 签名与行为不受影响。
    expect(searchTasks(model, '共用词', false).map(hit => hit.title)).toEqual(['活跃待办共用词']);
    expect(searchTasks(model, '共用词', true).map(hit => [hit.title, hit.archived])).toEqual([
      ['活跃待办共用词', false],
      ['归档待办共用词', true],
    ]);
  });
});
