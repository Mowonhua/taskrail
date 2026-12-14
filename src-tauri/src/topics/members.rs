use super::{
    accounts::{forbidden, profile_row},
    repository::authorize,
    Profile, Result, TopicAccess, TopicError,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, PartialEq, Eq, PartialOrd, Ord, Deserialize, Serialize)]
#[serde(rename_all = "lowercase")]
pub enum TopicRole {
    Viewer,
    Commenter,
    Editor,
    Owner,
}

impl TopicRole {
    pub(super) fn parse(value: Option<&str>) -> Result<Self> {
        match value {
            Some("viewer") => Ok(Self::Viewer),
            Some("commenter") => Ok(Self::Commenter),
            Some("editor") => Ok(Self::Editor),
            Some("owner") => Ok(Self::Owner),
            _ => Err(forbidden()),
        }
    }

    pub fn require(self, minimum: Self) -> Result<()> {
        if self < minimum {
            return Err(forbidden());
        }
        Ok(())
    }
}

#[derive(Debug, Serialize)]
pub struct Member {
    pub profile: Profile,
    pub role: TopicRole,
}

pub(super) fn require_user(tx: &Transaction<'_>, id: &str) -> Result<()> {
    let user: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND kind='user')",
        [id],
        |row| row.get(0),
    )?;
    if !user {
        return Err(TopicError::new("USER_NOT_FOUND", "用户不存在。"));
    }
    Ok(())
}

impl TopicAccess<'_> {
    pub fn find_user(&self, name: &str) -> Result<Option<Profile>> {
        self.read_user(|tx, _| {
            Ok(tx
                .query_row(
                    "SELECT id,kind,name,avatar FROM accounts WHERE name=?1 AND kind='user'",
                    [name.trim()],
                    profile_row,
                )
                .optional()?)
        })
    }

    pub fn role(&self, topic: &str) -> Result<TopicRole> {
        self.read_user(|tx, actor| Ok(authorize(tx, actor, topic, TopicRole::Viewer)?.1))
    }

    pub fn member_candidates(&self, topic: &str) -> Result<Vec<Profile>> {
        self.read_user(|tx, actor| {
            authorize(tx, actor, topic, TopicRole::Owner)?;
            let mut statement = tx.prepare(
                "SELECT id,kind,name,avatar FROM accounts a
                 WHERE kind='user' AND id<>?2 AND NOT EXISTS (
                    SELECT 1 FROM topic_members WHERE topic_id=?1 AND account_id=a.id
                 ) ORDER BY name COLLATE NOCASE, id",
            )?;
            let rows = statement.query_map(params![topic, actor], profile_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn members(&self, topic: &str) -> Result<Vec<Member>> {
        self.read_user(|tx, actor| {
            authorize(tx, actor, topic, TopicRole::Viewer)?;
            let mut statement = tx.prepare(
                "SELECT a.id,a.kind,a.name,a.avatar,'owner'
                 FROM topics t JOIN accounts a ON a.id=t.owner_id WHERE t.id=?1
                 UNION ALL
                 SELECT a.id,a.kind,a.name,a.avatar,m.role
                 FROM topic_members m JOIN accounts a ON a.id=m.account_id WHERE m.topic_id=?1",
            )?;
            let mut rows = statement.query([topic])?;
            let mut members = Vec::new();
            while let Some(row) = rows.next()? {
                let role: String = row.get(4)?;
                members.push(Member {
                    profile: profile_row(row)?,
                    role: TopicRole::parse(Some(&role))?,
                });
            }
            Ok(members)
        })
    }

    pub fn set_member(&self, topic: &str, account: &str, role: Option<TopicRole>) -> Result<()> {
        self.write_user(|tx, actor| {
            authorize(tx, actor, topic, TopicRole::Owner)?;
            if actor == account {
                return Err(forbidden());
            }
            require_user(tx, account)?;
            super::collab::touch(tx, topic)?;
            let role = match role {
                Some(TopicRole::Owner) => return Err(forbidden()),
                Some(TopicRole::Editor) => "editor",
                Some(TopicRole::Commenter) => "commenter",
                Some(TopicRole::Viewer) => "viewer",
                None => {
                    tx.execute(
                        "DELETE FROM topic_members WHERE topic_id=?1 AND account_id=?2",
                        params![topic, account],
                    )?;
                    return Ok(());
                }
            };
            tx.execute(
                "INSERT INTO topic_members(topic_id,account_id,role,grant_id)
                 VALUES (?1,?2,?3,lower(hex(randomblob(16))))
                 ON CONFLICT(topic_id,account_id) DO UPDATE
                 SET role=excluded.role, grant_id=excluded.grant_id
                 WHERE topic_members.role<>excluded.role",
                params![topic, account, role],
            )?;
            Ok(())
        })?;
        if role.is_none() {
            self.repo.collab.forget(topic, account);
        }
        Ok(())
    }
}
