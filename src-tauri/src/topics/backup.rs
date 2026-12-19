mod settings;
#[cfg(test)]
mod tests;

use super::{anchors, assets, validate_id, Result, TaskAnchor, TopicError, TopicRepository};
use crate::{canvas_assets, storage};
use rusqlite::{Connection, TransactionBehavior};
use serde::Serialize;
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{
    collections::HashSet,
    fs, io,
    path::{Path, PathBuf},
    sync::{
        atomic::{AtomicU64, Ordering},
        Arc, Mutex, RwLock,
    },
    time::{SystemTime, UNIX_EPOCH},
};

const DAY: u64 = 86_400_000;
const KEEP_AUTOMATIC: usize = 7;
const TABLES: &[&str] = &[
    "topics",
    "topic_task_ids",
    "topic_operations",
    "comments",
    "topic_comments",
    "topic_comment_likes",
    "delegations",
    "topic_delegations",
    "delegation_events",
    "comment_images",
    "topic_archive",
];

#[derive(Debug, Serialize)]
#[serde(rename_all = "camelCase")]
pub(crate) struct Backup {
    pub(super) id: String,
    created_at: u64,
    size: u64,
    automatic: bool,
}

impl Backup {
    fn parse(id: &str, size: u64) -> Option<Self> {
        let mut fields = id.split('-');
        let automatic = match fields.next()? {
            "a" => true,
            "m" => false,
            _ => return None,
        };
        let timestamp = fields.next()?;
        let created_at = timestamp.parse::<u64>().ok()?;
        let hash = fields.next()?;
        if created_at.to_string() != timestamp || !is_digest(hash) || fields.next().is_some() {
            return None;
        }
        Some(Self {
            id: id.into(),
            created_at,
            size,
            automatic,
        })
    }
}

pub(crate) struct LocalStore {
    pub(super) repo: TopicRepository,
    root: PathBuf,
    file_gate: Arc<Mutex<()>>,
    jobs: Mutex<()>,
    writers: RwLock<()>,
    next_check: AtomicU64,
}

pub(crate) fn open(root: PathBuf, file_gate: Arc<Mutex<()>>) -> Result<Arc<LocalStore>> {
    let topics = root.join("topics");
    ensure_directory(&topics)?;
    Ok(Arc::new(LocalStore {
        repo: TopicRepository::open(topics.join("local.sqlite3"))?,
        root,
        file_gate,
        jobs: Mutex::new(()),
        writers: RwLock::new(()),
        next_check: AtomicU64::new(0),
    }))
}

fn ensure_directory(path: &Path) -> Result<()> {
    fs::create_dir_all(path)?;
    let metadata = fs::symlink_metadata(path)?;
    if !metadata.is_dir() || canvas_assets::is_link(&metadata) {
        return Err(TopicError::invalid("主题存储目录不能是链接。"));
    }
    Ok(())
}

fn now() -> u64 {
    SystemTime::now()
        .duration_since(UNIX_EPOCH)
        .unwrap_or_default()
        .as_millis() as u64
}

fn invalid() -> TopicError {
    TopicError::invalid("主题备份损坏或与当前版本不兼容。")
}

fn is_digest(hash: &str) -> bool {
    hash.len() == 64
        && hash
            .bytes()
            .all(|b| b.is_ascii_digit() || (b'a'..=b'f').contains(&b))
}

fn digest(path: &Path) -> Result<String> {
    let mut hash = Sha256::new();
    io::copy(&mut fs::File::open(path)?, &mut hash)?;
    Ok(format!("{:x}", hash.finalize()))
}

impl LocalStore {
    pub(crate) fn start_archive_cleanup(self: &Arc<Self>) {
        let store = Arc::clone(self);
        tauri::async_runtime::spawn(super::archive::maintain(move |time| {
            if store.mutate(|repo| repo.clean_archives(time))? > 0 {
                store.schedule();
            }
            Ok(())
        }));
    }

    pub(super) fn mutate<T>(
        &self,
        operation: impl FnOnce(&TopicRepository) -> Result<T>,
    ) -> Result<T> {
        let _writer = self
            .writers
            .try_read()
            .map_err(|_| TopicError::new("TOPIC_LOCKED", "正在恢复主题，请稍后重新加载。"))?;
        operation(&self.repo)
    }

    fn directory(&self) -> Result<PathBuf> {
        let topics = self.root.join("topics");
        ensure_directory(&topics)?;
        let directory = topics.join("backups");
        ensure_directory(&directory)?;
        Ok(directory)
    }

    pub(super) fn list(&self) -> Result<Vec<Backup>> {
        let mut backups = Vec::new();
        for entry in fs::read_dir(self.directory()?)? {
            let entry = entry?;
            let name = entry.file_name();
            let Some(id) = name.to_str().and_then(|s| s.strip_suffix(".sqlite3")) else {
                continue;
            };
            let metadata = entry.metadata()?;
            if metadata.is_file() && !canvas_assets::is_link(&metadata) {
                if let Some(backup) = Backup::parse(id, metadata.len()) {
                    backups.push(backup);
                }
            }
        }
        backups.sort_by_key(|item| std::cmp::Reverse(item.created_at));
        Ok(backups)
    }

    pub(super) fn schedule(self: &Arc<Self>) {
        let time = now();
        let next = self.next_check.load(Ordering::Relaxed);
        if time < next
            || self
                .next_check
                .compare_exchange(next, u64::MAX, Ordering::Relaxed, Ordering::Relaxed)
                .is_err()
        {
            return;
        }
        let store = Arc::clone(self);
        tauri::async_runtime::spawn_blocking(move || {
            let next = match store.automatic(time) {
                Ok(()) => (time / DAY + 1) * DAY,
                Err(error) => {
                    eprintln!("主题自动备份失败：{}", error.message);
                    time + 3_600_000
                }
            };
            store.next_check.store(next, Ordering::Relaxed);
        });
    }

    fn automatic(&self, time: u64) -> Result<()> {
        let _job = self.jobs.lock().map_err(TopicError::storage)?;
        let backups = self.list()?;
        let automatic = backups.iter().filter(|item| item.automatic);
        if automatic
            .clone()
            .any(|item| item.created_at / DAY == time / DAY)
        {
            return Ok(());
        }
        self.create(true, time)?;
        let directory = self.directory()?;
        for old in automatic.skip(KEEP_AUTOMATIC - 1) {
            fs::remove_file(directory.join(format!("{}.sqlite3", old.id)))?;
        }
        Ok(())
    }

    pub(super) fn manual(&self) -> Result<Backup> {
        let _job = self.jobs.lock().map_err(TopicError::storage)?;
        self.create(false, now())
    }

    fn config(&self) -> Result<Option<Value>> {
        let path = self.root.join("config.json");
        match fs::symlink_metadata(&path) {
            Ok(meta) if canvas_assets::is_link(&meta) || !meta.is_file() => return Err(invalid()),
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(None),
            Err(e) => return Err(e.into()),
        }
        storage::load_json(&path).map_err(|e| TopicError::storage(e.message))
    }

    fn create(&self, automatic: bool, time: u64) -> Result<Backup> {
        let directory = self.directory()?;
        let file = tempfile::NamedTempFile::new_in(&directory)?;
        {
            let mut conn = self.repo.connect()?;
            conn.execute(
                "ATTACH DATABASE ? AS snapshot",
                [file.path().to_str().ok_or_else(invalid)?],
            )?;
            let tx = conn.transaction()?;
            // 第一次读取固定 WAL 视图。新附件先于正文发布且不可变，可以在事务后半段逐张读。
            let tables = tables(&tx, "main")?;
            tx.execute_batch(
                "CREATE TABLE snapshot.topics AS SELECT * FROM main.topics WHERE owner_id='local'",
            )?;
            for table in &tables[1..] {
                tx.execute_batch(&format!(
                    "CREATE TABLE snapshot.{table} AS SELECT * FROM main.{table}
                     WHERE topic_id IN (SELECT id FROM snapshot.topics)"
                ))?;
            }
            tx.execute_batch(
                "CREATE TABLE snapshot.metadata(version INTEGER, settings TEXT);
                 CREATE TABLE snapshot.images(id TEXT, mime TEXT, bytes BLOB);
                 CREATE TABLE snapshot.image_topics(topic_id TEXT, asset_id TEXT);",
            )?;
            let preferences = settings::project(self.config()?.as_ref())?;
            tx.execute(
                "INSERT INTO snapshot.metadata VALUES(1, ?)",
                [preferences.to_string()],
            )?;
            self.copy_images(&tx)?;
            validate(&tx)?;
            tx.commit()?;
        }
        file.as_file().sync_all()?;
        let size = file.as_file().metadata()?.len();
        let kind = if automatic { "a" } else { "m" };
        let id = format!("{kind}-{time}-{}", digest(file.path())?);
        let path = directory.join(format!("{id}.sqlite3"));
        file.persist_noclobber(&path).map_err(|e| e.error)?;
        storage::sync_parent(&path).map_err(|e| TopicError::storage(e.message))?;
        Ok(Backup {
            id,
            created_at: time,
            size,
            automatic,
        })
    }

    fn copy_images(&self, conn: &Connection) -> Result<()> {
        let document = self.root.join("topics/local.sqlite3");
        let directory = document.with_file_name(".assets");
        match fs::symlink_metadata(&directory) {
            Ok(meta) if canvas_assets::is_link(&meta) || !meta.is_dir() => return Err(invalid()),
            Ok(_) => (),
            Err(e) if e.kind() == io::ErrorKind::NotFound => return Ok(()),
            Err(e) => return Err(e.into()),
        }
        let mut topics = conn.prepare(
            "SELECT id,text FROM snapshot.topics WHERE deleted=0 AND
            (instr(text,'canvas')>0 OR id IN (SELECT topic_id FROM snapshot.comment_images))",
        )?;
        let mut uploaded = conn
            .prepare("SELECT 1 FROM main.topic_asset_uploads WHERE topic_id=?1 AND asset_id=?2")?;
        let mut insert = conn.prepare("INSERT INTO snapshot.images VALUES(?1, ?2, ?3)")?;
        let mut link = conn.prepare("INSERT INTO snapshot.image_topics VALUES(?1, ?2)")?;
        let mut copied = HashSet::new();
        let mut rows = topics.query([])?;
        while let Some(row) = rows.next()? {
            let topic: String = row.get(0)?;
            let mut linked = HashSet::new();
            let mut assets = assets::referenced_assets(&row.get::<_, String>(1)?);
            let mut comments =
                conn.prepare("SELECT images FROM snapshot.comment_images WHERE topic_id=?1")?;
            for raw in comments.query_map([&topic], |r| r.get::<_, String>(0))? {
                let images: Vec<super::visuals::Snapshot> =
                    serde_json::from_str(&raw?).map_err(|_| invalid())?;
                for image in images {
                    assets.push(image.preview);
                    assets.extend(image.original);
                }
            }
            for asset in assets {
                if !linked.insert(asset.id.clone()) || !uploaded.exists([&topic, &asset.id])? {
                    continue;
                }
                if !copied.contains(&asset.id) {
                    let bytes = match canvas_assets::read(&document, &asset) {
                        Ok(bytes) => bytes,
                        Err(error) if error.code == "FILE_NOT_FOUND" => continue,
                        Err(error) => return Err(TopicError::storage(error.message)),
                    };
                    insert.execute(rusqlite::params![asset.id, asset.mime_type, bytes])?;
                    copied.insert(asset.id.clone());
                }
                link.execute([&topic, &asset.id])?;
            }
        }
        Ok(())
    }

    pub(super) fn restore(&self, id: &str) -> Result<()> {
        let _job = self.jobs.lock().map_err(TopicError::storage)?;
        Backup::parse(id, 0).ok_or_else(invalid)?;
        let path = self.directory()?.join(format!("{id}.sqlite3"));
        let meta = fs::symlink_metadata(&path)?;
        if !meta.is_file() || canvas_assets::is_link(&meta) || !id.ends_with(&digest(&path)?) {
            return Err(invalid());
        }
        let mut conn = self.repo.connect()?;
        let mut uri = url::Url::from_file_path(&path).map_err(|_| invalid())?;
        uri.set_query(Some("mode=ro&immutable=1"));
        conn.execute("ATTACH DATABASE ? AS snapshot", [uri.as_str()])?;
        conn.pragma_update(None, "trusted_schema", false)?;
        let settings = validate(&conn)?;
        let _exclusive = self.writers.write().map_err(TopicError::storage)?;
        let _files = self.file_gate.lock().map_err(TopicError::storage)?;
        let tx = conn.transaction_with_behavior(TransactionBehavior::Immediate)?;
        let active_tables = tables(&tx, "main")?;
        let snapshot_tables = tables(&tx, "snapshot")?;
        let before_archive = active_tables
            .strip_suffix(&["topic_archive"])
            .unwrap_or(&active_tables);
        let before_images = before_archive
            .strip_suffix(&["comment_images"])
            .unwrap_or(before_archive);
        if active_tables != snapshot_tables
            && snapshot_tables != TABLES[..3]
            && snapshot_tables != before_archive
            && snapshot_tables != before_images
        {
            return Err(invalid());
        }
        for table in &snapshot_tables {
            let compatible: bool = tx.query_row(
                "SELECT (SELECT json_group_array(name) FROM pragma_table_info(?1, 'main')) =
                        (SELECT json_group_array(name) FROM pragma_table_info(?1, 'snapshot'))",
                [table],
                |r| r.get(0),
            )?;
            if !compatible {
                return Err(invalid());
            }
        }
        let previous = self.config()?;
        let merged = settings::merge(previous.as_ref(), settings)?;
        // 持有活跃库写锁期间，另一个连接仍能从 WAL 读取最后一次提交的完整状态。
        self.create(false, now())?;
        tx.pragma_update(None, "defer_foreign_keys", true)?;
        restore_topics(&tx, &active_tables[1..], &snapshot_tables[1..])?;
        if tx.prepare("PRAGMA main.foreign_key_check")?.exists([])? {
            return Err(invalid());
        }
        self.restore_images(&tx)?;
        let config = self.root.join("config.json");
        if previous == merged {
            tx.commit()?;
            return Ok(());
        }
        let result = save_config(&config, merged.as_ref())
            .and_then(|_| tx.commit().map_err(TopicError::from));
        if result.is_err() {
            save_config(&config, previous.as_ref())?;
        }
        result
    }

    fn restore_images(&self, conn: &Connection) -> Result<()> {
        let document = self.root.join("topics/local.sqlite3");
        let mut stmt = conn.prepare("SELECT id, mime, bytes FROM snapshot.images")?;
        let mut rows = stmt.query([])?;
        while let Some(row) = rows.next()? {
            let id: String = row.get(0)?;
            let mime: String = row.get(1)?;
            let bytes = row.get_ref(2)?.as_blob().map_err(|_| invalid())?;
            if bytes.len() > canvas_assets::MAX_IMAGE_BYTES || storage::fingerprint(bytes) != id {
                return Err(invalid());
            }
            canvas_assets::put(&document, bytes, &mime)
                .map_err(|e| TopicError::storage(e.message))?;
        }
        if conn
            .prepare(
                "SELECT 1 FROM snapshot.sqlite_schema WHERE type='table' AND name='image_topics'",
            )?
            .exists([])?
        {
            conn.execute_batch(
                "INSERT OR IGNORE INTO main.topic_asset_uploads(topic_id,asset_id)
                 SELECT l.topic_id,l.asset_id FROM snapshot.image_topics l
                 JOIN snapshot.topics t ON t.id=l.topic_id
                 JOIN snapshot.images i ON i.id=l.asset_id
                 WHERE t.owner_id='local' AND t.deleted=0",
            )?;
        }
        Ok(())
    }
}

fn restore_topics(conn: &Connection, children: &[&str], snapshot: &[&str]) -> Result<()> {
    if conn
        .prepare(
            "SELECT 1 FROM snapshot.topics s JOIN main.topics t USING(id)
         WHERE s.owner_id='local' AND t.owner_id<>'local'",
        )?
        .exists([])?
    {
        return Err(invalid());
    }
    conn.execute(
        "DELETE FROM topic_inbox WHERE topic_id IN
        (SELECT id FROM main.topics WHERE owner_id='local')",
        [],
    )?;
    conn.execute_batch("DELETE FROM discussion_agents WHERE topic_id IN (SELECT id FROM topics WHERE owner_id='local');
        DELETE FROM discussion_sync WHERE task IN (SELECT id FROM topic_task_ids WHERE topic_id IN
        (SELECT id FROM topics WHERE owner_id='local'));")?;
    for table in children.iter().rev() {
        if *table == "topic_task_ids" {
            continue;
        }
        conn.execute_batch(&format!(
            "DELETE FROM main.{table}
             WHERE topic_id IN (SELECT id FROM main.topics WHERE owner_id='local')"
        ))?;
    }
    conn.execute_batch(
        "DELETE FROM main.topic_members WHERE topic_id IN (
            SELECT id FROM main.topics WHERE owner_id='local' AND
              (deleted=1 OR id NOT IN (SELECT id FROM snapshot.topics WHERE owner_id='local' AND deleted=0))
         );
         UPDATE main.topics SET deleted=1, revision=revision+1, name='', icon=NULL, text='', anchors='[]'
         WHERE owner_id='local' AND id NOT IN (SELECT id FROM snapshot.topics WHERE owner_id='local');
         INSERT INTO main.topics(id,owner_id,name,icon,archived,revision,text,anchors,deleted)
         SELECT id,owner_id,name,icon,archived,revision+1,text,anchors,deleted
         FROM snapshot.topics WHERE owner_id='local'
         ON CONFLICT(id) DO UPDATE SET
             revision=max(topics.revision+1,excluded.revision), name=excluded.name,
             icon=excluded.icon, archived=excluded.archived, text=excluded.text,
             anchors=excluded.anchors, deleted=excluded.deleted;",
    )?;
    conn.execute_batch(
        "INSERT INTO main.topic_task_ids(id,topic_id)
         SELECT id,topic_id FROM snapshot.topic_task_ids
         WHERE topic_id IN (SELECT id FROM snapshot.topics WHERE owner_id='local')
         EXCEPT SELECT id,topic_id FROM main.topic_task_ids;",
    )?;
    for table in snapshot {
        if *table == "topic_task_ids" {
            continue;
        }
        conn.execute_batch(&format!(
            "INSERT INTO main.{table} SELECT * FROM snapshot.{table}
             WHERE topic_id IN (SELECT id FROM snapshot.topics WHERE owner_id='local')"
        ))?;
    }
    conn.execute_batch(
        "DELETE FROM discussion_changes WHERE task IN (SELECT id FROM topic_task_ids WHERE topic_id IN
        (SELECT id FROM topics WHERE owner_id='local'));
        INSERT INTO delegation_events(topic_id,assignment_id,actor,state,created_at,reason)
         SELECT topic_id,id,'local','force_ended',unixepoch()*1000,'备份恢复，未确认停止'
         FROM topic_delegations WHERE state IN ('pending','running','cancelling','delivered')
           AND topic_id IN (SELECT id FROM main.topics WHERE owner_id='local');
         UPDATE topic_delegations SET state='force_ended', fence=fence+1, updated_at=unixepoch()*1000
         WHERE state IN ('pending','running','cancelling','delivered')
           AND topic_id IN (SELECT id FROM main.topics WHERE owner_id='local');
         UPDATE main.topic_operations SET summary=NULL, request_hash=NULL
         WHERE topic_id IN (SELECT id FROM main.topics WHERE owner_id='local');
         INSERT INTO main.topic_operations(topic_id,revision,actor_id,kind)
         SELECT id,revision,owner_id,'restore' FROM main.topics WHERE owner_id='local';",
    )?;
    Ok(())
}

fn save_config(path: &Path, value: Option<&Value>) -> Result<()> {
    if let Some(value) = value {
        storage::save_json(path, value).map_err(|e| TopicError::storage(e.message))?;
    } else if path.try_exists()? {
        fs::remove_file(path)?;
    }
    Ok(())
}

fn tables(conn: &Connection, schema: &str) -> Result<Vec<&'static str>> {
    let mut stmt = conn.prepare(&format!(
        "SELECT 1 FROM {schema}.sqlite_schema WHERE type='table' AND name=?"
    ))?;
    let mut result = Vec::new();
    for &table in TABLES {
        if stmt.exists([table])? {
            result.push(table);
        }
    }
    if !result.starts_with(&TABLES[..3]) {
        return Err(invalid());
    }
    Ok(result)
}

fn validate(conn: &Connection) -> Result<Value> {
    let integrity: String =
        conn.query_row("PRAGMA snapshot.integrity_check", [], |row| row.get(0))?;
    if integrity != "ok"
        || conn
            .prepare("SELECT 1 FROM snapshot.sqlite_schema WHERE type!='table'")?
            .exists([])?
    {
        return Err(invalid());
    }
    let raw: String = conn.query_row(
        "SELECT settings FROM snapshot.metadata WHERE version=1 AND (SELECT count(*) FROM snapshot.metadata)=1",
        [],
        |r| r.get(0),
    )?;
    let config: Value = serde_json::from_str(&raw).map_err(|_| invalid())?;
    if settings::project(Some(&config))? != config {
        return Err(invalid());
    }
    let mut stmt = conn.prepare("SELECT id, text, anchors FROM snapshot.topics")?;
    let mut rows = stmt.query([])?;
    while let Some(row) = rows.next()? {
        validate_id(&row.get::<_, String>(0)?)?;
        let text: String = row.get(1)?;
        let anchors: Vec<TaskAnchor> =
            serde_json::from_str(&row.get::<_, String>(2)?).map_err(|_| invalid())?;
        anchors::validate(&text, &anchors)?;
    }
    Ok(config)
}
