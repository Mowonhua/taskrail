use super::{
    accounts::{profile, token_hash, unauthorized},
    agents::{require_manager, revoke_credentials},
    validate_id, Credential, CredentialInfo, Result, SignedIn, TopicAccess, TopicError,
    TopicRepository,
};
use rand::{rngs::OsRng, RngCore};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use std::fmt::Write;
use uuid::Uuid;

const CODE_SECONDS: i64 = 10 * 60;
const SESSION_SECONDS: i64 = 30 * 60;
const REFRESH_SECONDS: i64 = 30 * 24 * 3600;

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AgentBinding {
    state: String,
    binding_id: Option<String>,
    expires: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    notification_status: Option<String>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AgentPairing {
    binding_id: String,
    code: String,
    expires: i64,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct PairedAgent {
    #[serde(flatten)]
    signed_in: SignedIn,
    refresh_token: String,
}

fn binding(tx: &Transaction<'_>, agent: &str) -> Result<AgentBinding> {
    Ok(tx
        .query_row(
            "SELECT c.state,c.binding_id,c.expires,n.status FROM active_agent_connections c
             LEFT JOIN agent_notification_status n ON n.agent_id=c.agent_id
             WHERE c.agent_id=?1 ORDER BY c.expires DESC LIMIT 1",
            [agent],
            |row| {
                Ok(AgentBinding {
                    state: row.get(0)?,
                    binding_id: row.get(1)?,
                    expires: row.get(2)?,
                    notification_status: row.get(3)?,
                })
            },
        )
        .optional()?
        .unwrap_or_else(|| AgentBinding {
            state: "none".into(),
            binding_id: None,
            expires: None,
            notification_status: None,
        }))
}

fn random_token() -> Result<String> {
    let mut bytes = [0; 32];
    OsRng
        .try_fill_bytes(&mut bytes)
        .map_err(TopicError::storage)?;
    let mut token = String::with_capacity(64);
    for byte in bytes {
        write!(&mut token, "{byte:02x}").expect("向字符串写入不会失败");
    }
    Ok(token)
}

fn prune_expired(tx: &Transaction<'_>) -> Result<()> {
    tx.execute_batch(
        "DELETE FROM agent_binding_sessions WHERE expires<=unixepoch();
         DELETE FROM agent_bindings WHERE expires<=unixepoch();",
    )?;
    Ok(())
}

impl TopicAccess<'_> {
    pub(super) fn agent_binding(&self, agent: &str) -> Result<AgentBinding> {
        self.read_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            binding(tx, agent)
        })
    }

    pub(super) fn issue_agent_pairing(&self, agent: &str) -> Result<AgentPairing> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            if matches!(binding(tx, agent)?.state.as_str(), "http" | "paired") {
                return Err(TopicError::new(
                    "TOPIC_CONFLICT",
                    "请先撤销 Agent 的现有凭证。",
                ));
            }
            prune_expired(tx)?;
            revoke_credentials(tx, agent)?;
            let binding_id = Uuid::new_v4().to_string();
            let code = Uuid::new_v4().to_string();
            let expires = tx.query_row(
                "INSERT INTO agent_bindings(id,agent_id,state,token_hash,expires)
                 VALUES (?1,?2,'pending',?3,unixepoch()+?4) RETURNING expires",
                params![binding_id, agent, token_hash(&code), CODE_SECONDS],
                |row| row.get(0),
            )?;
            Ok(AgentPairing {
                binding_id,
                code,
                expires,
            })
        })
    }

    pub(super) fn cancel_agent_pairing(&self, agent: &str, binding_id: &str) -> Result<()> {
        self.write_user(|tx, actor| {
            require_manager(tx, actor, agent)?;
            tx.execute(
                "DELETE FROM agent_bindings WHERE id=?1 AND agent_id=?2 AND state='pending'",
                params![binding_id, agent],
            )?;
            Ok(())
        })
    }
}

impl TopicRepository {
    pub(super) fn owns_agent_binding(&self, binding: &str, agent: &str) -> Result<bool> {
        Ok(self.connect()?.query_row(
            "SELECT EXISTS(SELECT 1 FROM agent_bindings
             WHERE id=?1 AND agent_id=?2 AND state='paired')",
            params![binding, agent],
            |row| row.get(0),
        )?)
    }

    pub(super) fn pair_agent(&self, binding_id: &str, code: &str) -> Result<PairedAgent> {
        validate_id(code).map_err(|_| unauthorized())?;
        self.exchange_agent_binding(binding_id, code, "pending")
    }

    pub(super) fn refresh_agent_binding(
        &self,
        binding_id: &str,
        refresh_token: &str,
    ) -> Result<PairedAgent> {
        if refresh_token.len() != 64 {
            return Err(unauthorized());
        }
        self.exchange_agent_binding(binding_id, refresh_token, "paired")
    }

    fn exchange_agent_binding(
        &self,
        binding_id: &str,
        token: &str,
        state: &str,
    ) -> Result<PairedAgent> {
        validate_id(binding_id).map_err(|_| unauthorized())?;
        self.write(|tx| {
            let refresh_token = random_token()?;
            let agent: String = tx
                .query_row(
                    "UPDATE agent_bindings SET state='paired',token_hash=?4,expires=unixepoch()+?5
                     WHERE id=?1 AND token_hash=?2 AND state=?3 AND expires>unixepoch()
                       AND EXISTS(SELECT 1 FROM accounts WHERE id=agent_id AND kind='agent')
                     RETURNING agent_id",
                    params![
                        binding_id,
                        token_hash(token),
                        state,
                        token_hash(&refresh_token),
                        REFRESH_SECONDS
                    ],
                    |row| row.get(0),
                )
                .optional()?
                .ok_or_else(unauthorized)?;
            prune_expired(tx)?;
            let id = Uuid::new_v4().to_string();
            let token = random_token()?;
            let expires = tx.query_row(
                "INSERT INTO agent_binding_sessions(id,binding_id,token_hash,expires)
                 VALUES (?1,?2,?3,unixepoch()+?4) RETURNING expires",
                params![id, binding_id, token_hash(&token), SESSION_SECONDS],
                |row| row.get(0),
            )?;
            Ok(PairedAgent {
                signed_in: SignedIn {
                    service_key: None,
                    profile: profile(tx, &agent)?,
                    session: Credential {
                        token,
                        info: CredentialInfo {
                            id,
                            purpose: "session".into(),
                            expires,
                        },
                    },
                },
                refresh_token,
            })
        })
    }
}
