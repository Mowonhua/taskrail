use super::{
    accounts::forbidden, anchors, repository::authorize, validate_id, Result, TopicAccess,
    TopicError, TopicRepository, TopicRole,
};
use crate::{
    canvas_assets::{self, CanvasAsset, MAX_IMAGE_BYTES},
    storage,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::params;
use serde::{Deserialize, Serialize};
use serde_json::Value;
use std::{
    collections::HashSet,
    sync::Mutex,
    time::{Duration, Instant},
};

const CHUNK_BYTES: usize = 256 * 1024;
const MAX_UPLOADS: usize = 16;
const MAX_PENDING_BYTES: usize = 64 * 1024 * 1024;
const UPLOAD_TTL: Duration = Duration::from_secs(60);

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct UploadChunk {
    topic: String,
    upload_id: String,
    id: String,
    mime_type: String,
    size: usize,
    offset: usize,
    base64: String,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
pub(super) struct Receipt {
    next_offset: usize,
    #[serde(skip_serializing_if = "Option::is_none")]
    asset: Option<CanvasAsset>,
}

#[derive(Serialize)]
pub(super) struct Download {
    asset: CanvasAsset,
    base64: String,
}

#[derive(Default)]
pub(super) struct Uploads(Mutex<Vec<Upload>>);

struct Upload {
    session: Option<[u8; 32]>,
    actor: String,
    chunk: UploadChunk,
    bytes: Vec<u8>,
    expires: Instant,
}

fn invalid() -> TopicError {
    TopicError::invalid("画布图片格式、大小、分块顺序或摘要无效，请从头上传。")
}

impl UploadChunk {
    fn decode(&mut self) -> Result<Vec<u8>> {
        validate_id(&self.upload_id)?;
        if self.id.len() != 64
            || !self
                .id
                .bytes()
                .all(|c| c.is_ascii_hexdigit() && !c.is_ascii_uppercase())
            || !matches!(
                self.mime_type.as_str(),
                "image/png" | "image/jpeg" | "image/webp"
            )
            || self.size > MAX_IMAGE_BYTES
            || self.offset >= self.size
            || self.base64.len() > CHUNK_BYTES.div_ceil(3) * 4
        {
            return Err(invalid());
        }
        let bytes = STANDARD
            .decode(std::mem::take(&mut self.base64))
            .map_err(|_| invalid())?;
        if bytes.is_empty() || bytes.len() > CHUNK_BYTES || bytes.len() > self.size - self.offset {
            return Err(invalid());
        }
        Ok(bytes)
    }
}

impl Uploads {
    fn append(
        &self,
        session: Option<[u8; 32]>,
        actor: &str,
        mut chunk: UploadChunk,
    ) -> Result<(usize, Option<Upload>)> {
        let bytes = chunk.decode()?;
        let now = Instant::now();
        let mut active = self.0.lock().map_err(TopicError::storage)?;
        active.retain(|u| u.expires > now);
        let existing = active.iter().position(|u| {
            u.session == session
                && u.actor == actor
                && u.chunk.topic == chunk.topic
                && u.chunk.upload_id == chunk.upload_id
        });
        let index = if chunk.offset == 0 {
            if let Some(index) = existing {
                active.swap_remove(index);
            }
            let reserved: usize = active.iter().map(|u| u.chunk.size).sum();
            if active.len() >= MAX_UPLOADS || reserved + chunk.size > MAX_PENDING_BYTES {
                return Err(TopicError::new(
                    "TOPIC_LOCKED",
                    "同时上传的图片过多，请稍后重试。",
                ));
            }
            active.push(Upload {
                session,
                actor: actor.into(),
                bytes: Vec::with_capacity(chunk.size),
                expires: now + UPLOAD_TTL,
                chunk,
            });
            active.len() - 1
        } else {
            let index = existing.ok_or_else(invalid)?;
            let upload = &active[index];
            if upload.bytes.len() != chunk.offset
                || upload.chunk.size != chunk.size
                || upload.chunk.id != chunk.id
                || upload.chunk.mime_type != chunk.mime_type
            {
                return Err(invalid());
            }
            index
        };
        let upload = &mut active[index];
        upload.bytes.extend_from_slice(&bytes);
        upload.expires = now + UPLOAD_TTL;
        let next = upload.bytes.len();
        let done = next == upload.chunk.size;
        Ok((next, done.then(|| active.swap_remove(index))))
    }
}

impl TopicAccess<'_> {
    pub(super) fn put_topic_asset(&self, chunk: UploadChunk) -> Result<Receipt> {
        let (next_offset, complete) = self.read_user(|tx, actor| {
            authorize(tx, actor, &chunk.topic, TopicRole::Editor)?;
            self.repo.uploads.append(self.session_hash(), actor, chunk)
        })?;
        let Some(upload) = complete else {
            return Ok(Receipt {
                next_offset,
                asset: None,
            });
        };
        if storage::fingerprint(&upload.bytes) != upload.chunk.id {
            return Err(invalid());
        }
        let asset = self.write_user(|tx, actor| {
            authorize(tx, actor, &upload.chunk.topic, TopicRole::Editor)?;
            let asset = canvas_assets::put(&self.repo.path, &upload.bytes, &upload.chunk.mime_type)
                .map_err(|error| match error.code {
                    "CANVAS_ASSET_INVALID" => invalid(),
                    _ => TopicError::storage(error.message),
                })?;
            tx.execute(
                "INSERT OR IGNORE INTO topic_asset_uploads(topic_id,asset_id) VALUES (?1,?2)",
                params![upload.chunk.topic, asset.id],
            )?;
            Ok(asset)
        })?;
        Ok(Receipt {
            next_offset,
            asset: Some(asset),
        })
    }

    pub(super) fn read_topic_asset(&self, topic: &str, id: &str) -> Result<Download> {
        self.read_user(|tx, actor| {
            authorize(tx, actor, topic, TopicRole::Viewer)?;
            let uploaded: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM topic_asset_uploads WHERE topic_id=?1 AND asset_id=?2)",
                params![topic, id], |row| row.get(0),
            )?;
            if !uploaded {
                return Err(forbidden());
            }
            let text: String = tx.query_row("SELECT text FROM topics WHERE id=?1", [topic], |r| r.get(0))?;
            let asset = referenced_assets(&text).into_iter().find(|asset| asset.id == id).ok_or_else(forbidden)?;
            let bytes = canvas_assets::read(&self.repo.path, &asset)
                .map_err(|error| TopicError::storage(error.message))?;
            Ok(Download { asset, base64: STANDARD.encode(bytes) })
        })
    }
}

// 旧版在本机目录直接写图片。只从未被其他账户编辑的本机正文补登记，
// 任一主题已有上传记录的摘要都不能靠另一篇正文认领。
pub(super) fn register_legacy_images(repo: &TopicRepository) -> Result<()> {
    repo.write(|tx| {
        let mut uploads = tx.prepare("SELECT DISTINCT asset_id FROM topic_asset_uploads")?;
        let registered = uploads.query_map([], |r| r.get::<_, String>(0))?
            .collect::<rusqlite::Result<HashSet<_>>>()?;
        let mut topics = tx.prepare(
            "SELECT id,text FROM topics t WHERE owner_id='local' AND deleted=0
             AND instr(text,'canvas')>0 AND NOT EXISTS (
                SELECT 1 FROM topic_operations WHERE topic_id=t.id AND (actor_id<>'local' OR kind='restore')
             )",
        )?;
        let mut rows = topics.query([])?;
        let mut insert = tx.prepare(
            "INSERT OR IGNORE INTO topic_asset_uploads(topic_id,asset_id) VALUES (?1,?2)",
        )?;
        while let Some(row) = rows.next()? {
            let topic: String = row.get(0)?;
            for asset in referenced_assets(&row.get::<_, String>(1)?) {
                if !registered.contains(&asset.id) && canvas_assets::read(&repo.path, &asset).is_ok() {
                    insert.execute(params![topic, asset.id])?;
                }
            }
        }
        Ok(())
    })
}

pub(super) fn referenced_assets(text: &str) -> Vec<CanvasAsset> {
    let mut assets = Vec::new();
    anchors::visit_canvases(text, |source| {
        if let Some(files) = canvas_files(source) {
            assets.extend(files);
        }
    });
    assets
}

// 对齐前端 parseCanvasDocument，只接受完整的版本 1 快照，保留撤销需要的文件引用。
fn canvas_files(source: &str) -> Option<Vec<CanvasAsset>> {
    let canvas = serde_json::from_str::<Value>(source).ok()?;
    if canvas["version"] != 1 || canvas["id"].as_str()?.is_empty() || !canvas["title"].is_string() {
        return None;
    }
    let files = canvas["files"].as_object()?;
    let mut assets = Vec::with_capacity(files.len());
    for value in files.values() {
        if value.get("dataURL").is_some() {
            return None;
        }
        let file = CanvasAsset::deserialize(value).ok()?;
        canvas_assets::validate_asset(&file).ok()?;
        assets.push(file);
    }
    let mut ids = HashSet::new();
    for element in canvas["elements"].as_array()? {
        let element_id = element["id"].as_str()?;
        let kind = element["type"].as_str()?;
        if element_id.is_empty()
            || !ids.insert(element_id)
            || element.get("dataURL").is_some()
            || !matches!(
                kind,
                "rectangle"
                    | "diamond"
                    | "ellipse"
                    | "line"
                    | "arrow"
                    | "freedraw"
                    | "text"
                    | "image"
                    | "frame"
            )
            || ["x", "y", "width", "height"]
                .iter()
                .any(|&key| !element[key].is_number())
            || (kind == "image" && !files.contains_key(element["fileId"].as_str()?))
        {
            return None;
        }
    }
    Some(assets)
}
