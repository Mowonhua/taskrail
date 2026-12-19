use super::{
    accounts::{forbidden, historical_profile},
    delegation::{can_read, now, Assignment, Work, REMINDER_MS},
    repository,
    scope::Document,
    visuals::Snapshot,
    AccountKind, Profile, Result, TopicError, TopicRole,
};
use rusqlite::{params, Row};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::collections::BTreeSet;
use uuid::Uuid;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Post {
    topic: String,
    task: String,
    body: String,
    reply_to: Option<String>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    images: Vec<Snapshot>,
    #[serde(default)]
    mentions: Vec<String>,
    #[serde(default)]
    mention_spans: Vec<MentionSpan>,
    assignment_id: Option<String>,
    fence: Option<i64>,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct MentionSpan {
    id: String,
    start: usize,
    text: String,
}

#[derive(Deserialize, Serialize)]
#[serde(untagged)]
enum StoredMentions {
    Ids(BTreeSet<String>),
    Positioned {
        ids: BTreeSet<String>,
        spans: Vec<MentionSpan>,
    },
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Comment {
    pub id: String,
    pub topic: String,
    pub task: String,
    author: Profile,
    pub body: String,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    pub images: Vec<Snapshot>,
    root_id: String,
    reply_to: Option<String>,
    mentions: BTreeSet<String>,
    #[serde(skip_serializing_if = "Vec::is_empty")]
    mention_spans: Vec<MentionSpan>,
    #[serde(skip)]
    seq: i64,
    created_at: i64,
    pub updated_at: i64,
    likes: i64,
    liked: bool,
}

pub(super) enum Edit {
    Like(bool),
    Body {
        body: String,
        images: Option<Vec<Snapshot>>,
        mentions: Option<Vec<String>>,
        mention_spans: Vec<MentionSpan>,
    },
    Delete,
}

fn validate_body(body: &str, images: &[Snapshot]) -> Result<()> {
    if body.trim().is_empty() && images.is_empty() {
        return Err(TopicError::invalid("评论不能为空。"));
    }
    Ok(())
}

const SELECT: &str = "SELECT c.*,
    (SELECT images FROM comment_images WHERE comment_id=c.id AND topic_id=c.topic_id) AS images,
    (SELECT count(*) FROM topic_comment_likes l WHERE l.comment_id=c.id) AS likes,
    EXISTS(SELECT 1 FROM topic_comment_likes l WHERE l.comment_id=c.id AND l.actor=?1) AS liked
    FROM topic_comments c";

impl Work<'_> {
    fn comment_row(&self, row: &Row<'_>) -> Result<Comment> {
        let stored: StoredMentions = serde_json::from_str(&row.get::<_, String>("mentions")?)
            .map_err(TopicError::storage)?;
        let (mentions, mention_spans) = match stored {
            StoredMentions::Ids(ids) => (ids, vec![]),
            StoredMentions::Positioned { ids, spans } => (ids, spans),
        };
        Ok(Comment {
            seq: row.get("seq")?,
            id: row.get("id")?,
            topic: row.get("topic_id")?,
            task: row.get("task")?,
            author: historical_profile(self.tx, &row.get::<_, String>("author")?)?,
            body: row.get("body")?,
            images: row
                .get::<_, Option<String>>("images")?
                .map(|raw| serde_json::from_str(&raw))
                .transpose()
                .map_err(TopicError::storage)?
                .unwrap_or_default(),
            root_id: row.get("root_id")?,
            reply_to: row.get("reply_to")?,
            mentions,
            mention_spans,
            created_at: row.get("created_at")?,
            updated_at: row.get("updated_at")?,
            likes: row.get("likes")?,
            liked: row.get("liked")?,
        })
    }

    pub(super) fn comment(&self, id: &str) -> Result<Comment> {
        let mut stmt = self.tx.prepare(&format!("{SELECT} WHERE c.id=?2"))?;
        let mut rows = stmt.query(params![self.actor, id])?;
        self.comment_row(rows.next()?.ok_or_else(forbidden)?)
    }

    pub(super) fn access_task(
        &self,
        topic: &str,
        task: &str,
        write: bool,
    ) -> Result<Option<Assignment>> {
        if self.kind == AccountKind::User {
            repository::authorize(
                self.tx,
                &self.actor,
                topic,
                if write {
                    TopicRole::Commenter
                } else {
                    TopicRole::Viewer
                },
            )?;
        }
        let mut stmt=self.tx.prepare(
            "SELECT id,task FROM topic_delegations WHERE topic_id=?1 AND state IN ('running','delivered')
             AND (?2 OR agent=?3 OR reviewer=?3)")?;
        let mut rows = stmt.query(params![topic, self.kind == AccountKind::User, self.actor])?;
        let mut doc = None;
        while let Some(row) = rows.next()? {
            if doc.is_none() {
                doc = Some(Document::load(self.tx, topic)?);
            }
            let Some(document) = &doc else {
                return Err(forbidden());
            };
            let root = document.task(&row.get::<_, String>(1)?)?;
            if document.group(root).iter().any(|t| t.id == task) {
                let a = Assignment::load(self.tx, &row.get::<_, String>(0)?)?;
                if self.kind == AccountKind::User || a.participates(self.tx, &self.actor)? {
                    return Ok(Some(a));
                }
            }
        }
        if self.kind == AccountKind::Agent && !self.discussion_member(topic, task, &self.actor)? {
            return Err(forbidden());
        }
        if let Some(doc) = doc {
            doc.task(task)?;
        } else {
            Document::load(self.tx, topic)?.task(task)?;
        }
        Ok(None)
    }

    pub(super) fn group_comments(
        &self,
        topic: &str,
        tasks: &[String],
        claim: bool,
    ) -> Result<Vec<Value>> {
        let mut stmt=self.tx.prepare(&format!(
            "{SELECT} WHERE c.topic_id=?2 AND c.task IN (SELECT value FROM json_each(?3)) ORDER BY c.seq"
        ))?;
        let mut rows = stmt.query(params![self.actor, topic, json!(tasks).to_string()])?;
        let mut comments = Vec::new();
        let mut budget = super::reading::BUDGET;
        while let Some(row) = rows.next()? {
            let mut comment = self.comment_row(row)?;
            if claim {
                let count = comment.body.chars().count();
                if budget == 0 || comments.len() == 20 {
                    break;
                }
                if count > budget {
                    comment.body = comment.body.chars().take(budget).collect();
                    let mut item = json!(comment);
                    item["partial"] = json!(true);
                    comments.push(item);
                    break;
                }
                budget -= count;
                self.record_read(&comment)?;
            }
            comments.push(json!(comment));
        }
        Ok(comments)
    }

    fn check_write(
        &self,
        a: Option<&Assignment>,
        id: Option<&str>,
        fence: Option<i64>,
    ) -> Result<()> {
        if (self.kind == AccountKind::Agent && a.is_some()) || id.is_some() || fence.is_some() {
            a.ok_or_else(forbidden)?.lease(id, fence)?;
        }
        Ok(())
    }

    pub fn post(&self, input: Post) -> Result<Comment> {
        let a = self.access_task(&input.topic, &input.task, true)?;
        self.check_write(a.as_ref(), input.assignment_id.as_deref(), input.fence)?;
        self.publish(
            (&input.topic, &input.task),
            (&input.body, &input.images),
            input.reply_to.as_deref(),
            (input.mentions, input.mention_spans),
            a.as_ref(),
            false,
        )
    }

    fn recipient(
        &self,
        topic: &str,
        task: &str,
        target: &str,
        a: Option<&Assignment>,
    ) -> Result<bool> {
        if let Some(a) = a {
            if a.participates(self.tx, target)? {
                return Ok(true);
            }
        }
        Ok(self.discussion_member(topic, task, target)?
            || can_read(self.tx, topic, target, TopicRole::Viewer)?)
    }

    fn encode_mentions(
        &self,
        topic: &str,
        task: &str,
        body: &str,
        a: Option<&Assignment>,
        targets: Vec<String>,
        mut spans: Vec<MentionSpan>,
    ) -> Result<String> {
        let mut ids = BTreeSet::new();
        for target in targets {
            if self.recipient(topic, task, &target, a)? || self.invite(topic, task, &target)? {
                ids.insert(target);
            }
        }
        spans.retain(|span| ids.contains(&span.id));
        if spans.is_empty() {
            return Ok(json!(StoredMentions::Ids(ids)).to_string());
        }
        spans.sort_by_key(|span| span.start);
        let content: Vec<_> = body.encode_utf16().collect();
        let mut end = 0;
        for span in &spans {
            let text: Vec<_> = span.text.encode_utf16().collect();
            if span.start < end
                || !span.text.starts_with('@')
                || !content
                    .get(span.start..)
                    .is_some_and(|tail| tail.starts_with(&text))
                || span.text[1..] != historical_profile(self.tx, &span.id)?.name
            {
                return Err(TopicError::invalid("提及位置或名称已变化，请重新选择。"));
            }
            end = span.start + text.len();
        }
        Ok(json!(StoredMentions::Positioned { ids, spans }).to_string())
    }

    pub fn publish(
        &self,
        (topic, task): (&str, &str),
        (body, images): (&str, &[Snapshot]),
        reply_to: Option<&str>,
        (mentions, spans): (Vec<String>, Vec<MentionSpan>),
        a: Option<&Assignment>,
        delivery: bool,
    ) -> Result<Comment> {
        validate_body(body, images)?;
        let id = Uuid::new_v4().to_string();
        let mut root_id = id.clone();
        let mut recipients = BTreeSet::new();
        if let Some(reply) = reply_to {
            let parent = self.comment(reply)?;
            if parent.topic != topic || parent.task != task {
                return Err(forbidden());
            }
            root_id = parent.root_id;
            if self.recipient(topic, task, &parent.author.id, a)? {
                recipients.insert(parent.author.id);
            }
        }
        let encoded = self.encode_mentions(topic, task, body, a, mentions, spans)?;
        let time = now();
        let assignment = a.map(|a| &a.id);
        self.tx.execute(
            "INSERT INTO topic_comments(id,topic_id,task,author,body,root_id,reply_to,mentions,created_at,updated_at,assignment_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9,?9,?10)",
            params![id,topic,task,self.actor,body,root_id,reply_to,encoded,time,assignment])?;
        if !images.is_empty() {
            self.save_comment_images(topic, &id, images, &[])?;
        }
        super::collab::touch(self.tx, topic)?;
        let comment = self.comment(&id)?;
        recipients.extend(comment.mentions.iter().cloned());
        self.notify_comment(&comment, a, recipients, delivery)?;
        Ok(comment)
    }

    fn notify_comment(
        &self,
        comment: &Comment,
        a: Option<&Assignment>,
        recipients: BTreeSet<String>,
        delivery: bool,
    ) -> Result<()> {
        let assignment = a.map(|a| &a.id);
        let Comment {
            topic,
            task,
            id,
            root_id,
            seq,
            ..
        } = comment;
        for target in recipients {
            if target == self.actor {
                continue;
            }
            let mentioned = comment.mentions.contains(&target);
            let kind = if delivery {
                "delivery"
            } else if mentioned {
                "mention"
            } else {
                "reply"
            };
            let whole_thread = mentioned;
            self.tx.execute(
                "INSERT INTO topic_inbox(recipient,topic_id,task,assignment_id,kind,created_at,comment_id,root_id,through_seq)
                 VALUES(?1,?2,?3,?4,?5,?6,?7,?8,?9)",
                params![target,topic,task,assignment,kind,comment.updated_at,id,whole_thread.then_some(root_id),seq])?;
        }
        Ok(())
    }

    pub fn edit(
        &self,
        id: &str,
        assignment: Option<&str>,
        fence: Option<i64>,
        edit: Edit,
    ) -> Result<Value> {
        let old = self.comment(id)?;
        let a = self.access_task(&old.topic, &old.task, true)?;
        self.check_write(a.as_ref(), assignment, fence)?;
        let edited = matches!(edit, Edit::Body { .. });
        let deleted = matches!(edit, Edit::Delete);
        match edit {
            Edit::Like(liked) => {
                if liked {
                    self.tx.execute("INSERT OR IGNORE INTO topic_comment_likes(topic_id,comment_id,actor) VALUES(?1,?2,?3)",
                        params![old.topic,id,self.actor])?;
                } else {
                    self.tx.execute(
                        "DELETE FROM topic_comment_likes WHERE comment_id=?1 AND actor=?2",
                        params![id, self.actor],
                    )?;
                }
            }
            _ if old.author.id != self.actor => return Err(forbidden()),
            Edit::Body {
                body,
                images,
                mentions,
                mention_spans,
            } => {
                validate_body(&body, images.as_deref().unwrap_or(&old.images))?;
                if let Some(images) = images {
                    self.save_comment_images(&old.topic, id, &images, &old.images)?;
                }
                let encoded = match mentions {
                    Some(targets) => self.encode_mentions(
                        &old.topic,
                        &old.task,
                        &body,
                        a.as_ref(),
                        targets,
                        mention_spans,
                    )?,
                    None => json!(old.mentions).to_string(),
                };
                self.tx.execute(
                    "UPDATE topic_comments SET body=?1,updated_at=?2,mentions=?3 WHERE id=?4",
                    params![body, now().max(old.updated_at + 1), encoded, id],
                )?;
            }
            Edit::Delete => {
                self.tx
                    .execute("DELETE FROM topic_comments WHERE id=?1 OR root_id=?1", [id])?;
            }
        }
        super::collab::touch(self.tx, &old.topic)?;
        if deleted {
            Ok(Value::Null)
        } else {
            let comment = self.comment(id)?;
            if edited {
                let added = comment
                    .mentions
                    .difference(&old.mentions)
                    .cloned()
                    .collect();
                self.notify_comment(&comment, a.as_ref(), added, false)?;
            }
            Ok(json!(comment))
        }
    }
}

impl Work<'_> {
    fn reminders(&self) -> Result<()> {
        let mut stmt = self.tx.prepare(
            "SELECT id FROM topic_delegations WHERE delegator=?1 AND
             (state='delivered' AND reviewer IS NOT NULL OR
              state IN ('pending','running','cancelling') AND updated_at<=?2)",
        )?;
        let ids = stmt.query_map(params![self.actor, now() - REMINDER_MS], |r| {
            r.get::<_, String>(0)
        })?;
        for id in ids {
            let a = Assignment::load(self.tx, &id?)?;
            if !self.visible(&a)? {
                continue;
            }
            let (kind, comment) = if a.state == "delivered" {
                if let Some(reviewer) = &a.reviewer {
                    if a.permitted_agent(self.tx, &reviewer.id)? {
                        continue;
                    }
                }
                let comment: String = self.tx.query_row(
                    "SELECT comment_id FROM delegation_events WHERE assignment_id=?1
                     AND state='delivered' ORDER BY seq DESC LIMIT 1",
                    [&a.id],
                    |r| r.get(0),
                )?;
                ("delivery", Some(comment))
            } else {
                ("timeout", None)
            };
            self.tx.execute(
                "INSERT INTO topic_inbox(recipient,topic_id,task,assignment_id,kind,created_at,comment_id)
                 SELECT ?1,?2,?3,?4,?5,?6,?7
                 WHERE NOT EXISTS(SELECT 1 FROM topic_inbox WHERE recipient=?1 AND assignment_id=?4
                    AND kind=?5 AND (comment_id=?7 OR (?7 IS NULL AND created_at>=?8)))",
                params![self.actor,a.topic,a.task,a.id,kind,now(),comment,a.updated_at])?;
        }
        Ok(())
    }

    pub fn inbox(
        &self,
        event_id: Option<i64>,
        after: Option<i64>,
        limit: Option<usize>,
        newest_first: Option<bool>,
    ) -> Result<Value> {
        if let Some(id) = event_id {
            if id <= 0 || after.is_some() || limit.is_some() || newest_first.is_some() {
                return Err(TopicError::invalid(
                    "eventId 须为正整数且不能与分页参数同用。",
                ));
            }
        }
        if self.kind == AccountKind::User {
            self.reminders()?;
        }
        self.inbox_page(event_id, after, limit, newest_first.unwrap_or(false), false)
            .map(Value::Array)
    }

    pub fn notify_inbox(&self, after: Option<i64>, limit: Option<usize>) -> Result<Vec<Value>> {
        if self.kind != AccountKind::Agent {
            return Err(forbidden());
        }
        self.inbox_page(None, after, limit, false, true)
    }

    fn inbox_page(
        &self,
        event_id: Option<i64>,
        after: Option<i64>,
        limit: Option<usize>,
        newest_first: bool,
        index_only: bool,
    ) -> Result<Vec<Value>> {
        let order = if newest_first { "DESC" } else { "ASC" };
        let mut stmt = self.tx.prepare(&format!(
            "SELECT id,topic_id,task,assignment_id,kind,created_at,comment_id,root_id,through_seq
             FROM topic_inbox i WHERE recipient=?1 AND acknowledged=0 AND id>?2 AND id<=?3
               AND (comment_id IS NULL OR EXISTS(SELECT 1 FROM topic_comments c
                    WHERE c.id=i.comment_id AND c.topic_id=i.topic_id))
             ORDER BY id {order}"
        ))?;
        let start = event_id.map(|id| id - 1).or(after).unwrap_or_default();
        let mut rows = stmt.query(params![self.actor, start, event_id.unwrap_or(i64::MAX)])?;
        let mut result = Vec::new();
        let limit = limit.unwrap_or(50).clamp(1, 200);
        while result.len() < limit {
            let Some(row) = rows.next()? else { break };
            let topic: String = row.get(1)?;
            let mut assignment: Option<String> = row.get(3)?;
            let task: String = row.get(2)?;
            let mut root_task = None;
            let kind: String = row.get(4)?;
            if self.kind == AccountKind::User {
                if !can_read(self.tx, &topic, &self.actor, TopicRole::Viewer)? {
                    continue;
                }
                if kind == "timeout" {
                    let a =
                        Assignment::load(self.tx, assignment.as_deref().ok_or_else(forbidden)?)?;
                    if !a.timed_out || a.updated_at > row.get::<_, i64>(5)? {
                        continue;
                    }
                }
            } else if matches!(kind.as_str(), "mention" | "reply") {
                match self.access_task(&topic, &task, false) {
                    Ok(Some(a)) => {
                        root_task = Some(a.task);
                        assignment = Some(a.id);
                    }
                    Ok(None) => assignment = None,
                    Err(e)
                        if matches!(
                            e.code,
                            "TOPIC_FORBIDDEN" | "TASK_NOT_FOUND" | "TOPIC_NOT_FOUND"
                        ) =>
                    {
                        continue
                    }
                    Err(e) => return Err(e),
                }
            } else {
                let Some(id) = &assignment else {
                    continue;
                };
                let a = match Assignment::load(self.tx, id) {
                    Err(e) if e.code == "TOPIC_FORBIDDEN" => continue,
                    other => other?,
                };
                if !self.visible(&a)? {
                    continue;
                }
                match kind.as_str() {
                    "pending" | "cancelling" if a.state == kind && self.actor == a.agent.id => {}
                    "delivery" if a.participates(self.tx, &self.actor)? => {}
                    _ => continue,
                }
            }
            let comment: Option<String> = row.get(6)?;
            if index_only || self.kind == AccountKind::Agent {
                let mut entry = json!({"id":row.get::<_,i64>(0)?, "kind":kind,
                    "assignmentId":assignment, "createdAt":row.get::<_,i64>(5)?});
                if index_only {
                    entry["conversationKey"] =
                        json!(format!("{topic}:{}", root_task.as_ref().unwrap_or(&task)));
                } else if let Some(root) = row.get::<_, Option<String>>(7)? {
                    entry["rootId"] = Value::String(root);
                }
                entry["topic"] = Value::String(topic);
                entry["task"] = Value::String(task);
                if let Some(id) = comment {
                    entry["commentId"] = Value::String(id);
                }
                result.push(entry);
                continue;
            }
            let mut comments = Vec::new();
            if let Some(id) = &comment {
                let root: Option<String> = row.get(7)?;
                let through: Option<i64> = row.get(8)?;
                let mut thread = self.tx.prepare(&format!(
                    "{SELECT}
                    WHERE c.topic_id=?2 AND (c.id=?3 OR c.root_id=?4 AND c.seq<=?5) ORDER BY c.seq"
                ))?;
                let mut thread_rows =
                    thread.query(params![self.actor, topic, id, root, through])?;
                while let Some(entry) = thread_rows.next()? {
                    comments.push(self.comment_row(entry)?);
                }
                if !comments.iter().any(|c| c.id == *id) {
                    continue;
                }
            }
            result.push(
                json!({"id":row.get::<_,i64>(0)?,"topic":topic,"task":row.get::<_,String>(2)?,
                "assignmentId":assignment,"kind":kind,"createdAt":row.get::<_,i64>(5)?,
                "commentId":comment,"rootId":row.get::<_,Option<String>>(7)?,"comments":comments}),
            );
        }
        Ok(result)
    }

    pub fn ack(&self, through: Option<i64>, event_id: Option<i64>) -> Result<Value> {
        let (start, end) = match (through, event_id) {
            (Some(end), None) if end >= 0 => (0, end),
            (None, Some(id)) if id > 0 => (id, id),
            _ => {
                return Err(TopicError::invalid(
                    "须指定 through 或正整数 eventId，不能同时指定。",
                ))
            }
        };
        self.tx.execute("UPDATE topic_inbox SET acknowledged=1 WHERE recipient=?1 AND id BETWEEN ?2 AND ?3 AND acknowledged=0",
            params![self.actor,start,end])?;
        Ok(Value::Null)
    }
}
