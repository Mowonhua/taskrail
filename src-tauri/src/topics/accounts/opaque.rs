use super::{
    invalid_credentials, sign_in_user, Device, Result, SignedIn, TopicError, TopicRepository,
};
use argon2::password_hash::PasswordHash;
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque_ke::{
    argon2::Argon2, generic_array::typenum::Unsigned, CipherSuite, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialFinalization, CredentialFinalizationLen,
    CredentialRequest, CredentialRequestLen, RegistrationRequest, RegistrationRequestLen,
    RegistrationUpload, RegistrationUploadLen, Ristretto255, ServerLogin, ServerLoginParameters,
    ServerRegistration, ServerSetup, TripleDh,
};
use rand::rngs::OsRng;
use rusqlite::{params, OptionalExtension, Transaction};
use serde::Serialize;
use sha2::{Digest, Sha256, Sha512};
use std::{
    collections::VecDeque,
    sync::Mutex,
    time::{Duration, Instant},
};
use uuid::Uuid;
use zeroize::Zeroizing;

pub(crate) struct Suite;

impl CipherSuite for Suite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, Sha512>;
    type Ksf = Argon2<'static>;
}

const CHALLENGE_TTL: Duration = Duration::from_secs(120);
const MAX_PENDING: usize = 1024;

pub(in crate::topics) struct Server {
    setup: ServerSetup<Suite>,
    registrations: Pending<()>,
    logins: Pending<Login>,
}

struct Login {
    state: ServerLogin<Suite>,
    account: Option<LoginAccount>,
}

struct LoginAccount {
    id: String,
    name: String,
    credential_id: String,
    login_epoch: i64,
}

pub(in crate::topics) struct Record {
    credential_id: String,
    file: ServerRegistration<Suite>,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::topics) struct RegistrationStart {
    response: String,
    credential_id: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(in crate::topics) struct LoginStart {
    response: String,
    challenge_id: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    legacy_salt: Option<String>,
}

struct Challenge<T> {
    id: String,
    expires: Instant,
    state: T,
}

struct Pending<T>(Mutex<VecDeque<Challenge<T>>>);

impl<T> Pending<T> {
    fn new() -> Self {
        Self(Mutex::default())
    }

    fn insert(&self, state: T) -> String {
        let mut queue = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let now = Instant::now();
        while queue.front().is_some_and(|item| item.expires <= now) || queue.len() >= MAX_PENDING {
            queue.pop_front();
        }
        let id = Uuid::new_v4().to_string();
        queue.push_back(Challenge {
            id: id.clone(),
            expires: now + CHALLENGE_TTL,
            state,
        });
        id
    }

    fn take(&self, id: &str) -> Result<T> {
        let mut queue = self.0.lock().unwrap_or_else(|e| e.into_inner());
        let index = queue
            .iter()
            .position(|item| item.id == id)
            .ok_or_else(invalid_credentials)?;
        queue
            .remove(index)
            .filter(|item| item.expires > Instant::now())
            .map(|item| item.state)
            .ok_or_else(invalid_credentials)
    }
}

fn decode<L: Unsigned>(value: &str) -> Result<Zeroizing<Vec<u8>>> {
    if value.len() != L::USIZE.div_ceil(3) * 4 {
        return Err(invalid_credentials());
    }
    let bytes = Zeroizing::new(STANDARD.decode(value).map_err(|_| invalid_credentials())?);
    if bytes.len() != L::USIZE {
        return Err(invalid_credentials());
    }
    Ok(bytes)
}

fn invalid_storage() -> TopicError {
    TopicError::new("TOPIC_STORAGE", "无法读取服务认证记录。")
}

impl Server {
    pub(in crate::topics) fn open(tx: &Transaction<'_>) -> Result<Self> {
        let bytes: Option<Vec<u8>> = tx
            .query_row(
                "SELECT setup FROM opaque_server WHERE singleton=1",
                [],
                |row| row.get(0),
            )
            .optional()?;
        let setup = if let Some(bytes) = bytes {
            ServerSetup::<Suite>::deserialize(&Zeroizing::new(bytes))
                .map_err(|_| invalid_storage())?
        } else {
            if tx.query_row("SELECT EXISTS(SELECT 1 FROM opaque_passwords)", [], |row| {
                row.get::<_, bool>(0)
            })? {
                return Err(invalid_storage());
            }
            let setup = ServerSetup::<Suite>::new(&mut OsRng);
            let bytes = Zeroizing::new(setup.serialize().to_vec());
            tx.execute(
                "INSERT INTO opaque_server(singleton,setup) VALUES (1,?1)",
                [bytes.as_slice()],
            )?;
            setup
        };
        Ok(Self {
            setup,
            registrations: Pending::new(),
            logins: Pending::new(),
        })
    }

    pub(super) fn local_record(&self, password: &str) -> Result<Record> {
        if !(12..=128).contains(&password.chars().count()) {
            return Err(TopicError::invalid("密码须为 12 至 128 字符。"));
        }
        let password = password.as_bytes();
        let client = ClientRegistration::<Suite>::start(&mut OsRng, password)
            .map_err(|_| invalid_credentials())?;
        let credential_id = Uuid::new_v4().to_string();
        let server =
            ServerRegistration::start(&self.setup, client.message, credential_id.as_bytes())
                .map_err(|_| invalid_credentials())?;
        let upload = client
            .state
            .finish(
                &mut OsRng,
                password,
                server.message,
                ClientRegistrationFinishParameters::default(),
            )
            .map_err(|_| invalid_credentials())?;
        Ok(Record {
            credential_id,
            file: ServerRegistration::finish(upload.message),
        })
    }

    pub(in crate::topics) fn start_registration(&self, request: &str) -> Result<RegistrationStart> {
        let bytes = decode::<RegistrationRequestLen<Suite>>(request)?;
        let request =
            RegistrationRequest::<Suite>::deserialize(&bytes).map_err(|_| invalid_credentials())?;
        let credential_id = self.registrations.insert(());
        let server = ServerRegistration::start(&self.setup, request, credential_id.as_bytes())
            .map_err(|_| invalid_credentials())?;
        Ok(RegistrationStart {
            response: STANDARD.encode(server.message.serialize()),
            credential_id,
        })
    }

    pub(in crate::topics) fn finish_registration(
        &self,
        credential_id: &str,
        upload: &str,
    ) -> Result<Record> {
        self.registrations.take(credential_id)?;
        let bytes = decode::<RegistrationUploadLen<Suite>>(upload)?;
        let upload =
            RegistrationUpload::<Suite>::deserialize(&bytes).map_err(|_| invalid_credentials())?;
        Ok(Record {
            credential_id: credential_id.to_owned(),
            file: ServerRegistration::finish(upload),
        })
    }
}

impl Record {
    pub(super) fn store(self, tx: &Transaction<'_>, actor: &str) -> Result<()> {
        let bytes = Zeroizing::new(self.file.serialize().to_vec());
        tx.execute(
            "INSERT INTO opaque_passwords(account_id,credential_id,password_file) VALUES (?1,?2,?3)
             ON CONFLICT(account_id) DO UPDATE SET credential_id=excluded.credential_id,
                 password_file=excluded.password_file",
            params![actor, self.credential_id, bytes.as_slice()],
        )?;
        tx.execute("DELETE FROM account_passwords WHERE account_id=?1", [actor])?;
        tx.execute(
            "DELETE FROM legacy_login_salts WHERE account_id=?1",
            [actor],
        )?;
        Ok(())
    }
}

impl TopicRepository {
    // 旧摘要只能证明旧密码，不能直接生成原密码的 OPAQUE 记录。
    // 首次请求时用摘要建立临时记录，登录完成前必须由客户端重新登记。
    fn prepare_legacy_login(&self, conn: &rusqlite::Connection, name: &str) -> Result<()> {
        let legacy = conn
            .query_row(
                "SELECT a.id,h.password_hash FROM accounts a
                 JOIN account_passwords h ON h.account_id=a.id
                 LEFT JOIN account_security s ON s.account_id=a.id
                 WHERE a.kind='user' AND a.name=?1 AND coalesce(s.disabled,0)=0
                 AND NOT EXISTS(SELECT 1 FROM opaque_passwords WHERE account_id=a.id)",
                [name],
                |row| {
                    Ok((
                        row.get::<_, String>(0)?,
                        Zeroizing::new(row.get::<_, String>(1)?),
                    ))
                },
            )
            .optional()?;
        let Some((actor, hash)) = legacy else {
            return Ok(());
        };
        let parsed = PasswordHash::new(&hash).map_err(|_| invalid_storage())?;
        let salt = parsed.salt.ok_or_else(invalid_storage)?.as_str();
        let record = self.opaque.local_record(&hash)?;
        self.write(|tx| {
            let current: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM account_passwords
                 WHERE account_id=?1 AND password_hash=?2)",
                params![actor, hash.as_str()],
                |row| row.get(0),
            )?;
            if current {
                record.store(tx, &actor)?;
                tx.execute(
                    "INSERT INTO legacy_login_salts(account_id,salt) VALUES(?1,?2)",
                    params![actor, salt],
                )?;
            }
            Ok(())
        })
    }

    pub(in crate::topics) fn opaque_login_start(
        &self,
        name: &str,
        request: &str,
    ) -> Result<LoginStart> {
        let bytes = decode::<CredentialRequestLen<Suite>>(request)?;
        let request =
            CredentialRequest::<Suite>::deserialize(&bytes).map_err(|_| invalid_credentials())?;
        let name = name.trim();
        let conn = self.connect()?;
        self.prepare_legacy_login(&conn, name)?;
        let user = conn
            .query_row(
                "SELECT a.id,a.name,p.credential_id,p.password_file,coalesce(s.login_epoch,0),l.salt
                 FROM accounts a JOIN opaque_passwords p ON a.id=p.account_id
                 LEFT JOIN account_security s ON s.account_id=a.id
                 LEFT JOIN legacy_login_salts l ON l.account_id=a.id
                 WHERE a.kind='user' AND a.name=?1 AND coalesce(s.disabled,0)=0",
                [name],
                |row| {
                    Ok((
                        LoginAccount {
                            id: row.get(0)?,
                            name: row.get(1)?,
                            credential_id: row.get(2)?,
                            login_epoch: row.get(4)?,
                        },
                        row.get::<_, Vec<u8>>(3)?,
                        row.get::<_, Option<String>>(5)?,
                    ))
                },
            )
            .optional()?;
        let (account, file, legacy_salt) = match user {
            Some((account, bytes, salt)) => {
                let file = ServerRegistration::<Suite>::deserialize(&Zeroizing::new(bytes))
                    .map_err(|_| invalid_storage())?;
                (Some(account), Some(file), salt)
            }
            None => (None, None, None),
        };
        // 同一请求重复登录时，未知姓名的 OPRF 求值也必须稳定，大小写规则与 SQLite NOCASE 一致。
        let dummy = Sha256::digest(name.to_ascii_lowercase().as_bytes());
        let identifier = account
            .as_ref()
            .map_or(&dummy[..], |a| a.credential_id.as_bytes());
        let server = ServerLogin::start(
            &mut OsRng,
            &self.opaque.setup,
            file,
            request,
            identifier,
            ServerLoginParameters::default(),
        )
        .map_err(|_| invalid_credentials())?;
        let challenge_id = self.opaque.logins.insert(Login {
            state: server.state,
            account,
        });
        Ok(LoginStart {
            response: STANDARD.encode(server.message.serialize()),
            challenge_id,
            legacy_salt,
        })
    }

    pub(in crate::topics) fn opaque_login_finish(
        &self,
        challenge_id: &str,
        finalization: &str,
        device: Option<Device>,
        enrollment: Option<(&str, &str)>,
    ) -> Result<SignedIn> {
        self.write(|tx| {
            let actor = self.verify_login(tx, challenge_id, finalization)?;
            let legacy: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM legacy_login_salts WHERE account_id=?1)",
                [&actor],
                |row| row.get(0),
            )?;
            if legacy != enrollment.is_some() {
                return Err(invalid_credentials());
            }
            if let Some((id, upload)) = enrollment {
                self.opaque
                    .finish_registration(id, upload)?
                    .store(tx, &actor)?;
            }
            sign_in_user(tx, &actor, device)
        })
    }

    pub(super) fn verify_login(
        &self,
        tx: &Transaction<'_>,
        challenge_id: &str,
        finalization: &str,
    ) -> Result<String> {
        let login = self.opaque.logins.take(challenge_id)?;
        let bytes = decode::<CredentialFinalizationLen<Suite>>(finalization)?;
        let proof = CredentialFinalization::<Suite>::deserialize(&bytes)
            .map_err(|_| invalid_credentials())?;
        login
            .state
            .finish(proof, ServerLoginParameters::default())
            .map_err(|_| invalid_credentials())?;
        let account = login.account.ok_or_else(invalid_credentials)?;
        let current: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM accounts a JOIN opaque_passwords p ON p.account_id=a.id
             LEFT JOIN account_security s ON s.account_id=a.id
             WHERE a.kind='user' AND a.id=?1 AND a.name=?2 AND p.credential_id=?3
               AND coalesce(s.disabled,0)=0 AND coalesce(s.login_epoch,0)=?4)",
            params![
                account.id,
                account.name,
                account.credential_id,
                account.login_epoch
            ],
            |row| row.get(0),
        )?;
        if !current {
            return Err(invalid_credentials());
        }
        Ok(account.id)
    }
}

#[test]
fn challenges_expire_and_evict_the_oldest_entry_at_capacity() {
    let pending = Pending::new();
    let expired = pending.insert(());
    pending.0.lock().unwrap()[0].expires = Instant::now();
    assert_eq!(
        pending.take(&expired).unwrap_err().code,
        "INVALID_CREDENTIALS"
    );

    let oldest = pending.insert(());
    let second = pending.insert(());
    for _ in 0..MAX_PENDING - 1 {
        pending.insert(());
    }
    assert_eq!(
        pending.take(&oldest).unwrap_err().code,
        "INVALID_CREDENTIALS"
    );
    pending.take(&second).unwrap();
}
