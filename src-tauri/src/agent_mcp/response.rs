use crate::agent_tools::{ToolError, ToolResult};
use rmcp::model::{CallToolResult, ContentBlock};
use serde_json::{json, Map, Value};

#[derive(Default)]
pub(super) struct View {
    pub unread: bool,
    text_only: bool,
    events: bool,
    tasks: bool,
}

impl View {
    pub fn extract(
        &mut self,
        action: &str,
        args: &mut Map<String, Value>,
    ) -> Result<(), ToolError> {
        let mut option = |key: &str| match args.remove(key) {
            None => Ok(false),
            Some(Value::Bool(flag)) => Ok(flag),
            _ => Err(ToolError::new(
                "INVALID_ARGUMENT",
                &format!("参数 {key} 应为 boolean。"),
            )),
        };
        self.text_only = option("textOnly")?;
        if action == "assignment" {
            self.events = option("includeEvents")?;
            self.tasks = option("includeTasks")?;
        }
        Ok(())
    }

    pub fn render(self, action: &str, result: ToolResult) -> CallToolResult {
        let (mut payload, mut summary, failed) = match result {
            Ok(mut data) => {
                self.project(action, &mut data);
                if action == "like_comment" {
                    keep(&mut data, &["id", "liked", "likes"]);
                } else {
                    compact(&mut data);
                }
                let summary = match &data {
                    Value::Object(page) if action == "comments" => {
                        if page.get("syncRequired").and_then(Value::as_bool) == Some(true) {
                            "评论同步已失效。".into()
                        } else {
                            let len = page
                                .get("items")
                                .and_then(Value::as_array)
                                .map_or(0, Vec::len);
                            format!("{action} 返回 {len} 条。")
                        }
                    }
                    Value::Array(items) => format!("{action} 返回 {} 条。", items.len()),
                    _ => format!("{action} 成功。"),
                };
                (
                    Value::Object(Map::from_iter([("data".into(), data)])),
                    summary,
                    false,
                )
            }
            Err(error) => (
                json!({"error":error}),
                format!("{} {}", error.code, error.message),
                true,
            ),
        };
        if self.unread {
            payload["notifications"] = json!({"hasUnread":true});
            summary.push_str("收件箱有未处理事件。");
        }
        let mut images = Vec::new();
        if !failed
            && matches!(action, "claim" | "assignment" | "comments")
            && payload["data"]["attachments"].is_array()
        {
            let data = &mut payload["data"];
            if !self.text_only {
                if let Some(body) = data["text"].as_str() {
                    summary.push('\n');
                    summary.push_str(body);
                }
                if let Some(context) = data["context"].as_array() {
                    for part in context.iter().filter_map(Value::as_str) {
                        summary.push('\n');
                        summary.push_str(part);
                    }
                }
            }
            if !self.text_only {
                let field = if action == "comments" {
                    "items"
                } else {
                    "comments"
                };
                for row in data[field].as_array().into_iter().flatten() {
                    if row["imageCount"].is_number() {
                        if let (Some(id), Some(body)) = (row["id"].as_str(), row["body"].as_str()) {
                            summary.push_str(&format!("\n评论 {id} {body}"));
                        }
                    }
                }
            }
            for item in data["attachments"].as_array_mut().unwrap() {
                let encoded = item
                    .as_object_mut()
                    .and_then(|fields| fields.remove("base64"));
                if self.text_only {
                    if encoded.is_some() {
                        item["status"] = json!("deferred");
                    }
                    continue;
                }
                let label = format!(
                    "{} {} {}",
                    if item["kind"] == "canvas" {
                        "画布"
                    } else {
                        "图片"
                    },
                    item["number"],
                    item["title"].as_str().unwrap_or_default()
                );
                let comment = item["commentId"].as_str();
                let label = match comment {
                    Some(id) => format!("评论 {id} {label}"),
                    None => label,
                };
                if let (Some(Value::String(bytes)), Some(mime)) =
                    (encoded, item["mimeType"].as_str())
                {
                    images.push(ContentBlock::text(label));
                    images.push(ContentBlock::image(bytes, mime));
                } else if item["status"] == "deferred" {
                    let tool = if comment.is_some() {
                        "taskrail_comments 的 commentId 和 image"
                    } else {
                        "taskrail_assignment 的 image"
                    };
                    images.push(ContentBlock::text(format!(
                        "{label} 可用 {tool} 参数读取。"
                    )));
                } else {
                    images.push(ContentBlock::text(format!(
                        "{label} 未能加载。{}",
                        item["source"].as_str().unwrap_or_default()
                    )));
                }
            }
        }
        let text = if self.text_only {
            payload.to_string()
        } else {
            summary
        };
        let mut content = vec![ContentBlock::text(text)];
        content.extend(images);
        let mut result = if failed {
            CallToolResult::error(content)
        } else {
            CallToolResult::success(content)
        };
        if !self.text_only {
            result.structured_content = Some(payload);
        }
        result
    }

    fn project(&self, action: &str, data: &mut Value) {
        match action {
            "assignments" | "inbox" => {
                for row in data.as_array_mut().into_iter().flatten() {
                    if action == "inbox" {
                        keep(
                            row,
                            &[
                                "id",
                                "kind",
                                "topic",
                                "task",
                                "assignmentId",
                                "commentId",
                                "rootId",
                                "createdAt",
                            ],
                        );
                    } else {
                        row["delegatorName"] = row["delegator"]["name"].take();
                        keep(
                            row,
                            &[
                                "id",
                                "state",
                                "delegatorName",
                                "createdAt",
                                "updatedAt",
                                "timedOut",
                            ],
                        );
                    }
                }
            }
            "claim" | "assignment" => {
                let Some(detail) = data.as_object_mut() else {
                    return;
                };
                if let Some(assignment) = detail.get_mut("assignment") {
                    keep(
                        assignment,
                        &[
                            "id",
                            "topic",
                            "task",
                            "state",
                            "fence",
                            "updatedAt",
                            "delegator",
                            "reviewer",
                            "timedOut",
                        ],
                    );
                }
                if !self.tasks {
                    detail.remove("tasks");
                }
                if action == "assignment" {
                    detail.remove("comments");
                }
                if !self.events {
                    if let Some(Value::Array(mut events)) = detail.remove("events") {
                        if let Some(mut last) = events.pop() {
                            detail.insert("reason".into(), last["reason"].take());
                        }
                    }
                }
            }
            "heartbeat" | "deliver" | "resume" | "confirm_stop" | "accept" | "decline" => {
                keep(data, &["id", "state", "fence", "updatedAt"]);
            }
            _ => {}
        }
    }
}

fn keep(value: &mut Value, keys: &[&str]) {
    if let Some(fields) = value.as_object_mut() {
        fields.retain(|key, _| keys.contains(&key.as_str()));
    }
}

fn compact(value: &mut Value) {
    match value {
        Value::Array(items) => items.iter_mut().for_each(compact),
        Value::Object(fields) => fields.retain(|key, item| {
            match key.as_str() {
                "avatar" | "likes" | "liked" | "mentionSpans" => return false,
                "timedOut" => return item == true,
                "actor" | "author" | "delegator" | "reviewer" => keep(item, &["id", "name"]),
                "assignmentId" | "lastActivityAt" if item.is_null() => return true,
                _ => {}
            }
            compact(item);
            !item.is_null()
                && (matches!(key.as_str(), "items" | "participants" | "tasks")
                    || !item.as_array().is_some_and(Vec::is_empty))
        }),
        _ => {}
    }
}
