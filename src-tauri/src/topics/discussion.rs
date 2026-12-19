use super::{
    accounts::{forbidden, profile_row},
    delegation::{can_read, usable, Assignment, Work},
    repository::authorize,
    scope::Document,
    AccountKind, Profile, Result, TopicError, TopicRole,
};
use rusqlite::params;
use serde_json::{json, Value};

impl Work<'_> {
    pub(super) fn discussion_member(&self, topic: &str, task: &str, agent: &str) -> Result<bool> {
        let mut stmt = self.tx.prepare(
            "SELECT inviter FROM discussion_agents WHERE topic_id=?1 AND task=?2 AND agent=?3",
        )?;
        let mut rows = stmt.query(params![topic, task, agent])?;
        while let Some(row) = rows.next()? {
            let user: String = row.get(0)?;
            if can_read(self.tx, topic, &user, TopicRole::Editor)? && usable(self.tx, &user, agent)?
            {
                return Ok(true);
            }
        }
        Ok(false)
    }

    fn grant_discussion(&self, topic: &str, task: &str, agent: &str, inviter: &str) -> Result<()> {
        self.tx.execute("INSERT OR IGNORE INTO discussion_agents(topic_id,task,agent,inviter) VALUES(?1,?2,?3,?4)",params![topic,task,agent,inviter])?;
        Ok(())
    }

    pub(super) fn join_assignment(&self, a: &Assignment, agent: &str) -> Result<()> {
        if a.permitted_agent(self.tx, agent)? {
            let doc = Document::load(self.tx, &a.topic)?;
            for task in doc.group(doc.task(&a.task)?) {
                self.grant_discussion(&a.topic, &task.id, agent, &a.delegator.id)?;
            }
        }
        Ok(())
    }

    pub(super) fn invite(&self, topic: &str, task: &str, target: &str) -> Result<bool> {
        if self.kind == AccountKind::User
            && usable(self.tx, &self.actor, target)?
            && can_read(self.tx, topic, &self.actor, TopicRole::Editor)?
        {
            self.grant_discussion(topic, task, target, &self.actor)?;
            return Ok(true);
        }
        Ok(false)
    }

    fn participants(
        &self,
        topic: &str,
        task: &str,
        a: Option<&Assignment>,
    ) -> Result<Vec<Profile>> {
        let mut stmt = self.tx.prepare(
            "SELECT DISTINCT a.id,a.kind,a.name,a.avatar FROM discussion_agents d
            JOIN accounts a ON a.id=d.agent WHERE d.topic_id=?1 AND d.task=?2 ORDER BY a.name,a.id",
        )?;
        let mut agents = Vec::new();
        for p in stmt.query_map(params![topic, task], profile_row)? {
            let p = p?;
            if self.discussion_member(topic, task, &p.id)? {
                agents.push(p);
            }
        }
        if let Some(a) = a {
            for p in std::iter::once(&a.agent).chain(a.reviewer.iter()) {
                if !agents.iter().any(|other| other.id == p.id) && a.participates(self.tx, &p.id)? {
                    agents.push(super::accounts::profile(self.tx, &p.id)?);
                }
            }
        }
        Ok(agents)
    }

    pub(super) fn discussion_agents(&self, topic: &str, task: &str) -> Result<Value> {
        if self.kind != AccountKind::User {
            return Err(forbidden());
        }
        let a = self.access_task(topic, task, false)?;
        let participants = self.participants(topic, task, a.as_ref())?;
        let mut active = Vec::new();
        if let Some(a) = a {
            for p in &participants {
                if a.participates(self.tx, &p.id)? {
                    active.push(&p.id);
                }
            }
        }
        let mut candidates = Vec::new();
        if can_read(self.tx, topic, &self.actor, TopicRole::Editor)? {
            let mut stmt = self.tx.prepare("SELECT a.id,a.kind,a.name,a.avatar FROM accounts a JOIN agent_grants g ON g.agent_id=a.id
                WHERE g.user_id=?1 AND g.can_use=1 AND EXISTS(SELECT 1 FROM active_agent_connections c
                WHERE c.agent_id=a.id AND c.state IN ('http','paired')) ORDER BY a.name,a.id")?;
            for p in stmt.query_map([&self.actor], profile_row)? {
                let p = p?;
                if !participants.iter().any(|other| other.id == p.id) {
                    candidates.push(p);
                }
            }
        }
        Ok(json!({"participants":participants,"active":active,"candidates":candidates}))
    }

    pub(super) fn remove_discussion_agent(
        &self,
        topic: &str,
        task: &str,
        agent: &str,
    ) -> Result<Value> {
        if self.kind != AccountKind::User {
            return Err(forbidden());
        }
        authorize(self.tx, &self.actor, topic, TopicRole::Editor)?;
        if let Some(a) = self.access_task(topic, task, true)? {
            if a.participates(self.tx, agent)? {
                return Err(TopicError::invalid("请先结束该 Agent 的委托。"));
            }
        }
        let removed = self.tx.execute(
            "DELETE FROM discussion_agents WHERE topic_id=?1 AND task=?2 AND agent=?3",
            params![topic, task, agent],
        )?;
        if removed == 0 {
            return Err(forbidden());
        }
        self.tx.execute("DELETE FROM topic_inbox WHERE topic_id=?1 AND task=?2 AND recipient=?3 AND kind IN ('mention','reply')",params![topic,task,agent])?;
        super::collab::touch(self.tx, topic)?;
        Ok(Value::Null)
    }

    pub(super) fn task_detail(&self, topic: &str, task: &str) -> Result<Value> {
        if self.kind != AccountKind::Agent {
            return Err(forbidden());
        }
        let a = self.access_task(topic, task, false)?;
        let doc = Document::load(self.tx, topic)?;
        let root = doc.task(task)?;
        let tasks: Vec<_> = doc.group(root).iter().map(|t| &t.id).collect();
        let mut people = self.participants(topic, task, a.as_ref())?;
        let mut stmt = self.tx.prepare(
            "SELECT a.id,a.kind,a.name,a.avatar FROM accounts a
            WHERE a.id=(SELECT owner_id FROM topics WHERE id=?1)
            OR a.id IN (SELECT account_id FROM topic_members WHERE topic_id=?1)",
        )?;
        for p in stmt.query_map([topic], profile_row)? {
            people.push(p?);
        }
        Ok(
            json!({"text":super::visuals::agent_text(&doc.fragment(root.from,root.to)?),"tasks":tasks,"participants":people,
            "discussion":self.discussion_summary(task)?}),
        )
    }
}
