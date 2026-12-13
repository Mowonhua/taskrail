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

    fn prefix(&self, a: &TaskAnchor) -> &[u16] {
        let start = self.text[..a.from]
            .iter()
            .rposition(|v| *v == 10)
            .map_or(0, |i| i + 1);
        &self.text[start..a.marker + 3]
    }

    fn preserves(&self, new: &Self, root: &TaskAnchor, next: &TaskAnchor) -> bool {
        let before = self.group(root);
        let after = new.group(next);
        if self.text[root.from..root.to] != new.text[next.from..next.to]
            || before.len() != after.len()
            || before.iter().zip(after).any(|(a, b)| {
                a.id != b.id
                    || a.parent_id != b.parent_id
                    || a.from - root.from != b.from - next.from
                    || a.to - root.from != b.to - next.from
                    || a.marker - root.from != b.marker - next.from
            })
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
        // 允许在锁外增删条目及改变文本长度，已有条目不得跨越锁定组。
        if self.anchors.iter().any(|a| {
            positions
                .get(a.id.as_str())
                .is_some_and(|b| (a.from < root.from) != (b.from < next.from))
        }) {
            return false;
        }
        !crossed_lines(
            &self.text[..root.from],
            &new.text[..next.from],
            &self.text[root.to..],
            &new.text[next.to..],
        )
    }
}

// 纯正文和标题没有锚点。比较锁两侧同一行的净移动，避免把整体拖动当成普通偏移。
fn crossed_lines(old_left: &[u16], left: &[u16], old_right: &[u16], right: &[u16]) -> bool {
    let mut changes = HashMap::new();
    for (text, dl, dr) in [
        (old_left, -1, 0),
        (left, 1, 0),
        (old_right, 0, -1),
        (right, 0, 1),
    ] {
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
