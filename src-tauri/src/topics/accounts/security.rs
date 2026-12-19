use super::{
    forbidden, invalid_credentials, profile_row, require_owner, token_hash, Profile, Result,
    TopicAccess, TopicError, TopicRepository, LOCAL_ACTOR,
};
use base64::{engine::general_purpose::URL_SAFE_NO_PAD, Engine};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;

#[derive(Serialize)]
pub(in crate::topics) struct User {
    profile: Profile,
    disabled: bool,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::topics) struct RecoveryCode {
    account_id: String,
    pub(super) recovery_code: String,
}

pub(super) fn rotate_recovery_code(tx: &Transaction<'_>, actor: &str) -> Result<RecoveryCode> {
    let mut bytes = [0; 24];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(TopicError::storage)?;
    let recovery_code = URL_SAFE_NO_PAD.encode(bytes);
    tx.execute(
        "INSERT INTO account_security(account_id,recovery_hash) VALUES (?1,?2)
         ON CONFLICT(account_id) DO UPDATE SET recovery_hash=excluded.recovery_hash",
        params![actor, token_hash(&recovery_code)],
    )?;
    Ok(RecoveryCode {
        account_id: actor.to_owned(),
        recovery_code,
    })
}

fn revoke_sessions(tx: &Transaction<'_>, actor: &str, keep: Option<[u8; 32]>) -> Result<()> {
    tx.execute(
        "DELETE FROM account_tokens WHERE account_id=?1 AND purpose='session' AND token_hash IS NOT ?2",
        params![actor, keep],
    )?;
    Ok(())
}

pub(super) fn require_managed_user(tx: &Transaction<'_>, account: &str) -> Result<()> {
    let allowed: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM current_users WHERE id=?1 AND service_owner=0)",
        [account],
        |row| row.get(0),
    )?;
    if !allowed {
        return Err(forbidden());
    }
    Ok(())
}

impl TopicAccess<'_> {
    pub(in crate::topics) fn users(&self) -> Result<Vec<User>> {
        self.read_user(|tx, actor| {
            require_owner(tx, actor)?;
            let mut stmt = tx.prepare(
                "SELECT a.id,a.kind,a.name,a.avatar,coalesce(s.disabled,0)
                 FROM current_users a LEFT JOIN account_security s ON s.account_id=a.id
                 WHERE a.service_owner=0 ORDER BY a.name",
            )?;
            let rows = stmt.query_map([], |row| {
                Ok(User {
                    profile: profile_row(row)?,
                    disabled: row.get(4)?,
                })
            })?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub(in crate::topics) fn set_user_disabled(&self, account: &str, disabled: bool) -> Result<()> {
        self.write_owner(|tx, _| {
            require_managed_user(tx, account)?;
            tx.execute(
                "INSERT INTO account_security(account_id,disabled,login_epoch) VALUES (?1,?2,?2)
                 ON CONFLICT(account_id) DO UPDATE SET disabled=excluded.disabled,
                     login_epoch=login_epoch+excluded.disabled WHERE disabled<>excluded.disabled",
                params![account, disabled],
            )?;
            if disabled {
                tx.execute("DELETE FROM account_tokens WHERE account_id=?1", [account])?;
            }
            Ok(())
        })
    }

    pub(in crate::topics) fn revoke_user_sessions(&self, account: &str) -> Result<()> {
        self.write_owner(|tx, _| {
            require_managed_user(tx, account)?;
            revoke_sessions(tx, account, None)
        })
    }

    pub(in crate::topics) fn close_account(
        &self,
        version: &str,
        choices: super::closure::Choices,
    ) -> Result<()> {
        self.write_user(|tx, actor| {
            self.session_hash().ok_or_else(forbidden)?;
            require_managed_user(tx, actor)?;
            if tx
                .prepare(
                    "SELECT 1 FROM topic_delegations WHERE delegator=?1
                     AND state IN ('pending','running','delivered','cancelling')",
                )?
                .exists([actor])?
            {
                return Err(TopicError::invalid("请先结束你发起的委托，再注销账户。"));
            }
            let sole_manager: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM agent_grants g
                 WHERE g.user_id=?1 AND g.can_manage AND NOT EXISTS (
                    SELECT 1 FROM agent_grants other WHERE other.agent_id=g.agent_id
                    AND other.user_id<>?1 AND other.can_manage))",
                [actor],
                |row| row.get(0),
            )?;
            if sole_manager {
                return Err(TopicError::invalid(
                    "你是部分 Agent 的唯一管理者，请先移交管理权或注销这些 Agent。",
                ));
            }
            super::closure::apply(tx, actor, version, choices)?;
            tx.execute("INSERT INTO closed_accounts VALUES (?1)", [actor])?;
            tx.execute(
                "INSERT INTO account_security(account_id,disabled) VALUES (?1,1)
                 ON CONFLICT(account_id) DO UPDATE SET disabled=1,
                 recovery_hash=NULL,login_epoch=login_epoch+1",
                [actor],
            )?;
            tx.execute("DELETE FROM account_tokens WHERE account_id=?1", [actor])?;
            tx.execute("DELETE FROM account_passwords WHERE account_id=?1", [actor])?;
            tx.execute("DELETE FROM opaque_passwords WHERE account_id=?1", [actor])?;
            tx.execute(
                "DELETE FROM account_service_keys WHERE account_id=?1",
                [actor],
            )?;
            tx.execute("DELETE FROM topic_inbox WHERE recipient=?1", [actor])?;
            tx.execute("DELETE FROM agent_grants WHERE user_id=?1", [actor])?;
            tx.execute("DELETE FROM topic_members WHERE account_id=?1", [actor])?;
            tx.execute(
                "UPDATE accounts SET name=?2,avatar=NULL WHERE id=?1",
                params![actor, format!("已注销用户-{}", uuid::Uuid::new_v4())],
            )?;
            Ok(())
        })
    }

    pub(in crate::topics) fn revoke_other_sessions(&self) -> Result<()> {
        self.write_user(|tx, actor| revoke_sessions(tx, actor, self.session_hash()))
    }

    pub(in crate::topics) fn renew_recovery_code(&self) -> Result<RecoveryCode> {
        self.write_user(|tx, actor| {
            if actor == LOCAL_ACTOR || self.session_hash().is_none() {
                return Err(forbidden());
            }
            rotate_recovery_code(tx, actor)
        })
    }

    pub(in crate::topics) fn opaque_update_password(
        &self,
        proof: Option<(&str, &str)>,
        credential_id: &str,
        upload: &str,
    ) -> Result<()> {
        self.write_user(|tx, actor| {
            let session = self.session_hash().ok_or_else(forbidden)?;
            if let Some((challenge_id, finalization)) = proof {
                if self.repo.verify_login(tx, challenge_id, finalization)? != actor {
                    return Err(invalid_credentials());
                }
            } else if actor == LOCAL_ACTOR {
                return Err(forbidden());
            }
            self.repo
                .opaque
                .finish_registration(credential_id, upload)?
                .store(tx, actor)?;
            revoke_sessions(tx, actor, Some(session))
        })
    }
}

impl TopicRepository {
    pub(in crate::topics) fn opaque_recover(
        &self,
        name: &str,
        recovery_code: &str,
        credential_id: &str,
        upload: &str,
    ) -> Result<RecoveryCode> {
        self.write(|tx| {
            let actor: String = tx
                .query_row(
                    "SELECT a.id FROM accounts a JOIN account_security s ON s.account_id=a.id
                     WHERE a.name=?1 AND a.kind='user' AND a.id<>?2
                       AND s.disabled=0 AND s.recovery_hash=?3",
                    params![name.trim(), LOCAL_ACTOR, token_hash(recovery_code)],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(invalid_credentials)?;
            self.opaque
                .finish_registration(credential_id, upload)?
                .store(tx, &actor)?;
            revoke_sessions(tx, &actor, None)?;
            rotate_recovery_code(tx, &actor)
        })
    }
}
