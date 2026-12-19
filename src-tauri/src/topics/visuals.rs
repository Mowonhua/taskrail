use super::{
    delegation::{Assignment, Selection},
    repository::authorize,
    scope::Document,
    Result, SaveTopic, TopicAccess, TopicError, TopicRole,
};
use crate::{
    canvas_assets::{self, CanvasAsset},
    storage,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use pulldown_cmark::{CodeBlockKind, Event, Parser, Tag, TagEnd};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};
use std::{
    collections::{HashMap, HashSet},
    path::Path,
};

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Plan {
    topic: String,
    task: Option<String>,
    #[serde(default)]
    context: Vec<Selection>,
    draft: Option<SaveTopic>,
}

#[derive(Serialize)]
pub(super) struct Source {
    key: String,
    kind: &'static str,
    source: String,
    title: String,
}

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Snapshot {
    key: String,
    pub preview: CanvasAsset,
    pub original: Option<CanvasAsset>,
}

#[derive(Default)]
struct Images {
    keep_markdown: bool,
    sources: Vec<Source>,
    indices: HashMap<String, usize>,
}

impl Images {
    fn project(&mut self, text: &str) -> String {
        if !text.contains("canvas") && !text.contains("![") {
            return text.to_owned();
        }
        let mut result = String::new();
        let mut last = 0;
        let mut events = Parser::new(text).into_offset_iter();
        while let Some((event, range)) = events.next() {
            let (kind, source, title) = match event {
                Event::Start(Tag::CodeBlock(CodeBlockKind::Fenced(info)))
                    if info.trim() == "canvas" =>
                {
                    let mut body = String::new();
                    for (part, _) in events.by_ref() {
                        match part {
                            Event::Text(line) => body.push_str(&line),
                            Event::End(TagEnd::CodeBlock) => break,
                            _ => {}
                        }
                    }
                    let source = body.trim().to_owned();
                    let title = serde_json::from_str::<Value>(&source)
                        .ok()
                        .and_then(|doc| doc["title"].as_str().map(str::to_owned))
                        .unwrap_or_default();
                    ("canvas", source, title)
                }
                Event::Start(Tag::Image { dest_url, .. }) if !self.keep_markdown => {
                    let mut alt = String::new();
                    let mut nested = 0;
                    for (part, _) in events.by_ref() {
                        match part {
                            Event::Text(value) | Event::Code(value) => alt.push_str(&value),
                            Event::Start(Tag::Image { .. }) => nested += 1,
                            Event::End(TagEnd::Image) if nested == 0 => break,
                            Event::End(TagEnd::Image) => nested -= 1,
                            _ => {}
                        }
                    }
                    ("image", dest_url.into_string(), alt)
                }
                _ => continue,
            };
            let key = format!("{kind}:{}", storage::fingerprint(source.as_bytes()));
            let number = *self.indices.entry(key.clone()).or_insert_with(|| {
                self.sources.push(Source {
                    key,
                    kind,
                    source,
                    title: title.clone(),
                });
                self.sources.len()
            });
            let label = if kind == "canvas" { "画布" } else { "图片" };
            result.push_str(&text[last..range.start]);
            result.push_str(&format!("【{label} {number}"));
            if !title.is_empty() {
                result.push_str("：");
                result.push_str(&title);
            }
            result.push('】');
            last = range.end;
        }
        result.push_str(&text[last..]);
        result
    }
}

pub(super) fn markdown_asset(path: &Path, text: &str, id: &str) -> Option<CanvasAsset> {
    let mut images = Images::default();
    images.project(text);
    images
        .sources
        .iter()
        .filter(|s| s.kind == "image")
        .find_map(|s| {
            let path_in_topic = s.source.strip_prefix("./").unwrap_or(&s.source);
            if !path_in_topic.strip_prefix(".assets/")?.starts_with(id) {
                return None;
            }
            canvas_assets::managed_asset(path, path_in_topic).filter(|asset| asset.id == id)
        })
}

pub(super) fn agent_text(text: &str) -> String {
    Images {
        keep_markdown: true,
        ..Images::default()
    }
    .project(text)
}

fn pending(tx: &Transaction<'_>, topic: &str) -> Result<Vec<(String, String)>> {
    let mut stmt =
        tx.prepare("SELECT id,task FROM topic_delegations WHERE topic_id=?1 AND state='pending'")?;
    let rows = stmt.query_map([topic], |row| Ok((row.get(0)?, row.get(1)?)))?;
    Ok(rows.collect::<rusqlite::Result<_>>()?)
}

impl TopicAccess<'_> {
    pub(super) fn visual_plan(&self, plan: Plan) -> Result<Vec<Source>> {
        self.read_user(|tx, actor| {
            authorize(tx, actor, &plan.topic, TopicRole::Editor)?;
            let mut images = Images::default();
            if let Some(input) = plan.draft {
                let tasks = pending(tx, &plan.topic)?;
                if tasks.is_empty() {
                    return Ok(Vec::new());
                }
                let doc = Document {
                    text: input.text.encode_utf16().collect(),
                    anchors: input.anchors,
                };
                let saved = Document::load(tx, &plan.topic)?;
                let mut needed = HashSet::new();
                for (id, task) in tasks {
                    let root = doc.task(&task)?;
                    let old = saved.task(&task)?;
                    let mut previous = Images::default();
                    previous.project(&saved.fragment(old.from, old.to)?);
                    let mut group = Images::default();
                    group.project(&doc.fragment(root.from, root.to)?);
                    for source in group.sources {
                        if !previous.indices.contains_key(&source.key)
                            && !needed.contains(&source.key)
                            && snapshot(tx, &id, &source.key)?.is_none()
                        {
                            needed.insert(source.key.clone());
                            images.sources.push(source);
                        }
                    }
                }
            } else {
                let doc = Document::load(tx, &plan.topic)?;
                let root = doc.task(plan.task.as_deref().unwrap_or_default())?;
                images.project(&doc.fragment(root.from, root.to)?);
                for range in plan.context {
                    images.project(&doc.fragment(range.from, range.to)?);
                }
            }
            Ok(images.sources)
        })
    }
}

fn snapshot(tx: &Transaction<'_>, id: &str, key: &str) -> Result<Option<Snapshot>> {
    let value: Option<String> = tx
        .query_row(
            "SELECT snapshot FROM delegation_images WHERE assignment_id=?1 AND source=?2",
            params![id, key],
            |r| r.get(0),
        )
        .optional()?;
    value
        .map(|raw| serde_json::from_str(&raw).map_err(TopicError::storage))
        .transpose()
}

pub(super) fn bind(
    tx: &Transaction<'_>,
    id: &str,
    topic: &str,
    visuals: &[Snapshot],
) -> Result<()> {
    for visual in visuals {
        for asset in std::iter::once(&visual.preview).chain(visual.original.iter()) {
            let uploaded: bool = tx.query_row(
                "SELECT EXISTS(SELECT 1 FROM topic_asset_uploads WHERE topic_id=?1 AND asset_id=?2)",
                params![topic, asset.id],
                |r| r.get(0),
            )?;
            if canvas_assets::validate_asset(asset).is_err() || !uploaded {
                return Err(TopicError::invalid("图片没有上传到该主题。"));
            }
        }
        let snapshot = serde_json::to_string(visual).map_err(TopicError::storage)?;
        tx.execute(
            "INSERT OR IGNORE INTO delegation_images(assignment_id,source,snapshot) VALUES(?1,?2,?3)",
            params![id, visual.key, snapshot],
        )?;
    }
    Ok(())
}

pub(super) fn update_pending(
    tx: &Transaction<'_>,
    input: &SaveTopic,
    visuals: &[Snapshot],
) -> Result<()> {
    if visuals.is_empty() {
        return Ok(());
    }
    let doc = Document::load(tx, &input.id)?;
    for (id, task) in pending(tx, &input.id)? {
        let root = doc.task(&task)?;
        let mut images = Images::default();
        images.project(&doc.fragment(root.from, root.to)?);
        for visual in visuals {
            if images.indices.contains_key(&visual.key) {
                bind(tx, &id, &input.id, std::slice::from_ref(visual))?;
            }
        }
    }
    Ok(())
}

fn embedded_images(source: &str) -> Vec<CanvasAsset> {
    let Some(files) = super::assets::canvas_files(source) else {
        return Vec::new();
    };
    let Ok(scene) = serde_json::from_str::<Value>(source) else {
        return Vec::new();
    };
    let Some(elements) = scene["elements"].as_array() else {
        return Vec::new();
    };
    let visible: HashSet<_> = elements
        .iter()
        .filter(|e| e["type"] == "image" && e["isDeleted"] != true)
        .filter_map(|e| scene["files"][e["fileId"].as_str()?]["id"].as_str())
        .collect();
    files
        .into_iter()
        .filter(|f| visible.contains(f.id.as_str()))
        .collect()
}

pub(super) struct ImageBudget {
    remaining: usize,
    slots: usize,
}

impl ImageBudget {
    pub(super) fn new() -> Self {
        Self {
            remaining: 8 * 1024 * 1024,
            slots: 6,
        }
    }

    pub(super) fn include(&mut self, path: &Path, item: &mut Value, saved: Snapshot, full: bool) {
        let asset = if full {
            saved.original.unwrap_or(saved.preview)
        } else {
            saved.preview
        };
        item["mimeType"] = json!(asset.mime_type);
        item["size"] = json!(asset.size);
        if !full && (self.slots == 0 || asset.size > self.remaining) {
            item["status"] = json!("deferred");
        } else if let Ok(bytes) = canvas_assets::read(path, &asset) {
            self.slots -= 1;
            self.remaining = self.remaining.saturating_sub(bytes.len());
            item["status"] = json!("included");
            item["base64"] = Value::String(STANDARD.encode(bytes));
        } else {
            item["status"] = json!("unavailable");
        }
    }
}

pub(super) fn attach(
    tx: &Transaction<'_>,
    path: &Path,
    assignment: &Assignment,
    detail: &mut Value,
    selected: Option<usize>,
    budget: &mut ImageBudget,
) -> Result<()> {
    let mut images = Images::default();
    if let Some(text) = detail["text"].as_str() {
        detail["text"] = Value::String(images.project(text));
    }
    if let Some(context) = detail["context"].as_array_mut() {
        for part in context {
            if let Some(text) = part.as_str() {
                *part = Value::String(images.project(text));
            }
        }
    }
    let mut attachments = Vec::new();
    let mut embedded = Vec::new();
    let mut seen = HashSet::new();
    let count = images.sources.len();
    for (index, source) in images.sources.into_iter().enumerate() {
        let number = index + 1;
        if source.kind == "canvas" && selected.is_none_or(|n| n > count) {
            for file in embedded_images(&source.source) {
                if seen.insert(file.id.clone()) {
                    embedded.push((number, file));
                }
            }
        }
        if selected.is_some_and(|n| n != number) {
            continue;
        }
        let mut item = json!({"number":number,"kind":source.kind,"title":source.title});
        if source.kind == "image" {
            item["source"] = Value::String(source.source);
        }
        if let Some(saved) = snapshot(tx, &assignment.id, &source.key)? {
            budget.include(path, &mut item, saved, selected.is_some());
        }
        if item.get("status").is_none() {
            item["status"] = json!("unavailable");
        }
        attachments.push(item);
    }
    for (index, (parent, file)) in embedded.into_iter().enumerate() {
        let number = count + index + 1;
        if selected.is_some_and(|n| n != number) {
            continue;
        }
        let uploaded: bool = tx.query_row(
            "SELECT EXISTS(SELECT 1 FROM topic_asset_uploads WHERE topic_id=?1 AND asset_id=?2)",
            params![assignment.topic, file.id],
            |r| r.get(0),
        )?;
        let mut item = json!({"number":number,"kind":"image","canvas":parent,"title":format!("画布 {parent} 内嵌原图"),"mimeType":file.mime_type,"size":file.size,"status":"unavailable"});
        if uploaded {
            if selected.is_none() {
                item["status"] = json!("deferred");
            } else if let Ok(bytes) = canvas_assets::read(path, &file) {
                item["status"] = json!("included");
                item["base64"] = Value::String(STANDARD.encode(bytes));
            }
        }
        attachments.push(item);
    }
    if !attachments.is_empty() {
        detail["attachments"] = Value::Array(attachments);
    } else if selected.is_some() {
        return Err(TopicError::invalid("找不到该委托图片。"));
    }
    Ok(())
}
