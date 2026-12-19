use super::{
    anchors,
    delegation::now,
    repository::{self, authorize},
    scope, Result, SaveTopic, TaskAnchor, TopicAccess, TopicDocument, TopicError, TopicRepository,
    TopicRole,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use std::{collections::BTreeMap, ops::Range, time::Duration};

const DAY: i64 = 86_400_000;

#[derive(Default)]
struct Retention {
    days: u16,
    // 旧版任务的归档时间未知，首次启用有限期限前以 0 保留。
    dates: BTreeMap<String, i64>,
    next_due: Option<i64>,
}

#[derive(Debug, Serialize)]
pub(super) struct Settings {
    pub days: u16,
    pub count: usize,
    pub revision: u64,
}

#[derive(Serialize)]
pub(super) struct ArchiveTopic {
    id: String,
    name: String,
    archived: bool,
    #[serde(flatten)]
    settings: Settings,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Selection {
    topic: String,
    expected_revision: u64,
}

fn validate_days(days: u16) -> Result<()> {
    if !matches!(days, 0 | 30 | 90 | 180 | 365) {
        return Err(TopicError::invalid("归档任务保留期限无效。"));
    }
    Ok(())
}

fn groups(tasks: &[TaskAnchor], archived: &[bool]) -> Vec<Range<usize>> {
    let mut result = Vec::new();
    let mut start = 0;
    while start < tasks.len() {
        let mut end = start + 1;
        while end < tasks.len() && tasks[end].from < tasks[start].to {
            end += 1;
        }
        if archived[start..end].iter().all(|checked| *checked) {
            result.push(start..end);
        }
        start = end;
    }
    result
}

impl Retention {
    fn load(tx: &Transaction<'_>, topic: &str) -> Result<Option<Self>> {
        let row = tx
            .query_row(
                "SELECT days,archived_at,next_due FROM topic_archive WHERE topic_id=?",
                [topic],
                |row| Ok((row.get(0)?, row.get::<_, String>(1)?, row.get(2)?)),
            )
            .optional()?;
        let Some((days, json, next_due)) = row else {
            return Ok(None);
        };
        Ok(Some(Self {
            days,
            dates: serde_json::from_str(&json).map_err(TopicError::storage)?,
            next_due,
        }))
    }

    fn reconcile(&mut self, tasks: &[TaskAnchor], archived: &[bool], time: i64) {
        self.dates = tasks
            .iter()
            .zip(archived)
            .filter(|(_, checked)| **checked)
            .map(|(task, _)| {
                let date = self.dates.get(&task.id).copied().unwrap_or(time);
                (
                    task.id.clone(),
                    if date == 0 && self.days > 0 {
                        time
                    } else {
                        date
                    },
                )
            })
            .collect();
    }

    fn due(&self, tasks: &[TaskAnchor]) -> Option<i64> {
        if self.days == 0 {
            return None;
        }
        let mut latest = 0;
        for task in tasks {
            let date = *self.dates.get(&task.id)?;
            if date <= 0 {
                return None;
            }
            latest = latest.max(date);
        }
        latest.checked_add(i64::from(self.days) * DAY)
    }

    fn next(&self, tasks: &[TaskAnchor], archived: &[bool]) -> Option<i64> {
        if self.days == 0 {
            return None;
        }
        groups(tasks, archived)
            .into_iter()
            .filter_map(|range| self.due(&tasks[range]))
            .min()
    }

    fn store(
        &self,
        tx: &Transaction<'_>,
        topic: &str,
        tasks: &[TaskAnchor],
        archived: &[bool],
    ) -> Result<()> {
        let next = self.next(tasks, archived);
        let json = serde_json::to_string(&self.dates).map_err(TopicError::storage)?;
        tx.execute(
            "INSERT INTO topic_archive(topic_id,days,archived_at,next_due) VALUES(?1,?2,?3,?4)
             ON CONFLICT(topic_id) DO UPDATE SET days=?2,archived_at=?3,next_due=?4",
            params![topic, self.days, json, next],
        )?;
        Ok(())
    }
}

pub(super) fn track(
    tx: &Transaction<'_>,
    topic: &str,
    tasks: &[TaskAnchor],
    archived: &[bool],
    creating: bool,
) -> Result<()> {
    let previous = Retention::load(tx, topic)?;
    if previous.is_none() && !archived.contains(&true) {
        return Ok(());
    }
    if let Some(old) = &previous {
        let same_tasks = tasks
            .iter()
            .zip(archived)
            .filter(|(_, checked)| **checked)
            .all(|(task, _)| old.dates.contains_key(&task.id))
            && archived.iter().filter(|checked| **checked).count() == old.dates.len();
        if same_tasks && old.next_due == old.next(tasks, archived) {
            return Ok(());
        }
    }
    let legacy = previous.is_none() && !creating;
    let mut policy = previous.unwrap_or_default();
    if legacy {
        let old = scope::Document::load(tx, topic)?;
        let text = String::from_utf16(&old.text).map_err(TopicError::storage)?;
        let flags = anchors::validate(&text, &old.anchors)?.archived;
        policy.reconcile(&old.anchors, &flags, 0);
    }
    policy.reconcile(tasks, archived, now());
    policy.store(tx, topic, tasks, archived)
}

impl TopicAccess<'_> {
    pub(super) fn archive_topics(&self) -> Result<Vec<ArchiveTopic>> {
        self.read_user(|tx, actor| {
            let mut query = tx.prepare(
                "SELECT id,name,archived,revision,coalesce(a.days,0),
                        CASE WHEN instr(text,'# 归档')>0 THEN text END,anchors
                 FROM topics t LEFT JOIN topic_archive a ON t.id=a.topic_id
                 WHERE owner_id=? AND deleted=0 ORDER BY archived,name,t.id",
            )?;
            let mut rows = query.query([actor])?;
            let mut topics = Vec::new();
            while let Some(row) = rows.next()? {
                let count = if let Some(text) = row.get::<_, Option<String>>(5)? {
                    let tasks: Vec<TaskAnchor> = serde_json::from_str(&row.get::<_, String>(6)?)
                        .map_err(TopicError::storage)?;
                    let flags = anchors::validate(&text, &tasks)?.archived;
                    groups(&tasks, &flags).iter().map(Range::len).sum()
                } else {
                    0
                };
                topics.push(ArchiveTopic {
                    id: row.get(0)?,
                    name: row.get(1)?,
                    archived: row.get(2)?,
                    settings: Settings {
                        days: row.get(4)?,
                        count,
                        revision: row.get(3)?,
                    },
                });
            }
            Ok(topics)
        })
    }

    pub(super) fn clear_archives(&self, topics: &[Selection]) -> Result<usize> {
        self.write_user(|tx, actor| {
            let time = now();
            let mut count = 0;
            for item in topics {
                count += clear(tx, actor, &item.topic, Some(item.expected_revision), time)?;
            }
            Ok(count)
        })
    }

    pub(super) fn set_archive_retentions(&self, topics: &[Selection], days: u16) -> Result<()> {
        validate_days(days)?;
        self.write_user(|tx, actor| {
            for item in topics {
                let updated = settings(tx, actor, &item.topic, Some(days))?;
                if updated.revision != item.expected_revision {
                    return Err(TopicError::new(
                        "TOPIC_CONFLICT",
                        "主题已更新，请重新选择。",
                    ));
                }
            }
            Ok(())
        })
    }

    pub(super) fn archive_settings(&self, topic: &str) -> Result<Settings> {
        self.read_user(|tx, actor| settings(tx, actor, topic, None))
    }

    pub(super) fn set_archive_retention(&self, topic: &str, days: u16) -> Result<Settings> {
        validate_days(days)?;
        self.write_user(|tx, actor| settings(tx, actor, topic, Some(days)))
    }

    pub(super) fn clear_archive(&self, topic: &str, revision: u64) -> Result<usize> {
        self.write_user(|tx, actor| clear(tx, actor, topic, Some(revision), now()))
    }
}

fn settings(tx: &Transaction<'_>, actor: &str, topic: &str, days: Option<u16>) -> Result<Settings> {
    let (summary, _) = authorize(tx, actor, topic, TopicRole::Owner)?;
    let doc = repository::document(tx, summary)?;
    let archived = anchors::validate(&doc.text, &doc.anchors)?.archived;
    let mut policy = Retention::load(tx, topic)?.unwrap_or_default();
    if let Some(days) = days {
        policy.days = days;
        policy.reconcile(&doc.anchors, &archived, if days == 0 { 0 } else { now() });
        policy.store(tx, topic, &doc.anchors, &archived)?;
    }
    let count = groups(&doc.anchors, &archived).iter().map(Range::len).sum();
    Ok(Settings {
        days: policy.days,
        count,
        revision: doc.summary.revision,
    })
}

fn remove_groups(doc: &TopicDocument, ranges: &[Range<usize>]) -> Result<SaveTopic> {
    let source: Vec<_> = doc.text.encode_utf16().collect();
    let mut text = Vec::with_capacity(source.len());
    let mut anchors = Vec::new();
    let mut position = 0;
    let mut index = 0;
    for range in ranges {
        let from = doc.anchors[range.start].from;
        let to = doc.anchors[range.start].to;
        let removed = position - text.len();
        anchors.extend(
            doc.anchors[index..range.start]
                .iter()
                .map(|task| shift(task, removed)),
        );
        index = range.end;
        text.extend_from_slice(&source[position..from]);
        let whole_line = from == 0 || source[from - 1] == 10;
        position = to + usize::from(whole_line && source.get(to) == Some(&10));
    }
    let removed = position - text.len();
    anchors.extend(doc.anchors[index..].iter().map(|task| shift(task, removed)));
    text.extend_from_slice(&source[position..]);
    Ok(SaveTopic {
        id: doc.summary.id.clone(),
        expected_revision: doc.summary.revision,
        operation_id: uuid::Uuid::new_v4().to_string(),
        text: String::from_utf16(&text).map_err(TopicError::storage)?,
        anchors,
    })
}

fn shift(task: &TaskAnchor, removed: usize) -> TaskAnchor {
    TaskAnchor {
        from: task.from - removed,
        marker: task.marker - removed,
        to: task.to - removed,
        ..task.clone()
    }
}

fn clear(
    tx: &Transaction<'_>,
    actor: &str,
    topic: &str,
    expected: Option<u64>,
    time: i64,
) -> Result<usize> {
    let (summary, _) = authorize(tx, actor, topic, TopicRole::Owner)?;
    let doc = repository::document(tx, summary)?;
    let mut summary = doc.summary.clone();
    repository::advance(&mut summary, expected.unwrap_or(doc.summary.revision))?;
    let archived = anchors::validate(&doc.text, &doc.anchors)?.archived;
    let mut policy = Retention::load(tx, topic)?.unwrap_or_default();
    let mut ranges = groups(&doc.anchors, &archived);
    if expected.is_none() {
        ranges.retain(|range| {
            policy
                .due(&doc.anchors[range.clone()])
                .is_some_and(|due| due <= time)
        });
    }
    if ranges.is_empty() {
        return Ok(0);
    }
    let count = ranges.iter().map(Range::len).sum();
    let input = remove_groups(&doc, &ranges)?;
    let validated = anchors::validate(&input.text, &input.anchors)?;
    scope::check_save(tx, &input)?;
    tx.execute(
        "UPDATE topics SET revision=?2,text=?3,anchors=?4 WHERE id=?1",
        params![topic, summary.revision, input.text, validated.json],
    )?;
    policy.reconcile(&input.anchors, &validated.archived, time);
    policy.store(tx, topic, &input.anchors, &validated.archived)?;
    repository::record(tx, actor, &mut summary, "clear_archive", None)?;
    Ok(count)
}

impl TopicRepository {
    pub(super) fn clean_archives(&self, time: i64) -> Result<usize> {
        let conn = self.connect()?;
        let mut stmt = conn.prepare(
            "SELECT t.id,t.owner_id FROM topics t JOIN topic_archive a ON a.topic_id=t.id
             WHERE t.deleted=0 AND a.next_due<=?1",
        )?;
        let topics = stmt
            .query_map([time], |row| {
                Ok((row.get::<_, String>(0)?, row.get::<_, String>(1)?))
            })?
            .collect::<rusqlite::Result<Vec<_>>>()?;
        let mut total = 0;
        for (topic, actor) in topics {
            match self.write(|tx| clear(tx, &actor, &topic, None, time)) {
                Ok(count) => total += count,
                Err(error) => eprintln!("归档任务清理失败：{}", error.message),
            }
        }
        Ok(total)
    }
}

pub(crate) async fn maintain(run: impl Fn(i64) -> Result<()> + Send + Clone + 'static) {
    loop {
        let check = run.clone();
        match tokio::task::spawn_blocking(move || check(now())).await {
            Ok(Ok(())) => (),
            Ok(Err(error)) => eprintln!("归档任务检查失败：{}", error.message),
            Err(error) => eprintln!("归档任务检查失败：{error}"),
        }
        tokio::time::sleep(Duration::from_secs(3600)).await;
    }
}
