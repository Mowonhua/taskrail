use super::{Result, SaveTopic, TaskAnchor, TopicError};
use rusqlite::Transaction;
use std::collections::HashMap;

pub(super) struct Document {
    pub text: Vec<u16>,
    pub anchors: Vec<TaskAnchor>,
}

pub(super) fn locked() -> TopicError {
    TopicError::new("TASK_LOCKED", "待办范围已委托，请保留草稿并刷新委托状态。")
}

impl Document {
    pub fn load(tx: &Transaction<'_>, topic: &str) -> Result<Self> {
        let (text, json): (String, String) = tx.query_row(
            "SELECT text,anchors FROM topics WHERE id=?1 AND deleted=0",
            [topic],
            |r| Ok((r.get(0)?, r.get(1)?)),
        )?;
        Ok(Self {
            text: text.encode_utf16().collect(),
            anchors: serde_json::from_str(&json).map_err(TopicError::storage)?,
        })
    }

    pub fn task(&self, id: &str) -> Result<&TaskAnchor> {
        self.anchors
            .iter()
            .find(|a| a.id == id)
            .ok_or_else(|| TopicError::new("TASK_NOT_FOUND", "待办不存在。"))
    }

    pub fn group(&self, root: &TaskAnchor) -> &[TaskAnchor] {
        let start = self.anchors.partition_point(|a| a.from < root.from);
        let end = self.anchors.partition_point(|a| a.from < root.to);
        &self.anchors[start..end]
    }

    pub fn fragment(&self, from: usize, to: usize) -> Result<String> {
        let invalid = || TopicError::invalid("正文区间无效。");
        if from >= to {
            return Err(invalid());
        }
        String::from_utf16(self.text.get(from..to).ok_or_else(invalid)?).map_err(|_| invalid())
    }

    pub fn done(&self, task: &TaskAnchor) -> bool {
        self.text[task.marker + 1] != b' ' as u16
    }

    fn line_start(&self, a: &TaskAnchor) -> usize {
        self.text[..a.from]
            .iter()
            .rposition(|v| *v == 10)
            .map_or(0, |i| i + 1)
    }

    fn prefix(&self, a: &TaskAnchor) -> &[u16] {
        &self.text[self.line_start(a)..a.marker + 3]
    }

    // parent_id 只记录待办祖先，普通列表项和章节边界还需从相邻任务间的源文辨认。
    fn sibling_range(&self, root: &TaskAnchor) -> std::ops::Range<usize> {
        let mut start = 0;
        let mut end = 0;
        let root_prefix = &self.text[self.line_start(root)..root.from];
        for item in self
            .anchors
            .iter()
            .filter(|a| a.parent_id == root.parent_id)
        {
            let gap = &self.text[end..item.from];
            let gap = gap.strip_suffix(root_prefix).unwrap_or(gap);
            if gap.iter().any(|c| !matches!(c, 9 | 10 | 13 | 32)) {
                if item.from > root.from {
                    break;
                }
                start = item.from;
            }
            end = item.to;
        }
        start..end
    }

    fn same_members(&self, new: &Self, root: &TaskAnchor, next: &TaskAnchor) -> bool {
        let before = self.group(root);
        let after = new.group(next);
        before.len() == after.len()
            && before.iter().zip(after).all(|(a, b)| {
                a.id == b.id && a.parent_id == b.parent_id && self.prefix(a) == new.prefix(b)
            })
    }

    fn same_anchors(&self, new: &Self, root: &TaskAnchor, next: &TaskAnchor) -> bool {
        let before = self.group(root);
        let after = new.group(next);
        before.len() == after.len()
            && before.iter().zip(after).all(|(a, b)| {
                a.id == b.id
                    && a.parent_id == b.parent_id
                    && a.from - root.from == b.from - next.from
                    && a.to - root.from == b.to - next.from
                    && a.marker - root.from == b.marker - next.from
            })
    }

    fn archived_as(&self, root: &TaskAnchor, archive: &Self, target: &TaskAnchor) -> bool {
        if root.parent_id.is_some()
            || (root.from > 0 && self.text[root.from - 1] != 10)
            || (target.from > 0 && archive.text[target.from - 1] != 10)
            || !self.same_anchors(archive, root, target)
            || self.group(root).iter().all(|a| self.done(a))
            || !archive.group(target).iter().all(|a| archive.done(a))
        {
            return false;
        }
        // 只允许整棵树的复选框发生变化，不能借归档搬走其他源码行。
        let mut source = self.text[root.from..root.to].to_vec();
        let archived = &archive.text[target.from..target.to];
        for task in self.group(root) {
            let check = task.marker + 1 - root.from;
            source[check] = archived[check];
        }
        source == archived
    }

    fn preserves(&self, new: &Self, root: &TaskAnchor, next: &TaskAnchor) -> bool {
        if self.text[root.from..root.to] != new.text[next.from..next.to]
            || !self.same_anchors(new, root, next)
        {
            return false;
        }
        let positions: HashMap<_, _> = new.anchors.iter().map(|a| (a.id.as_str(), a)).collect();
        for old in &self.anchors {
            if old.from > root.from || old.to < root.to {
                continue;
            }
            let Some(current) = positions.get(old.id.as_str()) else {
                return false;
            };
            if old.parent_id != current.parent_id || self.prefix(old) != new.prefix(current) {
                return false;
            }
        }
        let mut archives = Vec::new();
        let mut sorts = Vec::new();
        let mut checked_to = 0;
        for a in &self.anchors {
            let Some(&b) = positions.get(a.id.as_str()) else {
                continue;
            };
            if a.from < checked_to || (a.from < root.from) == (b.from < next.from) {
                continue;
            }
            // 未锁定的兄弟可在同一保存中编辑文字。每个锁定组仍独立校验原文和相对坐标。
            if a.parent_id == root.parent_id
                && b.parent_id == next.parent_id
                && self.same_members(new, a, b)
            {
                sorts.push((a, b));
            } else {
                let archived = if a.from < root.from {
                    a.to <= root.from && b.from >= next.to && self.archived_as(a, new, b)
                } else {
                    b.to <= next.from && a.from >= root.to && new.archived_as(b, self, a)
                };
                if !archived {
                    return false;
                }
                archives.push((a, b));
            }
            checked_to = a.to;
        }
        if !archives.is_empty() || !sorts.is_empty() {
            let (Some(before), Some(after)) = (Layout::read(self, root), Layout::read(new, next))
            else {
                return false;
            };
            if !before.headings_before(root).eq(after.headings_before(next))
                || archives.iter().any(|(a, b)| {
                    before.archived(a) != (a.from > root.from)
                        || after.archived(b) != (b.from > next.from)
                        || before.path(a) != after.path(b)
                })
            {
                return false;
            }
        }
        if !sorts.is_empty() {
            let before = self.sibling_range(root);
            let after = new.sibling_range(next);
            if sorts
                .iter()
                .any(|(a, b)| !before.contains(&a.from) || !after.contains(&b.from))
            {
                return false;
            }
        }
        !crossed_lines(self, root, new, next, archives.into_iter().chain(sorts))
    }
}

struct Layout {
    archive: Option<usize>,
    headings: Vec<(usize, usize, String)>,
}

fn heading<'a>(content: &'a str, previous: &'a str) -> Option<(usize, &'a str)> {
    let width = content.bytes().take_while(|b| *b == b'#').count();
    if (1..=6).contains(&width) && (content.len() == width || content[width..].starts_with(' ')) {
        return Some((width, content[width..].trim()));
    }
    let underline = content.trim_end();
    if previous.trim().is_empty() || underline.is_empty() {
        return None;
    }
    if underline.bytes().all(|b| b == b'-') {
        Some((2, previous.trim()))
    } else if underline.bytes().all(|b| b == b'=') {
        Some((1, previous.trim()))
    } else {
        None
    }
}

fn block_end(content: &str) -> Option<&'static str> {
    if let Some(math) = content.strip_prefix("$$") {
        return (!math.trim_end().ends_with("$$")).then_some("$$");
    }
    let html = content.strip_prefix('<')?;
    let end = if html.starts_with("!--") {
        "-->"
    } else if html.starts_with('?') {
        "?>"
    } else if html.starts_with("![CDATA[") {
        "]]>"
    } else {
        let tag = html.split([' ', '\t', '>']).next()?;
        match tag.to_ascii_lowercase().as_str() {
            "pre" => "</pre>",
            "script" => "</script>",
            "style" => "</style>",
            _ => return None,
        }
    };
    (!content.to_ascii_lowercase().contains(end)).then_some(end)
}

impl Layout {
    // 跨锁排序保留原章节，归档还需辨认唯一的末尾归档区。一级标题清空路径，不参与镜像。
    fn read(doc: &Document, lock: &TaskAnchor) -> Option<Self> {
        let text = String::from_utf16(&doc.text).ok()?;
        let mut layout = Self {
            archive: None,
            headings: Vec::new(),
        };
        let mut lines = text.split_inclusive('\n').peekable();
        let mut tasks = doc.anchors.iter().peekable();
        let mut from = 0;
        let mut previous = "";
        let mut marked = false;
        let mut fence: Option<&str> = None;
        let mut closing = None;
        while let Some(raw) = lines.next() {
            let offset = from;
            from += raw.encode_utf16().count();
            let line = raw.trim_end_matches(['\r', '\n']);
            while tasks.peek().is_some_and(|a| a.to <= offset) {
                tasks.next();
            }
            if tasks.peek().is_some_and(|a| a.from < from) {
                previous = line;
                continue;
            }
            let last = previous;
            previous = line;
            let content = line.trim_start();
            if let Some(end) = closing {
                if (end == "$$" && content.trim_end() == "$$")
                    || (end != "$$" && content.to_ascii_lowercase().contains(end))
                {
                    closing = None;
                }
                continue;
            }
            if line.len() - content.len() > 3 || line.starts_with('\t') {
                continue;
            }
            if let Some(end) = fence {
                if content.starts_with(end)
                    && content.trim_end().bytes().all(|b| b == end.as_bytes()[0])
                {
                    fence = None;
                }
                continue;
            }
            closing = block_end(content);
            if closing.is_some() {
                continue;
            }
            if content.starts_with("```") || content.starts_with("~~~") {
                let width = content
                    .bytes()
                    .take_while(|b| *b == content.as_bytes()[0])
                    .count();
                fence = Some(&content[..width]);
                continue;
            }
            let Some((level, title)) = heading(content, last) else {
                continue;
            };
            if level == 1 && title == "归档" {
                if line != "# 归档"
                    || offset < lock.to
                    || !last.trim().is_empty()
                    || layout.archive.is_some()
                {
                    return None;
                }
                layout.archive = Some(offset);
                marked = lines.peek().is_some_and(|s| {
                    s.trim_end_matches(['\r', '\n']) == "<!-- taskrail:archive -->"
                });
                if !matches!(lines.clone().nth(usize::from(marked)), Some("\n" | "\r\n")) {
                    return None;
                }
            } else if layout.archive.is_some() && (level == 1 || !marked) {
                return None;
            }
            layout.headings.push((offset, level, title.to_owned()));
        }
        Some(layout)
    }

    fn archived(&self, item: &TaskAnchor) -> bool {
        self.archive.is_some_and(|start| item.from > start)
    }

    fn headings_before(&self, item: &TaskAnchor) -> impl Iterator<Item = (usize, &str)> {
        let from = item.from;
        self.headings
            .iter()
            .take_while(move |(offset, _, _)| *offset < from)
            .map(|(_, level, title)| (*level, title.as_str()))
    }

    fn path(&self, item: &TaskAnchor) -> [Option<&str>; 5] {
        let mut path = [None; 5];
        for (level, title) in self.headings_before(item) {
            path[level.saturating_sub(2)..].fill(None);
            if level > 1 {
                path[level - 2] = Some(title);
            }
        }
        path
    }
}

// 纯正文和标题没有锚点。比较锁两侧同一行的净移动，避免把整体拖动当成普通偏移。
fn crossed_lines<'a>(
    old: &Document,
    root: &TaskAnchor,
    new: &Document,
    next: &TaskAnchor,
    moves: impl Iterator<Item = (&'a TaskAnchor, &'a TaskAnchor)>,
) -> bool {
    let mut changes = HashMap::new();
    let mut ranges = vec![
        (&old.text[..root.from], -1, 0),
        (&new.text[..next.from], 1, 0),
        (&old.text[root.to..], 0, -1),
        (&new.text[next.to..], 0, 1),
    ];
    // 按出现次数扣除已核实的移动范围，同名的其他行仍参与比较。
    for (a, b) in moves {
        let (left, right) = if a.from < root.from { (1, 0) } else { (0, 1) };
        ranges.push((&old.text[old.line_start(a)..a.to], left, right));
        ranges.push((&new.text[new.line_start(b)..b.to], -right, -left));
    }
    for (text, dl, dr) in ranges {
        for line in text.split(|v| *v == 10).filter(|line| !line.is_empty()) {
            let counts = changes.entry(line).or_insert((0i32, 0i32));
            counts.0 += dl;
            counts.1 += dr;
        }
    }
    changes.values().any(|(a, b)| a.signum() * b.signum() < 0)
}

pub(super) fn ensure_disjoint(
    tx: &Transaction<'_>,
    topic: &str,
    doc: &Document,
    task: &TaskAnchor,
) -> Result<()> {
    let mut query = tx.prepare(
        "SELECT task FROM topic_delegations WHERE topic_id=?1
         AND state IN ('pending','running','delivered','cancelling')",
    )?;
    for id in query.query_map([topic], |r| r.get::<_, String>(0))? {
        let active = doc.task(&id?)?;
        if active.from < task.to && task.from < active.to {
            return Err(locked());
        }
    }
    Ok(())
}

pub(super) fn check_save(tx: &Transaction<'_>, input: &SaveTopic) -> Result<()> {
    let mut query = tx.prepare(
        "SELECT task,state='pending' FROM topic_delegations WHERE topic_id=?1
         AND state IN ('pending','running','delivered','cancelling')",
    )?;
    let mut rows = query.query([&input.id])?;
    let mut active = Vec::new();
    while let Some(row) = rows.next()? {
        active.push((row.get::<_, String>(0)?, row.get::<_, bool>(1)?));
    }
    if active.is_empty() {
        return Ok(());
    }
    let old = Document::load(tx, &input.id)?;
    let new = Document {
        text: input.text.encode_utf16().collect(),
        anchors: input.anchors.clone(),
    };
    let mut ranges = Vec::new();
    for (id, pending) in active {
        let task = new.task(&id).map_err(|_| locked())?;
        if new.done(task) || (!pending && !old.preserves(&new, old.task(&id)?, task)) {
            return Err(locked());
        }
        ranges.push((task.from, task.to));
    }
    ranges.sort_unstable();
    if ranges.windows(2).any(|w| w[0].1 > w[1].0) {
        return Err(locked());
    }
    Ok(())
}

pub(super) fn ensure_idle(tx: &Transaction<'_>, topic: &str) -> Result<()> {
    if tx
        .prepare(
            "SELECT 1 FROM topic_delegations WHERE topic_id=?1
         AND state IN ('pending','running','delivered','cancelling')",
        )?
        .exists([topic])?
    {
        return Err(locked());
    }
    Ok(())
}
