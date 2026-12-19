use super::{
    anchors, validate_id, CreateTopic, GrantedTopic, Result, SaveTopic, TopicAccess, TopicDocument,
    TopicError, TopicRole, TopicSummary, UpdateTopic,
};
use rusqlite::{params, Connection, OptionalExtension, Row, Transaction, TransactionBehavior};
use sha2::{Digest, Sha256};
use std::{
    path::{Path, PathBuf},
    sync::Arc,
    time::Duration,
};

#[derive(Clone)]
pub struct TopicRepository {
    pub(super) path: PathBuf,
    pub(super) opaque: Arc<super::accounts::opaque::Server>,
    pub(super) collab: Arc<super::collab::Collaboration>,
    pub(super) uploads: Arc<super::assets::Uploads>,
    #[cfg(not(target_os = "android"))]
    pub(super) inbox_events: tokio::sync::broadcast::Sender<String>,
}

impl std::fmt::Debug for TopicRepository {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("TopicRepository")
            .field("path", &self.path)
            .finish_non_exhaustive()
    }
}

impl TopicRepository {
    pub fn open(path: impl AsRef<Path>) -> Result<Self> {
        Self::initialize(path.as_ref(), None)
    }

    /// 仅在独立服务启动时传入服务端配置的初始凭据，已有账户的密码保持不变。
    pub fn open_standalone(path: impl AsRef<Path>, name: &str, password: &str) -> Result<Self> {
        Self::initialize(path.as_ref(), Some((name, password)))
    }

    fn initialize(path: &Path, owner: Option<(&str, &str)>) -> Result<Self> {
        if path.as_os_str().is_empty() || path == Path::new(":memory:") {
            return Err(TopicError::invalid("主题数据库需要文件路径。"));
        }
        let path = std::path::absolute(path).map_err(TopicError::storage)?;
        if let Some(parent) = path.parent() {
            std::fs::create_dir_all(parent).map_err(TopicError::storage)?;
        }
        let mut conn = Self::open_connection(&path)?;
        conn.pragma_update(None, "journal_mode", "WAL")?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        tx.execute_batch(include_str!("schema.sql"))?;
        tx.execute(
            "INSERT OR IGNORE INTO service_settings(singleton, service_id) VALUES (1, ?1)",
            [uuid::Uuid::new_v4().to_string()],
        )?;
        tx.execute_batch(include_str!("assignments.sql"))?;
        tx.execute_batch(include_str!("discussion.sql"))?;
        super::reading::purge(&tx)?;
        let opaque = super::accounts::opaque::Server::open(&tx)?;
        super::accounts::initialize_owner(&tx, owner, &opaque)?;
        tx.commit()?;
        Ok(Self {
            path,
            opaque: Arc::new(opaque),
            collab: Arc::default(),
            uploads: Arc::default(),
            #[cfg(not(target_os = "android"))]
            inbox_events: tokio::sync::broadcast::channel(128).0,
        })
    }

    pub(super) fn connect(&self) -> Result<Connection> {
        Self::open_connection(&self.path)
    }

    fn open_connection(path: &Path) -> Result<Connection> {
        let conn = Connection::open(path)?;
        conn.busy_timeout(Duration::from_secs(5))?;
        conn.pragma_update(None, "foreign_keys", "ON")?;
        Ok(conn)
    }

    pub(super) fn write<T>(&self, op: impl FnOnce(&Transaction<'_>) -> Result<T>) -> Result<T> {
        let mut conn = self.connect()?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let value = op(&tx)?;
        tx.commit()?;
        self.collab.notify();
        Ok(value)
    }

    pub fn list_topics(&self, actor: &str) -> Result<Vec<TopicSummary>> {
        self.trusted(actor).list_topics()
    }

    pub fn read_topic(&self, actor: &str, id: &str) -> Result<TopicDocument> {
        self.trusted(actor).read_topic(id)
    }

    pub fn create_topic(&self, actor: &str, input: CreateTopic) -> Result<TopicDocument> {
        self.trusted(actor).create_topic(input)
    }

    pub fn save_topic(&self, actor: &str, input: SaveTopic) -> Result<TopicDocument> {
        self.trusted(actor).save_topic(input)
    }

    pub fn update_topic(&self, actor: &str, input: UpdateTopic) -> Result<TopicSummary> {
        self.trusted(actor).update_topic(input)
    }

    pub fn delete_topic(&self, actor: &str, id: &str, expected_revision: u64) -> Result<()> {
        self.trusted(actor).delete_topic(id, expected_revision)
    }
}

impl TopicAccess<'_> {
    pub fn list_topics(&self) -> Result<Vec<TopicSummary>> {
        self.read_user(|tx, actor| {
            let mut statement = tx.prepare(
                "SELECT id,name,icon,archived,revision,
                    (SELECT o.rowid FROM topic_operations o WHERE o.topic_id=topics.id AND o.revision=topics.revision)
                 FROM topics
                 WHERE deleted=0 AND (owner_id=?1 OR id IN
                    (SELECT topic_id FROM topic_members WHERE account_id=?1)) ORDER BY rowid",
            )?;
            let rows = statement.query_map([actor], summary)?;
            Ok(rows.collect::<rusqlite::Result<_>>()?)
        })
    }

    pub fn read_topic(&self, id: &str) -> Result<TopicDocument> {
        Ok(self.read_with_grant(id)?.document)
    }

    pub(super) fn read_with_grant(&self, id: &str) -> Result<GrantedTopic> {
        self.read_user(|tx, actor| {
            let (summary, role, grant_id) = authorize_with_grant(tx, actor, id, TopicRole::Viewer)?;
            Ok(GrantedTopic {
                document: document(tx, summary)?,
                role,
                grant_id,
            })
        })
    }

    pub fn create_topic(&self, input: CreateTopic) -> Result<TopicDocument> {
        validate_id(&input.id)?;
        validate_name(&input.name)?;
        let validated = anchors::validate(&input.text, &input.anchors)?;
        self.write_user(|tx, actor| {
            let created = tx.execute(
                "INSERT INTO topics(id,owner_id,name,icon,text,anchors) VALUES (?1,?2,?3,?4,?5,?6)
                 ON CONFLICT(id) DO NOTHING",
                params![
                    input.id,
                    actor,
                    input.name,
                    input.icon,
                    input.text,
                    validated.json
                ],
            )?;
            if created == 0 {
                return Err(TopicError::new("TOPIC_EXISTS", "主题标识已被使用。"));
            }
            register_tasks(tx, &input.id, &validated.json)?;
            super::archive::track(tx, &input.id, &input.anchors, &validated.archived, true)?;
            let mut summary = TopicSummary {
                update_order: 0,
                id: input.id,
                name: input.name,
                icon: input.icon,
                archived: false,
                revision: 1,
            };
            record(tx, actor, &mut summary, "create", None)?;
            Ok(TopicDocument {
                summary,
                text: input.text,
                anchors: input.anchors,
            })
        })
    }

    pub fn save_topic(&self, input: SaveTopic) -> Result<TopicDocument> {
        self.save_with_grant(input, None, &[])
    }

    pub(super) fn save_with_grant(
        &self,
        input: SaveTopic,
        expected_grant_id: Option<&str>,
        visuals: &[super::visuals::Snapshot],
    ) -> Result<TopicDocument> {
        validate_id(&input.operation_id)?;
        let mut hash = Sha256::new();
        serde_json::to_writer(&mut hash, &input).map_err(TopicError::storage)?;
        if let Some(grant) = expected_grant_id {
            hash.update(grant.as_bytes());
        }
        let digest = format!("{:x}", hash.finalize());
        self.write_user(|tx, actor| {
            let (mut summary, _, grant) =
                authorize_with_grant(tx, actor, &input.id, TopicRole::Editor)?;
            if expected_grant_id.is_some_and(|expected| expected != grant) {
                return Err(TopicError::new(
                    "TOPIC_CONFLICT",
                    "主题权限已变化，请确认草稿。",
                ));
            }
            let previous: Option<Option<String>> = tx.query_row(
                "SELECT CASE WHEN topic_id=?2 AND actor_id=?3 AND request_hash=?4 THEN summary END
                 FROM topic_operations WHERE operation_id=?1",
                params![input.operation_id, input.id, actor, digest],
                |row| row.get(0),
            ).optional()?;
            if let Some(previous) = previous {
                let json = previous
                    .ok_or_else(|| TopicError::invalid("保存操作标识已被其他请求使用。"))?;
                summary = serde_json::from_str(&json).map_err(TopicError::storage)?;
            } else {
                advance(&mut summary, input.expected_revision)?;
                let validated = anchors::validate(&input.text, &input.anchors)?;
                super::scope::check_save(tx, &input)?;
                register_tasks(tx, &input.id, &validated.json)?;
                super::archive::track(tx, &input.id, &input.anchors, &validated.archived, false)?;
                tx.execute(
                    "UPDATE topics SET revision=?2,text=?3,anchors=?4 WHERE id=?1",
                    params![input.id, summary.revision, input.text, validated.json],
                )?;
                super::visuals::update_pending(tx, &input, visuals)?;
                record(
                    tx,
                    actor,
                    &mut summary,
                    "save",
                    Some((&input.operation_id, &digest)),
                )?;
            }
            Ok(TopicDocument {
                summary,
                text: input.text,
                anchors: input.anchors,
            })
        })
    }

    pub fn update_topic(&self, input: UpdateTopic) -> Result<TopicSummary> {
        self.write_user(|tx, actor| {
            let (mut summary, role) = authorize(tx, actor, &input.id, TopicRole::Editor)?;
            if input.archived != summary.archived {
                role.require(TopicRole::Owner)?;
                super::scope::ensure_idle(tx, &input.id)?;
            }
            advance(&mut summary, input.expected_revision)?;
            validate_name(&input.name)?;
            summary.name = input.name;
            if let Some(icon) = input.icon {
                if icon.as_ref().is_some_and(|value| value.trim().is_empty()) {
                    return Err(TopicError::invalid("图标不能为空白字符串。"));
                }
                summary.icon = icon;
            }
            summary.archived = input.archived;
            tx.execute(
                "UPDATE topics SET revision=?2,name=?3,icon=?4,archived=?5 WHERE id=?1",
                params![
                    summary.id,
                    summary.revision,
                    summary.name,
                    summary.icon,
                    summary.archived
                ],
            )?;
            record(tx, actor, &mut summary, "update", None)?;
            Ok(summary)
        })
    }

    pub fn delete_topic(&self, id: &str, expected_revision: u64) -> Result<()> {
        self.write_user(|tx, actor| delete_topic(tx, actor, id, expected_revision))
    }
}

pub(super) fn delete_topic(
    tx: &Transaction<'_>,
    actor: &str,
    id: &str,
    expected_revision: u64,
) -> Result<()> {
    let (mut summary, _) = authorize(tx, actor, id, TopicRole::Owner)?;
    super::scope::ensure_idle(tx, id)?;
    advance(&mut summary, expected_revision)?;
    tx.execute(
        "UPDATE topics SET revision=?2,deleted=1,name='',icon=NULL,text='',anchors='[]'
         WHERE id=?1",
        params![id, summary.revision],
    )?;
    tx.execute(
        "UPDATE topic_operations SET summary=NULL,request_hash=NULL WHERE topic_id=?1",
        [id],
    )?;
    tx.execute("DELETE FROM topic_members WHERE topic_id=?1", [id])?;
    tx.execute("DELETE FROM topic_archive WHERE topic_id=?1", [id])?;
    record(tx, actor, &mut summary, "delete", None)
}

pub(super) fn document(tx: &Transaction<'_>, summary: TopicSummary) -> Result<TopicDocument> {
    let (text, json): (String, String) = tx.query_row(
        "SELECT text,anchors FROM topics WHERE id=?1",
        [&summary.id],
        |row| Ok((row.get(0)?, row.get(1)?)),
    )?;
    let anchors = serde_json::from_str(&json).map_err(TopicError::storage)?;
    Ok(TopicDocument {
        summary,
        text,
        anchors,
    })
}

pub(super) fn summary(row: &Row<'_>) -> rusqlite::Result<TopicSummary> {
    Ok(TopicSummary {
        id: row.get(0)?,
        name: row.get(1)?,
        icon: row.get(2)?,
        archived: row.get(3)?,
        revision: row.get(4)?,
        update_order: row.get::<_, Option<u64>>(5)?.unwrap_or_default(),
    })
}

fn validate_name(name: &str) -> Result<()> {
    if name.trim().is_empty() {
        return Err(TopicError::invalid("主题名称不能为空。"));
    }
    Ok(())
}

pub(super) fn authorize(
    tx: &Transaction<'_>,
    actor: &str,
    id: &str,
    required: TopicRole,
) -> Result<(TopicSummary, TopicRole)> {
    let (topic, role, _) = authorize_with_grant(tx, actor, id, required)?;
    Ok((topic, role))
}

fn authorize_with_grant(
    tx: &Transaction<'_>,
    actor: &str,
    id: &str,
    required: TopicRole,
) -> Result<(TopicSummary, TopicRole, String)> {
    validate_id(id)?;
    let (topic, role, grant): (TopicSummary, Option<String>, Option<String>) = tx
        .query_row(
            "SELECT t.id,t.name,t.icon,t.archived,t.revision,
                    (SELECT o.rowid FROM topic_operations o WHERE o.topic_id=t.id AND o.revision=t.revision),
                    CASE WHEN t.owner_id=?2 THEN 'owner' ELSE m.role END,
                    CASE WHEN t.owner_id=?2 THEN 'owner' ELSE m.grant_id END
             FROM topics t LEFT JOIN topic_members m ON m.topic_id=t.id AND m.account_id=?2
             WHERE t.id=?1 AND t.deleted=0",
            params![id, actor],
            |row| Ok((summary(row)?, row.get(6)?, row.get(7)?)),
        )
        .optional()?
        .ok_or_else(|| TopicError::new("TOPIC_NOT_FOUND", "主题不存在。"))?;
    let role = TopicRole::parse(role.as_deref())?;
    role.require(required)?;
    Ok((topic, role, grant.ok_or_else(super::accounts::forbidden)?))
}

pub(super) fn advance(summary: &mut TopicSummary, expected: u64) -> Result<()> {
    if summary.revision != expected {
        return Err(TopicError::new(
            "TOPIC_CONFLICT",
            "主题已更新，请保留草稿并重新读取。",
        ));
    }
    summary.revision += 1;
    Ok(())
}

fn register_tasks(tx: &Transaction<'_>, topic_id: &str, json: &str) -> Result<()> {
    let reused: bool = tx.query_row(
        "SELECT EXISTS(SELECT 1 FROM json_each(?1) a
         JOIN topic_task_ids t ON t.id=json_extract(a.value,'$.id') WHERE t.topic_id<>?2)",
        params![json, topic_id],
        |row| row.get(0),
    )?;
    if reused {
        return Err(TopicError::invalid("待办标识已属于其他主题。"));
    }
    tx.execute(
        "INSERT OR IGNORE INTO topic_task_ids(id,topic_id)
        SELECT json_extract(value,'$.id'),?2 FROM json_each(?1)",
        params![json, topic_id],
    )?;
    Ok(())
}

pub(super) fn record(
    tx: &Transaction<'_>,
    actor: &str,
    summary: &mut TopicSummary,
    kind: &str,
    save: Option<(&str, &str)>,
) -> Result<()> {
    // 同一写事务内分配操作序号，使保存回执、幂等重放和列表使用相同顺序。
    summary.update_order = tx.query_row(
        "SELECT COALESCE(MAX(rowid), 0) + 1 FROM topic_operations",
        [],
        |row| row.get(0),
    )?;
    let (operation_id, request_hash) = save.unzip();
    let json = save
        .map(|_| serde_json::to_string(summary))
        .transpose()
        .map_err(TopicError::storage)?;
    tx.execute(
        "INSERT INTO topic_operations
         (topic_id,revision,actor_id,kind,operation_id,request_hash,summary,rowid)
         VALUES(?1,?2,?3,?4,?5,?6,?7,?8)",
        params![
            summary.id,
            summary.revision,
            actor,
            kind,
            operation_id,
            request_hash,
            json,
            summary.update_order
        ],
    )?;
    Ok(())
}
