use super::{forbidden, security::require_managed_user, Result, TopicAccess, TopicError};
use crate::topics::{collab, repository};
use rusqlite::{params, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::collections::BTreeMap;

#[derive(Serialize, Deserialize)]
#[serde(tag = "action", rename_all = "camelCase", deny_unknown_fields)]
pub(in crate::topics) enum Choice {
    Delete,
    Transfer { account: String },
}

pub(in crate::topics) type Choices = BTreeMap<String, Choice>;

#[derive(Serialize)]
struct Member {
    id: String,
    name: String,
    disabled: bool,
    grant: String,
}

#[derive(Serialize)]
struct OwnedTopic {
    id: String,
    name: String,
    revision: u64,
    members: Vec<Member>,
}

#[derive(Serialize)]
pub(in crate::topics) struct Preview {
    version: String,
    topics: Vec<OwnedTopic>,
}

fn preview(tx: &Transaction<'_>, actor: &str) -> Result<Preview> {
    let mut stmt = tx.prepare(
        "SELECT t.id,t.name,t.revision,a.id,a.name,coalesce(s.disabled,0),m.grant_id
         FROM topics t LEFT JOIN topic_members m ON m.topic_id=t.id
         LEFT JOIN accounts a ON a.id=m.account_id
         LEFT JOIN account_security s ON s.account_id=a.id
         WHERE t.owner_id=?1 AND t.deleted=0 ORDER BY t.id,m.account_id",
    )?;
    let mut rows = stmt.query([actor])?;
    let mut topics = Vec::<OwnedTopic>::new();
    while let Some(row) = rows.next()? {
        let id: String = row.get(0)?;
        if topics.last().is_none_or(|topic| topic.id != id) {
            topics.push(OwnedTopic {
                id,
                name: row.get(1)?,
                revision: row.get(2)?,
                members: Vec::new(),
            });
        }
        if let Some(id) = row.get(3)? {
            topics.last_mut().unwrap().members.push(Member {
                id,
                name: row.get(4)?,
                disabled: row.get(5)?,
                grant: row.get(6)?,
            });
        }
    }
    let snapshot = serde_json::to_vec(&(actor, &topics)).map_err(TopicError::storage)?;
    let version = format!("{:x}", Sha256::digest(snapshot));
    Ok(Preview { version, topics })
}

impl TopicAccess<'_> {
    pub(in crate::topics) fn account_closure(&self) -> Result<Preview> {
        self.read_user(|tx, actor| {
            self.session_hash().ok_or_else(forbidden)?;
            require_managed_user(tx, actor)?;
            preview(tx, actor)
        })
    }
}

pub(super) fn apply(
    tx: &Transaction<'_>,
    actor: &str,
    version: &str,
    mut choices: Choices,
) -> Result<()> {
    let current = preview(tx, actor)?;
    if current.version != version {
        return Err(TopicError::invalid(
            "主题或成员已变化，请重新打开注销窗口核对。",
        ));
    }
    let invalid = || TopicError::invalid("请为每个共享主题选择删除或移交给可用成员。");
    for topic in current.topics {
        let choice = if topic.members.is_empty() {
            Choice::Delete
        } else {
            choices.remove(&topic.id).ok_or_else(invalid)?
        };
        match choice {
            Choice::Delete => repository::delete_topic(tx, actor, &topic.id, topic.revision)?,
            Choice::Transfer { account } => {
                if !topic.members.iter().any(|m| m.id == account && !m.disabled) {
                    return Err(invalid());
                }
                tx.execute(
                    "DELETE FROM topic_members WHERE topic_id=?1 AND account_id=?2",
                    params![topic.id, account],
                )?;
                tx.execute(
                    "UPDATE topics SET owner_id=?2 WHERE id=?1",
                    params![topic.id, account],
                )?;
                collab::touch(tx, &topic.id)?;
            }
        }
    }
    if !choices.is_empty() {
        return Err(invalid());
    }
    Ok(())
}
