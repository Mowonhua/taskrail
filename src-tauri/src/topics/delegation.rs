use super::{
    accounts::{forbidden, historical_profile, profile},
    agents, repository,
    scope::{self, Document},
    AccountKind, Profile, Result, TopicError, TopicRole,
};
use rusqlite::{params, Row, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::time::{SystemTime, UNIX_EPOCH};
use uuid::Uuid;

pub(super) const REMINDER_MS: i64 = 300_000;

pub(super) struct Work<'a> {
    pub tx: &'a Transaction<'a>,
    pub actor: String,
    pub path: &'a std::path::Path,
    pub kind: AccountKind,
}

pub(super) fn now() -> i64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as i64
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Selection {
    pub from: usize,
    pub to: usize,
}

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Delegate {
    topic: String,
    task: String,
    agent: String,
    reviewer: Option<String>,
    expected_revision: u64,
    work_dir: Option<String>,
    include_history: Option<bool>,
    #[serde(default)]
    auto_complete: bool,
    #[serde(default)]
    context: Vec<Selection>,
    #[serde(default, skip_serializing_if = "Vec::is_empty")]
    visuals: Vec<super::visuals::Snapshot>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Assignment {
    pub id: String,
    pub topic: String,
    pub task: String,
    pub agent: Profile,
    pub delegator: Profile,
    pub reviewer: Option<Profile>,
    pub auto_complete: bool,
    pub include_history: bool,
    pub state: String,
    pub fence: i64,
    created_at: i64,
    pub updated_at: i64,
    pub timed_out: bool,
}

pub(super) enum Change {
    Claim,
    Decline(Option<String>),
    Heartbeat(i64),
    Deliver(i64, String),
    Resume(i64),
    Accept,
    Cancel,
    ConfirmStop(i64),
    ForceEnd,
    RestoreTodo,
}

fn stale() -> TopicError {
    TopicError::new("STALE_LEASE", "委托已变更，请刷新后再操作。")
}

pub(super) fn usable(tx: &Transaction<'_>, delegator: &str, agent: &str) -> Result<bool> {
    if !agents::rights(tx, delegator, agent)?.can_use {
        return Ok(false);
    }
    Ok(tx
        .prepare(
            "SELECT 1 FROM active_agent_connections
             WHERE agent_id=?1 AND state IN ('http','paired')",
        )?
        .exists([agent])?)
}

pub(super) fn can_read(
    tx: &Transaction<'_>,
    topic: &str,
    user: &str,
    minimum: TopicRole,
) -> Result<bool> {
    match repository::authorize(tx, user, topic, minimum) {
        Ok(_) => Ok(true),
        Err(e) if matches!(e.code, "TOPIC_FORBIDDEN" | "TOPIC_NOT_FOUND") => Ok(false),
        Err(e) => Err(e),
    }
}

impl Assignment {
    fn row(tx: &Transaction<'_>, r: &Row<'_>) -> Result<Self> {
        let state: String = r.get("state")?;
        let updated_at: i64 = r.get("updated_at")?;
        let timed_out = matches!(state.as_str(), "pending" | "running" | "cancelling")
            && now().saturating_sub(updated_at) >= REMINDER_MS;
        Ok(Self {
            id: r.get("id")?,
            topic: r.get("topic_id")?,
            task: r.get("task")?,
            agent: historical_profile(tx, &r.get::<_, String>("agent")?)?,
            delegator: profile(tx, &r.get::<_, String>("delegator")?)?,
            reviewer: r
                .get::<_, Option<String>>("reviewer")?
                .map(|id| historical_profile(tx, &id))
                .transpose()?,
            auto_complete: r.get("auto_complete")?,
            include_history: r.get("include_history")?,
            state,
            fence: r.get("fence")?,
            created_at: r.get("created_at")?,
            updated_at,
            timed_out,
        })
    }

    pub fn load(tx: &Transaction<'_>, id: &str) -> Result<Self> {
        let mut stmt = tx.prepare(
            "SELECT d.* FROM topic_delegations d JOIN topics t ON t.id=d.topic_id
             WHERE d.id=?1 AND t.deleted=0",
        )?;
        let mut rows = stmt.query([id])?;
        Self::row(tx, rows.next()?.ok_or_else(forbidden)?)
    }

    pub fn active(&self) -> bool {
        matches!(
            self.state.as_str(),
            "pending" | "running" | "delivered" | "cancelling"
        )
    }

    pub fn reviewer(&self, actor: &str) -> bool {
        self.reviewer.as_ref().is_some_and(|p| p.id == actor)
    }

    pub fn permitted_agent(&self, tx: &Transaction<'_>, actor: &str) -> Result<bool> {
        if self.agent.id != actor && !self.reviewer(actor) {
            return Ok(false);
        }
        Ok(usable(tx, &self.delegator.id, actor)?
            && can_read(tx, &self.topic, &self.delegator.id, TopicRole::Editor)?)
    }

    pub fn participates(&self, tx: &Transaction<'_>, actor: &str) -> Result<bool> {
        Ok(
            (matches!(self.state.as_str(), "running" | "delivered") && self.agent.id == actor
                || self.state == "delivered" && self.reviewer(actor))
                && self.permitted_agent(tx, actor)?,
        )
    }

    pub fn lease(&self, id: Option<&str>, fence: Option<i64>) -> Result<()> {
        if id != Some(self.id.as_str()) || fence != Some(self.fence) {
            return Err(stale());
        }
        Ok(())
    }

    fn event(&self, work: &Work<'_>, reason: Option<&str>, comment: Option<&str>) -> Result<()> {
        work.tx.execute(
            "INSERT INTO delegation_events(topic_id,assignment_id,actor,state,created_at,reason,comment_id)
             VALUES(?1,?2,?3,?4,?5,?6,?7)",
            params![self.topic,self.id,work.actor,self.state,self.updated_at,reason,comment])?;
        super::collab::touch(work.tx, &self.topic)
    }

    fn notify(&self, tx: &Transaction<'_>, recipient: &str, kind: &str) -> Result<()> {
        tx.execute(
            "INSERT INTO topic_inbox(recipient,topic_id,task,assignment_id,kind,created_at)
             VALUES(?1,?2,?3,?4,?5,?6)",
            params![
                recipient,
                self.topic,
                self.task,
                self.id,
                kind,
                self.updated_at
            ],
        )?;
        Ok(())
    }

    fn set_done(&self, work: &Work<'_>, done: bool) -> Result<()> {
        let mut doc = Document::load(work.tx, &self.topic)?;
        let root = doc.task(&self.task)?;
        let markers: Vec<_> = doc
            .group(root)
            .iter()
            .filter(|a| done || a.id == self.task)
            .map(|a| a.marker + 1)
            .collect();
        for mark in markers {
            doc.text[mark] = if done { b'x' } else { b' ' } as u16;
        }
        let mut summary = work.tx.query_row(
            "SELECT id,name,icon,archived,revision,0 FROM topics WHERE id=?1 AND deleted=0",
            [&self.topic],
            repository::summary,
        )?;
        summary.revision += 1;
        let text = String::from_utf16(&doc.text).map_err(TopicError::storage)?;
        let validated = super::anchors::validate(&text, &doc.anchors)?;
        super::archive::track(
            work.tx,
            &self.topic,
            &doc.anchors,
            &validated.archived,
            false,
        )?;
        work.tx.execute(
            "UPDATE topics SET text=?1,revision=?2 WHERE id=?3",
            params![text, summary.revision, self.topic],
        )?;
        repository::record(
            work.tx,
            &work.actor,
            &mut summary,
            if done { "accept" } else { "restore_todo" },
            None,
        )
    }
}

impl Work<'_> {
    pub fn delegate(&self, input: Delegate) -> Result<Assignment> {
        let tx = self.tx;
        let (summary, _) = repository::authorize(tx, &self.actor, &input.topic, TopicRole::Editor)?;
        if summary.revision != input.expected_revision {
            return Err(TopicError::new(
                "TOPIC_CONFLICT",
                "主题已更新，请重新选择委托范围。",
            ));
        }
        if summary.archived
            || input
                .reviewer
                .as_ref()
                .is_some_and(|id| id == &input.agent || input.auto_complete)
        {
            return Err(TopicError::invalid("请检查主题归档状态及验收设置。"));
        }
        for agent in std::iter::once(&input.agent).chain(input.reviewer.iter()) {
            if !usable(tx, &self.actor, agent)? {
                return Err(forbidden());
            }
        }
        let doc = Document::load(tx, &input.topic)?;
        let root = doc.task(&input.task)?;
        if doc.done(root) {
            return Err(TopicError::invalid("只能委托未完成待办。"));
        }
        scope::ensure_disjoint(tx, &input.topic, &doc, root)?;
        let mut context = Vec::new();
        let mut end = 0;
        for range in input.context {
            if range.from < end {
                return Err(TopicError::invalid("请按正文顺序提供互不重叠的区间。"));
            }
            context.push(doc.fragment(range.from, range.to)?);
            end = range.to;
        }
        let id = Uuid::new_v4().to_string();
        tx.execute(
            "INSERT INTO topic_delegations(id,topic_id,task,agent,delegator,reviewer,auto_complete,
                include_history,history_through,context,work_dir,state,created_at,updated_at)
             VALUES(?1,?2,?3,?4,?5,?6,?7,?8,0,?9,?10,'pending',?11,?11)",
            params![
                id,
                input.topic,
                input.task,
                input.agent,
                self.actor,
                input.reviewer,
                input.auto_complete,
                input.include_history.unwrap_or(true),
                json!(context).to_string(),
                input.work_dir,
                now()
            ],
        )?;
        super::visuals::bind(tx, &id, &input.topic, &input.visuals)?;
        let assignment = Assignment::load(tx, &id)?;
        assignment.event(self, None, None)?;
        assignment.notify(tx, &assignment.agent.id, "pending")?;
        Ok(assignment)
    }

    pub fn visible(&self, a: &Assignment) -> Result<bool> {
        match self.kind {
            AccountKind::User => can_read(self.tx, &a.topic, &self.actor, TopicRole::Viewer),
            AccountKind::Agent => Ok((self.actor == a.agent.id
                || a.state == "delivered"
                || a.state == "completed")
                && a.permitted_agent(self.tx, &self.actor)?),
        }
    }

    pub fn assignments(&self, topic: Option<&str>, after: Option<i64>) -> Result<Vec<Assignment>> {
        let mut stmt=self.tx.prepare(
            "SELECT d.* FROM topic_delegations d JOIN topics t ON t.id=d.topic_id
             LEFT JOIN topic_members m ON m.topic_id=t.id AND m.account_id=?1
             WHERE t.deleted=0 AND (t.owner_id=?1 OR m.account_id=?1 OR d.agent=?1 OR d.reviewer=?1)
             AND (?2 IS NULL OR d.topic_id=?2) AND d.updated_at>=?3 ORDER BY d.updated_at DESC,d.rowid DESC")?;
        let mut rows = stmt.query(params![self.actor, topic, after.unwrap_or(0)])?;
        let mut result = Vec::new();
        while let Some(row) = rows.next()? {
            let a = Assignment::row(self.tx, row)?;
            if self.visible(&a)? {
                result.push(a);
            }
        }
        Ok(result)
    }

    pub fn detail(&self, id: &str, claim: bool, image: Option<usize>) -> Result<Value> {
        let a = Assignment::load(self.tx, id)?;
        if !self.visible(&a)? {
            return Err(forbidden());
        }
        let mut events = Vec::new();
        let mut stmt = self.tx.prepare(
            "SELECT state,actor,created_at,reason,comment_id FROM delegation_events
             WHERE assignment_id=?1 ORDER BY seq",
        )?;
        let mut rows = stmt.query([id])?;
        while let Some(row) = rows.next()? {
            events.push(json!({
                "state": row.get::<_, String>(0)?,
                "actor": historical_profile(self.tx, &row.get::<_, String>(1)?)?,
                "createdAt": row.get::<_, i64>(2)?,
                "reason": row.get::<_, Option<String>>(3)?,
                "commentId": row.get::<_, Option<String>>(4)?
            }));
        }
        let mut text = None;
        let mut tasks = Vec::new();
        let mut comments = Vec::new();
        let mut discussion = Value::Null;
        let mut context = Vec::<String>::new();
        let mut work_dir = None;
        if self.kind == AccountKind::User || a.participates(self.tx, &self.actor)? {
            let (raw, path): (String, Option<String>) = self.tx.query_row(
                "SELECT context,work_dir FROM topic_delegations WHERE id=?1",
                [id],
                |r| Ok((r.get(0)?, r.get(1)?)),
            )?;
            context = serde_json::from_str(&raw).map_err(TopicError::storage)?;
            if self.actor == a.agent.id
                || self.actor == a.delegator.id
                || can_read(self.tx, &a.topic, &self.actor, TopicRole::Owner)?
            {
                work_dir = path;
            }
            if a.active() {
                let doc = Document::load(self.tx, &a.topic)?;
                let root = doc.task(&a.task)?;
                text = Some(doc.fragment(root.from, root.to)?);
                tasks = doc.group(root).iter().map(|t| t.id.clone()).collect();
                if self.kind == AccountKind::User {
                    comments = self.group_comments(&a.topic, &tasks, false)?;
                } else {
                    if claim && a.include_history {
                        comments = self.group_comments(&a.topic, &tasks, true)?;
                    }
                    discussion = self.discussion_summary(&a.task)?;
                }
            }
        }
        let mut detail = json!({
            "assignment": a, "events": events, "text": text, "tasks": tasks,
            "context": context, "workDir": work_dir
        });
        if self.kind == AccountKind::User || claim {
            detail["comments"] = Value::Array(comments);
        }
        if !discussion.is_null() {
            detail["discussion"] = discussion;
        }
        if self.kind == AccountKind::Agent && detail["text"].is_string() {
            let mut budget = super::visuals::ImageBudget::new();
            super::visuals::attach(self.tx, self.path, &a, &mut detail, image, &mut budget)?;
            if claim {
                self.attach_comment_images(&mut detail, "comments", None, &mut budget)?;
            }
        } else if image.is_some() {
            return Err(forbidden());
        }
        Ok(detail)
    }
}

impl Work<'_> {
    pub fn change(&self, id: &str, action: Change) -> Result<Value> {
        use Change::*;
        let tx = self.tx;
        let mut a = Assignment::load(tx, id)?;
        if !self.visible(&a)? {
            return Err(forbidden());
        }
        let executor = self.kind == AccountKind::Agent && self.actor == a.agent.id;
        let manager = self.kind == AccountKind::User
            && (self.actor == a.delegator.id
                && can_read(tx, &a.topic, &self.actor, TopicRole::Editor)?
                || can_read(tx, &a.topic, &self.actor, TopicRole::Owner)?);
        match &action {
            Claim | Decline(_) if executor => {}
            Heartbeat(f) | Deliver(f, _) | Resume(f) | ConfirmStop(f) if executor => {
                a.lease(Some(id), Some(*f))?
            }
            Accept
                if manager
                    || (self.kind == AccountKind::Agent
                        && a.reviewer(&self.actor)
                        && !executor) => {}
            Cancel | ForceEnd | RestoreTodo if manager => {}
            _ => return Err(forbidden()),
        }
        let mut reason = None;
        let mut comment = None;
        let claim = matches!(action, Claim);
        let heartbeat = matches!(action, Heartbeat(_));
        let next = match (a.state.as_str(), action) {
            ("pending", Claim) | ("delivered", Resume(_)) => {
                a.fence += 1;
                "running"
            }
            ("pending", Decline(message)) => {
                reason = message;
                "declined"
            }
            ("running", Heartbeat(_)) => "running",
            ("running", Deliver(_, body)) => {
                let mut mentions = Vec::new();
                if !a.auto_complete {
                    let mut target = &a.delegator.id;
                    if let Some(reviewer) = &a.reviewer {
                        if usable(tx, &a.delegator.id, &reviewer.id)? {
                            target = &reviewer.id;
                        }
                    }
                    mentions.push(target.clone());
                }
                a.state = "delivered".into();
                comment = Some(
                    self.publish(
                        (&a.topic, &a.task),
                        (&body, &[]),
                        None,
                        (mentions, vec![]),
                        Some(&a),
                        true,
                    )?
                    .id,
                );
                if a.auto_complete {
                    "completed"
                } else {
                    "delivered"
                }
            }
            ("delivered", Accept) => "completed",
            ("pending", Cancel) | ("cancelling", ConfirmStop(_)) => "cancelled",
            ("running" | "delivered", Cancel) => "cancelling",
            ("cancelling", ForceEnd) => {
                reason = Some("未确认停止".to_owned());
                "force_ended"
            }
            (_, RestoreTodo) if a.active() => "restored",
            _ => return Err(stale()),
        };
        if next == "completed" || next == "restored" {
            a.set_done(self, next == "completed")?;
        }
        a.state = next.into();
        a.updated_at = now();
        a.timed_out = false;
        tx.execute(
            "UPDATE topic_delegations SET state=?1,updated_at=?2,fence=?3,
                history_through=CASE WHEN ?5 THEN (SELECT coalesce(max(seq),0) FROM topic_comments)
                                     ELSE history_through END WHERE id=?4",
            params![a.state, a.updated_at, a.fence, id, claim],
        )?;
        if claim {
            self.join_assignment(&a, &a.agent.id)?;
        }
        if next == "delivered" {
            if let Some(p) = &a.reviewer {
                self.join_assignment(&a, &p.id)?;
            }
        }
        if !heartbeat {
            a.event(self, reason.as_deref(), comment.as_deref())?;
            match next {
                "cancelling" => a.notify(tx, &a.agent.id, next)?,
                "declined" | "cancelled" | "completed" if self.actor != a.delegator.id => {
                    a.notify(tx, &a.delegator.id, next)?
                }
                _ => {}
            }
        }
        if claim {
            self.detail(id, true, None)
        } else {
            Ok(json!(a))
        }
    }

    pub fn activity(&self, topic: &str) -> Result<Value> {
        repository::authorize(self.tx, &self.actor, topic, TopicRole::Viewer)?;
        let mut stmt = self
            .tx
            .prepare("SELECT task,count(*) FROM topic_comments WHERE topic_id=?1 GROUP BY task")?;
        let counts = stmt
            .query_map([topic], |r| {
                Ok((r.get::<_, String>(0)?, r.get::<_, i64>(1)?))
            })?
            .collect::<rusqlite::Result<std::collections::HashMap<_, _>>>()?;
        let mut active = std::collections::HashMap::new();
        let mut stmt = self.tx.prepare(
            "SELECT * FROM topic_delegations WHERE topic_id=?1
             AND state IN ('pending','running','delivered','cancelling')",
        )?;
        let mut rows = stmt.query([topic])?;
        while let Some(row) = rows.next()? {
            let a = Assignment::row(self.tx, row)?;
            active.insert(a.task.clone(), a);
        }
        let doc = Document::load(self.tx, topic)?;
        let tasks = doc
            .anchors
            .iter()
            .map(|task| {
                json!({
                    "task": task.id,
                    "commentCount": counts.get(&task.id).copied().unwrap_or_default(),
                    "assignment": active.get(&task.id)
                })
            })
            .collect();
        Ok(Value::Array(tasks))
    }
}
