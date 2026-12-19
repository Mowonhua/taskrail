use super::{Result, TopicError, TopicRepository, LOCAL_ACTOR};
use rand::seq::SliceRandom;
use rusqlite::{params, OptionalExtension, Row, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use uuid::Uuid;

pub(super) mod closure;
pub(crate) mod opaque;
mod security;
#[cfg(test)]
mod tests;

const SESSION_SECONDS: i64 = 30 * 24 * 3600;
const ACTIVITY_INTERVAL: i64 = 300;
const INVITE_SECONDS: i64 = 24 * 3600;
#[cfg(test)]
const PAIR_SECONDS: i64 = 300;

#[derive(Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub(super) enum Registration {
    Closed,
    Invite,
    Open,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct AccountInfo {
    owner: bool,
    has_password: bool,
}

#[derive(Debug, Clone, Copy, PartialEq, Eq, Serialize, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum AccountKind {
    User,
    Agent,
}

#[derive(Debug, PartialEq, Eq, Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Profile {
    pub id: String,
    pub kind: AccountKind,
    pub name: String,
    pub avatar: Option<String>,
}

#[derive(Serialize, Deserialize)]
pub struct SignedIn {
    #[serde(rename = "serviceKey", skip_serializing_if = "Option::is_none")]
    pub(super) service_key: Option<String>,
    #[serde(rename = "recoveryCode", skip_serializing_if = "Option::is_none")]
    pub recovery_code: Option<String>,
    pub profile: Profile,
    pub session: Credential,
}

#[derive(Serialize, Deserialize)]
pub struct Credential {
    pub token: String,
    #[serde(flatten)]
    pub info: CredentialInfo,
}

#[derive(Serialize, Deserialize)]
#[serde(deny_unknown_fields)]
pub(crate) struct Device {
    pub name: String,
    pub platform: String,
}

#[derive(Debug, Serialize, Deserialize)]
#[serde(rename_all = "camelCase")]
pub struct CredentialInfo {
    pub id: String,
    pub purpose: String,
    pub expires: i64,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub device_name: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub platform: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub created_at: Option<i64>,
    #[serde(skip_serializing_if = "Option::is_none")]
    pub last_active_at: Option<i64>,
}

impl CredentialInfo {
    pub(super) fn new(id: String, purpose: &str, expires: i64) -> Self {
        Self {
            id,
            purpose: purpose.to_owned(),
            expires,
            device_name: None,
            platform: None,
            created_at: None,
            last_active_at: None,
        }
    }
}

pub struct TopicAccess<'a> {
    pub(super) repo: &'a TopicRepository,
    source: Source<'a>,
}

enum Source<'a> {
    Trusted(&'a str),
    Session(&'a str),
}

pub(super) fn unauthorized() -> TopicError {
    TopicError::new("UNAUTHORIZED", "请重新登录。")
}

pub(super) fn forbidden() -> TopicError {
    TopicError::new("TOPIC_FORBIDDEN", "无权执行此操作。")
}

fn invalid_credentials() -> TopicError {
    TopicError::new("INVALID_CREDENTIALS", "姓名或凭据不正确。")
}

fn require_owner(tx: &Transaction<'_>, actor: &str) -> Result<()> {
    let owner: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM accounts WHERE id=?1 AND service_owner=1)",
        [actor],
        |row| row.get(0),
    )?;
    if !owner {
        return Err(forbidden());
    }
    Ok(())
}

fn valid_name(name: &str) -> Result<&str> {
    let name = name.trim();
    if name.eq_ignore_ascii_case(LOCAL_ACTOR)
        || !(1..=64).contains(&name.chars().count())
        || name.chars().any(char::is_control)
    {
        return Err(TopicError::invalid("请使用有效的账户姓名。"));
    }
    Ok(name)
}

fn validate_avatar(avatar: Option<&str>) -> Result<()> {
    if avatar.is_some_and(|value| {
        value.trim().is_empty() || value.len() > 256 * 1024 || value.chars().any(char::is_control)
    }) {
        return Err(TopicError::invalid("头像标识无效或过长。"));
    }
    Ok(())
}

fn random_avatar(kind: AccountKind) -> String {
    fn pick(options: &[&'static str]) -> &'static str {
        options.choose(&mut rand::thread_rng()).unwrap()
    }

    let color = pick(&[
        "red", "orange", "gold", "mint", "blue", "purple", "pink", "slate",
    ]);
    match kind {
        AccountKind::Agent => {
            let shape = pick(&[
                "bloom", "square", "bean", "peak", "cloud", "star", "hex", "drop",
            ]);
            let eyes = pick(&[
                "pill", "dots", "happy", "wink", "sleep", "tilt", "wide", "look",
            ]);
            format!("avatar:agent:{shape}:{eyes}:{color}")
        }
        AccountKind::User => {
            let hair = pick(&[
                "bob", "tuft", "buns", "curl", "part", "tails", "crop", "wave",
            ]);
            let eyes = pick(&[
                "dots", "blue", "purple", "pill", "happy", "wink", "spark", "cool",
            ]);
            let mouth = pick(&[
                "flat", "smile", "laugh", "open", "grin", "beard", "mask", "tongue",
            ]);
            let skin = pick(&[
                "ivory", "peach", "sand", "honey", "amber", "caramel", "chestnut", "cocoa",
            ]);
            format!("avatar:user:{hair}:{eyes}:{color}:{mouth}:{skin}")
        }
    }
}

pub(super) fn initialize_owner(
    tx: &Transaction<'_>,
    owner: Option<(&str, &str)>,
    opaque: &opaque::Server,
) -> Result<()> {
    let existing: Option<String> = tx
        .query_row("SELECT id FROM accounts WHERE service_owner=1", [], |row| {
            row.get(0)
        })
        .optional()?;
    if let Some(id) = existing {
        if (id == LOCAL_ACTOR) != owner.is_none() {
            return Err(TopicError::invalid("主题数据库与服务模式不匹配。"));
        }
        return Ok(());
    }
    if let Some((name, password)) = owner {
        let id = insert_account(tx, AccountKind::User, name, None)?;
        opaque.local_record(password)?.store(tx, &id)?;
        tx.execute("UPDATE accounts SET service_owner=1 WHERE id=?1", [id])?;
    } else {
        tx.execute(
            "INSERT INTO accounts(id,kind,name,service_owner,avatar) VALUES ('local','user','本机用户',1,?1)",
            [random_avatar(AccountKind::User)],
        )?;
    }
    Ok(())
}

fn name_taken() -> TopicError {
    TopicError::new("NAME_TAKEN", "此姓名已被使用。")
}

pub(super) fn insert_account(
    tx: &Transaction<'_>,
    kind: AccountKind,
    name: &str,
    avatar: Option<&str>,
) -> Result<String> {
    let name = valid_name(name)?;
    validate_avatar(avatar)?;
    let default_avatar = avatar.is_none().then(|| random_avatar(kind));
    let avatar = avatar.or(default_avatar.as_deref());
    let id = Uuid::new_v4().to_string();
    let kind = match kind {
        AccountKind::User => "user",
        AccountKind::Agent => "agent",
    };
    if tx.execute(
        "INSERT INTO accounts(id,kind,name,avatar) VALUES (?1,?2,?3,?4) ON CONFLICT(name) DO NOTHING",
        params![id, kind, name, avatar]
    )? == 0 {
        return Err(name_taken());
    }
    Ok(id)
}

fn account_kind(row: &Row<'_>) -> rusqlite::Result<AccountKind> {
    let kind: String = row.get(1)?;
    match kind.as_str() {
        "user" => Ok(AccountKind::User),
        "agent" => Ok(AccountKind::Agent),
        _ => Err(rusqlite::Error::InvalidQuery),
    }
}

pub(super) fn profile_row(row: &Row<'_>) -> rusqlite::Result<Profile> {
    Ok(Profile {
        id: row.get(0)?,
        kind: account_kind(row)?,
        name: row.get(2)?,
        avatar: row.get(3)?,
    })
}

fn lookup_profile(tx: &Transaction<'_>, id: &str) -> Result<Option<Profile>> {
    Ok(tx
        .query_row(
            "SELECT id,kind,name,avatar FROM accounts WHERE id=?1",
            [id],
            profile_row,
        )
        .optional()?)
}

pub(super) fn profile(tx: &Transaction<'_>, id: &str) -> Result<Profile> {
    lookup_profile(tx, id)?.ok_or_else(unauthorized)
}

pub(super) fn historical_profile(tx: &Transaction<'_>, id: &str) -> Result<Profile> {
    Ok(lookup_profile(tx, id)?.unwrap_or_else(|| Profile {
        id: id.to_owned(),
        kind: AccountKind::Agent,
        name: "已注销 Agent".to_owned(),
        avatar: None,
    }))
}

pub(super) fn set_profile(
    tx: &Transaction<'_>,
    id: &str,
    name: &str,
    avatar: Option<&str>,
) -> Result<Profile> {
    let name = valid_name(name)?;
    validate_avatar(avatar)?;
    if tx.execute(
        "UPDATE OR IGNORE accounts SET name=?2, avatar=?3 WHERE id=?1",
        params![id, name, avatar],
    )? == 0
    {
        return Err(name_taken());
    }
    profile(tx, id)
}

pub(super) fn token_hash(token: &str) -> [u8; 32] {
    Sha256::digest(token.as_bytes()).into()
}

fn issue(
    tx: &Transaction<'_>,
    actor: &str,
    purpose: &str,
    ttl: i64,
    id: String,
) -> Result<Credential> {
    let token = format!("{}{}", Uuid::new_v4().simple(), Uuid::new_v4().simple());
    tx.execute("DELETE FROM account_tokens WHERE expires<=unixepoch()", [])?;
    let expires = tx.query_row(
        "INSERT INTO account_tokens(id,account_id,purpose,token_hash,expires)
         VALUES (?1,?2,?3,?4,unixepoch()+?5) RETURNING expires",
        params![id, actor, purpose, token_hash(&token), ttl],
        |row| row.get(0),
    )?;
    Ok(Credential {
        token,
        info: CredentialInfo::new(id, purpose, expires),
    })
}

fn credential_row(row: &Row<'_>) -> rusqlite::Result<CredentialInfo> {
    Ok(CredentialInfo {
        id: row.get(0)?,
        purpose: row.get(1)?,
        expires: row.get(2)?,
        device_name: row.get(3)?,
        platform: row.get(4)?,
        created_at: row.get(5)?,
        last_active_at: row.get(6)?,
    })
}

fn service_key(tx: &Transaction<'_>, actor: &str) -> Result<String> {
    tx.execute(
        "INSERT OR IGNORE INTO account_service_keys(account_id,service_key) VALUES (?1,?2)",
        params![actor, Uuid::new_v4().to_string()],
    )?;
    Ok(tx.query_row(
        "SELECT service_key FROM account_service_keys WHERE account_id=?1",
        [actor],
        |row| row.get(0),
    )?)
}

pub(super) fn sign_in(tx: &Transaction<'_>, actor: &str) -> Result<SignedIn> {
    let profile = profile(tx, actor)?;
    let service_key = if profile.kind == AccountKind::User {
        Some(service_key(tx, actor)?)
    } else {
        None
    };
    Ok(SignedIn {
        service_key,
        recovery_code: None,
        profile,
        session: issue(
            tx,
            actor,
            "session",
            SESSION_SECONDS,
            Uuid::new_v4().to_string(),
        )?,
    })
}

fn sign_in_user(tx: &Transaction<'_>, actor: &str, device: Option<Device>) -> Result<SignedIn> {
    let mut signed = sign_in(tx, actor)?;
    let info = &mut signed.session.info;
    if let Some(device) = device {
        let valid = |value: &str, limit| {
            !value.trim().is_empty()
                && value.chars().count() <= limit
                && !value.chars().any(char::is_control)
        };
        if !valid(&device.name, 128) || !valid(&device.platform, 64) {
            return Err(TopicError::invalid("设备名称或平台无效。"));
        }
        info.device_name = Some(device.name);
        info.platform = Some(device.platform);
    }
    let now: i64 = tx.query_row(
        "INSERT INTO session_devices(token_id,device_name,platform,created_at,last_active_at)
         VALUES (?1,?2,?3,unixepoch(),unixepoch()) RETURNING created_at",
        params![info.id, info.device_name, info.platform],
        |row| row.get(0),
    )?;
    info.created_at = Some(now);
    info.last_active_at = Some(now);
    Ok(signed)
}

fn consume(tx: &Transaction<'_>, purpose: &str, token: &str) -> Result<(String, String)> {
    tx.query_row(
        "DELETE FROM account_tokens WHERE purpose=?1 AND token_hash=?2 AND expires>unixepoch()
         RETURNING id,account_id",
        params![purpose, token_hash(token)],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )
    .optional()?
    .ok_or_else(invalid_credentials)
}

impl TopicRepository {
    pub fn session<'a>(&'a self, token: &'a str) -> TopicAccess<'a> {
        TopicAccess {
            repo: self,
            source: Source::Session(token),
        }
    }

    pub fn local(&self) -> TopicAccess<'_> {
        self.trusted(LOCAL_ACTOR)
    }

    pub(super) fn trusted<'a>(&'a self, actor: &'a str) -> TopicAccess<'a> {
        TopicAccess {
            repo: self,
            source: Source::Trusted(actor),
        }
    }

    #[cfg(test)]
    pub fn register(
        &self,
        invite: &str,
        name: &str,
        password: &str,
        avatar: Option<&str>,
    ) -> Result<SignedIn> {
        self.register_record(
            self.opaque.local_record(password)?,
            invite,
            name,
            avatar,
            None,
        )
    }

    pub(super) fn register_record(
        &self,
        record: opaque::Record,
        invite: &str,
        name: &str,
        avatar: Option<&str>,
        device: Option<Device>,
    ) -> Result<SignedIn> {
        self.write(|tx| {
            let policy: String = tx.query_row(
                "SELECT registration FROM service_settings WHERE singleton=1",
                [],
                |row| row.get(0),
            )?;
            match policy.as_str() {
                "open" if invite.is_empty() => {}
                "invite" | "open" => {
                    consume(tx, "invite", invite)?;
                }
                _ => return Err(forbidden()),
            }
            let id = insert_account(tx, AccountKind::User, name, avatar)?;
            record.store(tx, &id)?;
            let mut signed = sign_in_user(tx, &id, device)?;
            signed.recovery_code = Some(security::rotate_recovery_code(tx, &id)?.recovery_code);
            Ok(signed)
        })
    }

    #[cfg(test)]
    pub fn pair(&self, code: &str) -> Result<SignedIn> {
        self.write(|tx| {
            let (id, actor) = consume(tx, "pair", code)?;
            Ok(SignedIn {
                service_key: Some(service_key(tx, &actor)?),
                recovery_code: None,
                profile: profile(tx, &actor)?,
                session: issue(tx, &actor, "session", SESSION_SECONDS, id)?,
            })
        })
    }
}

impl TopicAccess<'_> {
    pub(super) fn session_hash(&self) -> Option<[u8; 32]> {
        match self.source {
            Source::Trusted(_) => None,
            Source::Session(token) => Some(token_hash(token)),
        }
    }

    pub(super) fn identity(&self, tx: &Transaction<'_>) -> Result<(String, AccountKind)> {
        match self.source {
            Source::Trusted(actor) => {
                if actor.trim().is_empty() {
                    return Err(forbidden());
                }
                let allowed: Option<bool> = tx
                    .query_row(
                        "SELECT a.kind='user' AND coalesce(s.disabled,0)=0 FROM accounts a
                         LEFT JOIN account_security s ON s.account_id=a.id WHERE a.id=?1",
                        [actor],
                        |row| row.get(0),
                    )
                    .optional()?;
                if !allowed.unwrap_or(actor != LOCAL_ACTOR) {
                    return Err(forbidden());
                }
                Ok((actor.to_owned(), AccountKind::User))
            }
            Source::Session(token) => {
                let (actor, kind, stale_device) = tx
                    .query_row(
                        "SELECT a.id,a.kind,CASE WHEN a.kind='user' AND
                            (d.last_active_at IS NULL OR d.last_active_at<=unixepoch()-?2) THEN t.id END
                         FROM account_tokens t JOIN accounts a ON a.id=t.account_id
                         LEFT JOIN account_security s ON s.account_id=a.id
                         LEFT JOIN session_devices d ON d.token_id=t.id
                         WHERE t.token_hash=?1 AND t.purpose='session' AND t.expires>unixepoch()
                           AND coalesce(s.disabled,0)=0
                         UNION ALL
                         SELECT a.id,a.kind,NULL FROM agent_binding_sessions s
                         JOIN agent_bindings b ON b.id=s.binding_id JOIN accounts a ON a.id=b.agent_id
                         WHERE s.token_hash=?1 AND s.expires>unixepoch()
                           AND b.state='paired' AND b.expires>unixepoch() AND a.kind='agent'",
                        params![token_hash(token), ACTIVITY_INTERVAL],
                        |row| {
                            Ok((
                                row.get(0)?,
                                account_kind(row)?,
                                row.get::<_, Option<String>>(2)?,
                            ))
                        },
                    )
                    .optional()?
                    .ok_or_else(unauthorized)?;
                if let Some(id) = stale_device {
                    self.record_activity(tx, &id)?;
                }
                Ok((actor, kind))
            }
        }
    }

    fn record_activity(&self, tx: &Transaction<'_>, id: &str) -> Result<()> {
        let writer;
        let conn: &rusqlite::Connection =
            if tx.transaction_state(None)? == rusqlite::TransactionState::Write {
                tx
            } else {
                // WAL 只读快照会回滚。另用短连接记录活跃时间，写锁繁忙时留待下次访问。
                writer = self.repo.connect()?;
                writer.busy_timeout(std::time::Duration::ZERO)?;
                &writer
            };
        if let Err(error) = conn.execute(
            "INSERT INTO session_devices(token_id,last_active_at)
             SELECT id,unixepoch() FROM account_tokens
             WHERE id=?1 AND purpose='session' AND expires>unixepoch()
             ON CONFLICT(token_id) DO UPDATE SET last_active_at=excluded.last_active_at
             WHERE last_active_at<=unixepoch()-?2",
            params![id, ACTIVITY_INTERVAL],
        ) {
            if !matches!(
                error.sqlite_error_code(),
                Some(rusqlite::ErrorCode::DatabaseBusy | rusqlite::ErrorCode::DatabaseLocked)
            ) {
                return Err(error.into());
            }
        }
        Ok(())
    }

    fn user_id(&self, tx: &Transaction<'_>) -> Result<String> {
        match self.identity(tx)? {
            (id, AccountKind::User) => Ok(id),
            (_, AccountKind::Agent) => Err(forbidden()),
        }
    }

    pub(super) fn read_user<T>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &str) -> Result<T>,
    ) -> Result<T> {
        let mut conn = self.repo.connect()?;
        let tx = conn.transaction()?;
        op(&tx, &self.user_id(&tx)?)
    }

    pub(super) fn write_user<T>(
        &self,
        op: impl FnOnce(&Transaction<'_>, &str) -> Result<T>,
    ) -> Result<T> {
        self.repo.write(|tx| op(tx, &self.user_id(tx)?))
    }

    pub fn profile(&self) -> Result<Profile> {
        let mut conn = self.repo.connect()?;
        let tx = conn.transaction()?;
        profile(&tx, &self.identity(&tx)?.0)
    }

    pub fn update_profile(&self, name: &str, avatar: Option<&str>) -> Result<Profile> {
        self.write_user(|tx, actor| set_profile(tx, actor, name, avatar))
    }

    pub(super) fn account_info(&self) -> Result<AccountInfo> {
        let mut conn = self.repo.connect()?;
        let tx = conn.transaction()?;
        let (actor, _) = self.identity(&tx)?;
        tx.query_row(
            "SELECT service_owner, EXISTS(SELECT 1 FROM opaque_passwords WHERE account_id=a.id)
             FROM accounts a WHERE id=?1",
            [actor],
            |row| {
                Ok(AccountInfo {
                    owner: row.get(0)?,
                    has_password: row.get(1)?,
                })
            },
        )
        .optional()?
        .ok_or_else(unauthorized)
    }

    fn write_owner<T>(&self, op: impl FnOnce(&Transaction<'_>, &str) -> Result<T>) -> Result<T> {
        self.write_user(|tx, actor| {
            require_owner(tx, actor)?;
            op(tx, actor)
        })
    }

    pub(super) fn set_registration_policy(&self, registration: Registration) -> Result<()> {
        self.write_owner(|tx, _| {
            let policy = match registration {
                Registration::Closed => "closed",
                Registration::Invite => "invite",
                Registration::Open => "open",
            };
            tx.execute(
                "UPDATE service_settings SET registration=?1 WHERE singleton=1",
                [policy],
            )?;
            Ok(())
        })
    }

    pub(super) fn opaque_set_local_password(
        &self,
        credential_id: &str,
        upload: &str,
    ) -> Result<()> {
        if !matches!(self.source, Source::Trusted(LOCAL_ACTOR)) {
            return Err(forbidden());
        }
        self.write_owner(|tx, actor| {
            self.repo
                .opaque
                .finish_registration(credential_id, upload)?
                .store(tx, actor)?;
            tx.execute(
                "DELETE FROM account_tokens WHERE account_id=?1 AND purpose IN ('session','pair')",
                [actor],
            )?;
            Ok(())
        })
    }

    pub fn invite(&self) -> Result<Credential> {
        self.write_owner(|tx, actor| {
            issue(
                tx,
                actor,
                "invite",
                INVITE_SECONDS,
                Uuid::new_v4().to_string(),
            )
        })
    }

    #[cfg(test)]
    pub fn pairing_code(&self) -> Result<Credential> {
        self.write_user(|tx, actor| {
            issue(tx, actor, "pair", PAIR_SECONDS, Uuid::new_v4().to_string())
        })
    }

    pub fn credentials(&self) -> Result<Vec<CredentialInfo>> {
        self.read_user(|tx, actor| {
            let mut stmt = tx.prepare(
                "SELECT t.id,t.purpose,t.expires,d.device_name,d.platform,d.created_at,d.last_active_at
                 FROM account_tokens t LEFT JOIN session_devices d ON d.token_id=t.id
                 WHERE t.account_id=?1 AND t.expires>unixepoch() ORDER BY t.rowid"
            )?;
            let rows = stmt.query_map([actor], credential_row)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn revoke(&self, id: &str) -> Result<()> {
        self.write_user(|tx, actor| {
            tx.execute(
                "DELETE FROM account_tokens WHERE id=?1 AND account_id=?2",
                params![id, actor],
            )?;
            Ok(())
        })
    }

    pub fn logout(&self) -> Result<()> {
        let Source::Session(token) = self.source else {
            return Err(unauthorized());
        };
        self.repo.write(|tx| {
            let removed = tx.execute(
                "DELETE FROM agent_binding_sessions WHERE token_hash=?1 AND expires>unixepoch()
                 AND EXISTS(SELECT 1 FROM agent_bindings b WHERE b.id=binding_id
                            AND b.state='paired' AND b.expires>unixepoch())",
                [token_hash(token)],
            )?;
            if removed == 0 {
                let (_, actor) = consume(tx, "session", token)?;
                tx.execute("DELETE FROM agent_notifications WHERE agent_id=?1", [actor])?;
            }
            Ok(())
        })
    }
}
