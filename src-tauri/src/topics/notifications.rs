use super::{
    accounts::{forbidden, profile, token_hash},
    validate_id, AccountKind, Profile, Result, TopicAccess, TopicError, TopicRepository,
};
use rusqlite::{params, Transaction};
use serde_json::{json, Value};

impl TopicRepository {
    pub(super) fn write_work<T>(
        &self,
        op: impl FnOnce(&Transaction<'_>) -> Result<T>,
    ) -> Result<T> {
        #[cfg(target_os = "android")]
        {
            self.write(op)
        }

        #[cfg(not(target_os = "android"))]
        {
            let mut recipients = Vec::new();
            let result = self.write(|tx| {
                let before: i64 =
                    tx.query_row("SELECT coalesce(max(id),0) FROM topic_inbox", [], |row| {
                        row.get(0)
                    })?;
                let result = op(tx)?;
                if self.inbox_events.receiver_count() > 0 {
                    // 强制按新增行的主键范围读取，避免 DISTINCT 扫描整个收件人索引。
                    let mut stmt = tx.prepare(
                        "SELECT DISTINCT recipient FROM topic_inbox NOT INDEXED WHERE id>?1",
                    )?;
                    recipients = stmt
                        .query_map([before], |row| row.get(0))?
                        .collect::<rusqlite::Result<_>>()?;
                }
                Ok(result)
            })?;
            for recipient in recipients {
                let _ = self.inbox_events.send(recipient);
            }
            Ok(result)
        }
    }
}

impl TopicAccess<'_> {
    pub(super) fn agent_id(&self, tx: &Transaction<'_>) -> Result<String> {
        match self.identity(tx)? {
            (actor, AccountKind::Agent) => Ok(actor),
            _ => Err(forbidden()),
        }
    }

    pub(super) fn notify_status(&self, status: &str, challenge: Option<&str>) -> Result<Value> {
        self.repo.write(|tx| {
            let agent = self.agent_id(tx)?;
            match (status, challenge) {
                ("active" | "error", None) => {
                    // 连通性和验证结果独立，恢复连接不能代替验证码确认。
                    tx.execute(
                        "INSERT INTO agent_notifications(agent_id,status,failed,last_seen)
                         VALUES (?1,'pending',?2,unixepoch())
                         ON CONFLICT(agent_id) DO UPDATE SET
                         failed=excluded.failed,last_seen=excluded.last_seen",
                        params![agent, status == "error"],
                    )?;
                }
                ("verifying", Some(_)) | ("authorization" | "unsupported", None) => {
                    if let Some(code) = challenge {
                        validate_id(code)?;
                    }
                    tx.execute(
                        "INSERT INTO agent_notifications
                         (agent_id,status,last_seen,challenge_hash,challenge_expires)
                         VALUES (?1,?2,unixepoch(),?3,CASE WHEN ?3 IS NOT NULL THEN unixepoch()+600 END)
                         ON CONFLICT(agent_id) DO UPDATE SET
                         status=excluded.status,failed=0,last_seen=excluded.last_seen,
                         challenge_hash=excluded.challenge_hash,challenge_expires=excluded.challenge_expires",
                        params![agent, status, challenge.map(token_hash)],
                    )?;
                }
                _ => return Err(TopicError::invalid("通知状态或验证码格式无效。")),
            }
            let current: String = tx.query_row(
                "SELECT status FROM agent_notification_status WHERE agent_id=?1",
                [agent],
                |row| row.get(0),
            )?;
            Ok(json!({"notificationStatus":current}))
        })
    }

    pub(super) fn notify_confirm(&self, code: &str) -> Result<Profile> {
        self.repo.write(|tx| {
            let agent = self.agent_id(tx)?;
            validate_id(code)?;
            let updated = tx.execute(
                "UPDATE agent_notifications SET status='verified',failed=0,last_seen=unixepoch(),
                 challenge_hash=NULL,challenge_expires=NULL
                 WHERE agent_id=?1 AND status='verifying'
                   AND challenge_hash=?2 AND challenge_expires>unixepoch()",
                params![agent, token_hash(code)],
            )?;
            if updated != 1 {
                return Err(TopicError::invalid("通知验证码无效或已过期。"));
            }
            profile(tx, &agent)
        })
    }
}
