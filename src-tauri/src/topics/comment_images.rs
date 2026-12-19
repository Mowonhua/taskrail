use super::{
    delegation::Work,
    visuals::{ImageBudget, Snapshot},
    Result, TopicError,
};
use crate::canvas_assets::{self, CanvasAsset};
use rusqlite::{params, OptionalExtension, Transaction};
use serde_json::{json, Value};

pub(super) fn comment_asset(
    tx: &Transaction<'_>,
    topic: &str,
    id: &str,
) -> Result<Option<CanvasAsset>> {
    let raw: Option<String> = tx.query_row(
        "SELECT j.value FROM comment_images i JOIN topic_comments c ON c.id=i.comment_id AND c.topic_id=i.topic_id
         JOIN topics t ON t.id=c.topic_id, json_each(i.images) j WHERE i.topic_id=?1 AND
         EXISTS(SELECT 1 FROM json_each(t.anchors) a WHERE json_extract(a.value,'$.id')=c.task) AND
         (json_extract(j.value,'$.preview.id')=?2 OR json_extract(j.value,'$.original.id')=?2) LIMIT 1",
        params![topic, id], |r| r.get(0),
    ).optional()?;
    let Some(raw) = raw else { return Ok(None) };
    let saved: Snapshot = serde_json::from_str(&raw).map_err(TopicError::storage)?;
    Ok(if saved.preview.id == id {
        Some(saved.preview)
    } else {
        saved.original
    })
}

impl Work<'_> {
    pub(super) fn save_comment_images(
        &self,
        topic: &str,
        id: &str,
        images: &[Snapshot],
        old: &[Snapshot],
    ) -> Result<()> {
        if self.kind != super::AccountKind::User {
            return Err(super::accounts::forbidden());
        }
        let mut proof = self.tx.prepare(
            "SELECT 1 FROM comment_image_uploads WHERE topic_id=?1 AND actor=?2 AND asset_id=?3",
        )?;
        for image in images {
            for asset in std::iter::once(&image.preview).chain(image.original.iter()) {
                let retained = old.iter().any(|prior| {
                    prior.preview.id == asset.id
                        || prior.original.as_ref().is_some_and(|a| a.id == asset.id)
                });
                if canvas_assets::validate_asset(asset).is_err()
                    || (!retained && !proof.exists(params![topic, self.actor, asset.id])?)
                    || canvas_assets::managed_asset(self.path, &asset.path)
                        .is_none_or(|stored| stored.size != asset.size)
                {
                    return Err(TopicError::invalid("请先上传评论图片。"));
                }
            }
        }
        if images.is_empty() {
            self.tx
                .execute("DELETE FROM comment_images WHERE comment_id=?1", [id])?;
        } else {
            let raw = serde_json::to_string(images).map_err(TopicError::storage)?;
            self.tx.execute(
                "INSERT INTO comment_images(topic_id,comment_id,images) VALUES(?1,?2,?3)
                ON CONFLICT(comment_id) DO UPDATE SET images=excluded.images",
                params![topic, id, raw],
            )?;
        }
        Ok(())
    }

    pub(super) fn attach_comment_images(
        &self,
        result: &mut Value,
        field: &str,
        selected: Option<usize>,
        budget: &mut ImageBudget,
    ) -> Result<()> {
        let mut attachments = match result.get_mut("attachments").map(Value::take) {
            Some(Value::Array(items)) => items,
            _ => Vec::new(),
        };
        let mut found = false;
        for row in result
            .get_mut(field)
            .and_then(Value::as_array_mut)
            .into_iter()
            .flatten()
        {
            let Some(raw) = row.as_object_mut().and_then(|o| o.remove("images")) else {
                continue;
            };
            if row["offset"].as_u64().unwrap_or_default() != 0 {
                continue;
            }
            let images: Vec<Snapshot> = serde_json::from_value(raw).map_err(TopicError::storage)?;
            row["imageCount"] = json!(images.len());
            for (index, image) in images.into_iter().enumerate() {
                let number = index + 1;
                if selected.is_some_and(|n| n != number) {
                    continue;
                }
                found = true;
                let mut item = json!({"commentId":row["id"],"task":row["task"],"kind":"image","number":number});
                let asset = if selected.is_some() {
                    image.original.as_ref().unwrap_or(&image.preview)
                } else {
                    &image.preview
                };
                let uploaded: bool = self.tx.query_row(
                    "SELECT EXISTS(SELECT 1 FROM topic_asset_uploads WHERE topic_id=?1 AND asset_id=?2)",
                    params![row["topic"].as_str(), asset.id],
                    |r| r.get(0),
                )?;
                if uploaded {
                    budget.include(self.path, &mut item, image, selected.is_some());
                } else {
                    item["status"] = json!("unavailable");
                }
                attachments.push(item);
            }
        }
        if !found && selected.is_some() {
            return Err(TopicError::invalid("找不到该评论图片。"));
        }
        if !attachments.is_empty() {
            result["attachments"] = Value::Array(attachments);
        }
        Ok(())
    }
}
