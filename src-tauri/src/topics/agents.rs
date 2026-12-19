use super::{
    accounts::{forbidden, insert_account, profile, profile_row, set_profile, sign_in},
    members::require_user,
    AccountKind, Profile, Result, SignedIn, TopicAccess, TopicError,
};
use rusqlite::{params, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};

#[derive(Clone, Copy, Debug, Default, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct AgentRights {
    pub can_manage: bool,
    pub can_use: bool,
}

#[derive(Debug, Serialize)]
pub struct AgentGrant {
    pub profile: Profile,
    pub rights: AgentRights,
    #[serde(rename = "hasValidCredential", skip_serializing_if = "Option::is_none")]
    pub has_valid_credential: Option<bool>,
    #[serde(rename = "notificationStatus", skip_serializing_if = "Option::is_none")]
    pub notification_status: Option<String>,
}

fn grant_row(row: &Row<'_>) -> rusqlite::Result<AgentGrant> {
    Ok(AgentGrant {
        profile: profile_row(row)?,
        rights: AgentRights {
            can_manage: row.get(4)?,
            can_use: row.get(5)?,
        },
        has_valid_credential: row.get(6)?,
        notification_status: row.get(7)?,
    })
}

pub(super) fn rights(tx: &Transaction<'_>, user: &str, agent: &str) -> Result<AgentRights> {
    Ok(tx
        .query_row(
            "SELECT can_manage,can_use FROM agent_grants WHERE user_id=?1 AND agent_id=?2",
            params![user, agent],
            |row| {
                Ok(AgentRights {
                    can_manage: row.get(0)?,
                    can_use: row.get(1)?,
                })
            },
        )
        .optional()?
        .unwrap_or_default())
}

pub(super) fn require_manager(tx: &Transaction<'_>, user: &str, agent: &str) -> Result<()> {
    if !rights(tx, user, agent)?.can_manage {
        return Err(forbidden());
    }
    Ok(())
}

fn provision(
    tx: &Transaction<'_>,
    actor: &str,
    name: &str,
    avatar: Option<&str>,
) -> Result<String> {
    let id = insert_account(tx, AccountKind::Agent, name, avatar)?;
    tx.execute(
        "INSERT INTO agent_grants(agent_id,user_id,can_manage,can_use) VALUES (?1,?2,1,1)",
        params![id, actor],
    )?;
    Ok(id)
}

pub(super) fn revoke_credentials(tx: &Transaction<'_>, agent: &str) -> Result<()> {
    tx.execute("DELETE FROM agent_notifications WHERE agent_id=?1", [agent])?;
    tx.execute("DELETE FROM agent_bindings WHERE agent_id=?1", [agent])?;
    tx.execute("DELETE FROM account_tokens WHERE account_id=?1", [agent])?;
    Ok(())
}

impl TopicAccess<'_> {
    pub fn create_agent(&self, name: &str, avatar: Option<&str>) -> Result<SignedIn> {
        self.write_user(|tx, actor| {
            let id = provision(tx, actor, name, avatar)?;
            sign_in(tx, &id)
        })
    }

    pub(super) fn provision_agent(&self, name: &str, avatar: Option<&str>) -> Result<Profile> {
        self.write_user(|tx, actor| {
            let id = provision(tx, actor, name, avatar)?;
            profile(tx, &id)
        })
    }

    pub fn agents(&self) -> Result<Vec<AgentGrant>> {
        self.read_user(|tx, actor| {
            let mut stmt = tx.prepare(
                "SELECT a.id,a.kind,a.name,a.avatar,g.can_manage,g.can_use,
                        EXISTS(SELECT 1 FROM active_agent_connections c
                               WHERE c.agent_id=a.id AND c.state IN ('http','paired')),
                        coalesce(n.status,'pending')
                 FROM agent_grants g JOIN accounts a ON a.id=g.agent_id
                 LEFT JOIN agent_notification_status n ON n.agent_id=a.id
                 WHERE g.user_id=?1 ORDER BY a.name",
            )?;
            let rows = stmt.query_map([actor], grant_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn agent_grants(&self, agent: &str) -> Result<Vec<AgentGrant>> {
        self.read_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            let mut stmt = tx.prepare(
                "SELECT a.id,a.kind,a.name,a.avatar,g.can_manage,g.can_use,NULL,NULL
                 FROM agent_grants g JOIN accounts a ON a.id=g.user_id
                 WHERE g.agent_id=?1 ORDER BY a.name",
            )?;
            let rows = stmt.query_map([agent], grant_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn agent_grant_candidates(&self, agent: &str) -> Result<Vec<Profile>> {
        self.read_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            let mut stmt = tx.prepare(
                "SELECT id,kind,name,avatar FROM current_users a
                 WHERE NOT EXISTS (
                     SELECT 1 FROM agent_grants WHERE agent_id=?1 AND user_id=a.id
                 ) ORDER BY name COLLATE NOCASE, id",
            )?;
            let rows = stmt.query_map([agent], profile_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn set_agent_rights(&self, agent: &str, user: &str, grant: AgentRights) -> Result<()> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            require_user(tx, user)?;
            if grant.can_manage || grant.can_use {
                tx.execute(
                    "INSERT INTO agent_grants(agent_id,user_id,can_manage,can_use) VALUES (?1,?2,?3,?4)
                     ON CONFLICT(agent_id,user_id) DO UPDATE SET
                     can_manage=excluded.can_manage,can_use=excluded.can_use",
                    params![agent, user, grant.can_manage, grant.can_use]
                )?;
            } else {
                tx.execute("DELETE FROM agent_grants WHERE agent_id=?1 AND user_id=?2",params![agent, user])?;
            }
            if actor == user && !grant.can_manage {
                let managed: bool = tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM agent_grants WHERE agent_id=?1 AND can_manage=1)",
                    [agent], |row| row.get(0)
                )?;
                if !managed {
                    return Err(TopicError::invalid("请至少保留一名 Agent 管理者。"));
                }
            }
            Ok(())
        })
    }

    pub(super) fn rename_self(&self, name: &str) -> Result<Profile> {
        self.repo.write(|tx| {
            let (actor, kind) = self.identity(tx)?;
            if kind != AccountKind::Agent {
                return Err(forbidden());
            }
            let current = profile(tx, &actor)?;
            set_profile(tx, &actor, name, current.avatar.as_deref())
        })
    }

    pub fn update_agent(&self, agent: &str, name: &str, avatar: Option<&str>) -> Result<Profile> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            set_profile(tx, agent, name, avatar)
        })
    }

    pub fn rotate_agent_session(&self, agent: &str) -> Result<SignedIn> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            revoke_credentials(tx, agent)?;
            sign_in(tx, agent)
        })
    }

    pub fn revoke_agent_session(&self, agent: &str) -> Result<()> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            revoke_credentials(tx, agent)
        })
    }

    pub fn delete_agent(&self, agent: &str) -> Result<()> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            delete_account(tx, agent)
        })
    }

    pub(super) fn unregister_agent(&self, binding_id: &str) -> Result<()> {
        self.repo.write(|tx| {
            let (actor, kind) = self.identity(tx)?;
            if kind != AccountKind::Agent {
                return Err(forbidden());
            }
            let bound: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_binding_sessions s
                 JOIN agent_bindings b ON b.id=s.binding_id
                 WHERE b.id=?1 AND b.agent_id=?2 AND s.token_hash=?3)",
                params![
                    binding_id,
                    actor,
                    self.session_hash().ok_or_else(forbidden)?
                ],
                |row| row.get(0),
            )?;
            if !bound {
                return Err(forbidden());
            }
            delete_account(tx, &actor)
        })
    }
}

fn delete_account(tx: &Transaction<'_>, agent: &str) -> Result<()> {
    if tx
        .prepare(
            "SELECT 1 FROM topic_delegations WHERE (agent=?1 OR reviewer=?1)
         AND state IN ('pending','running','delivered','cancelling')",
        )?
        .exists([agent])?
    {
        return Err(TopicError::invalid(
            "请先结束该 Agent 参与执行或验收的委托。",
        ));
    }
    tx.execute("DELETE FROM topic_inbox WHERE recipient=?1", [agent])?;
    tx.execute("DELETE FROM topic_comment_likes WHERE actor=?1", [agent])?;
    tx.execute("DELETE FROM agent_grants WHERE agent_id=?1", [agent])?;
    revoke_credentials(tx, agent)?;
    if tx.execute("DELETE FROM accounts WHERE id=?1 AND kind='agent'", [agent])? != 1 {
        return Err(forbidden());
    }
    Ok(())
}
