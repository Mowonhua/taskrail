use super::{
    comments::Comment,
    delegation::{now, Work},
    AccountKind, Result, TopicError,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use serde_json::{json, Value};

const RETENTION: i64 = 3 * 86_400_000;
pub(super) const BUDGET: usize = 8000;

pub(super) fn purge(tx: &Transaction<'_>) -> Result<()> {
    let cutoff = now() - RETENTION;
    tx.execute("DELETE FROM discussion_sync WHERE synced_at<=?1", [cutoff])?;
    tx.execute(
        "DELETE FROM discussion_changes WHERE changed_at<=?1",
        [cutoff],
    )?;
    tx.execute(
        "DELETE FROM discussion_reads WHERE fetched_at<=?1",
        [cutoff],
    )?;
    Ok(())
}

#[derive(Serialize, Deserialize, Default)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Query {
    topic: String,
    task: String,
    mode: Option<String>,
    root_id: Option<String>,
    comment_id: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    image: Option<usize>,
    query: Option<String>,
    author: Option<String>,
    limit: Option<usize>,
    cursor: Option<String>,
}

#[derive(Serialize, Deserialize)]
struct Cursor {
    mode: String,
    after: i64,
    offset: usize,
    version: i64,
    partial_id: Option<String>,
}

fn bad_cursor() -> TopicError {
    TopicError::invalid("评论已变化或游标无效，请重新查询。")
}

impl Work<'_> {
    pub(super) fn record_read(&self, c: &Comment) -> Result<()> {
        self.tx.execute("INSERT INTO discussion_reads(agent,comment_id,version,fetched_at) VALUES(?1,?2,?3,?4)
            ON CONFLICT(agent,comment_id) DO UPDATE SET version=excluded.version,fetched_at=excluded.fetched_at",
            params![self.actor,c.id,c.updated_at,now()])?;
        Ok(())
    }

    fn sync_position(&self, task: &str) -> Result<Option<i64>> {
        Ok(self
            .tx
            .query_row(
                "SELECT through FROM discussion_sync WHERE agent=?1 AND task=?2 AND synced_at>?3",
                params![self.actor, task, now() - RETENTION],
                |r| r.get(0),
            )
            .optional()?)
    }

    fn advance(&self, task: &str, through: i64) -> Result<()> {
        self.tx.execute("INSERT INTO discussion_sync(agent,task,through,synced_at) VALUES(?1,?2,?3,?4)
            ON CONFLICT(agent,task) DO UPDATE SET through=excluded.through,synced_at=excluded.synced_at",
            params![self.actor,task,through,now()])?;
        Ok(())
    }

    pub(super) fn discussion_summary(&self, task: &str) -> Result<Value> {
        let position = self.sync_position(task)?;
        Ok(self.tx.query_row(
            "SELECT count(*),count(DISTINCT c.root_id),max(c.updated_at),
                count(*) FILTER(WHERE d.kind='created'),count(*) FILTER(WHERE d.kind='updated'),
                coalesce(sum(length(c.body)),0)
             FROM topic_comments c
             LEFT JOIN discussion_reads r ON r.comment_id=c.id AND r.agent=?1 AND r.fetched_at>?3
             LEFT JOIN discussion_changes d ON d.comment_id=c.id AND d.seq>?4 AND d.changed_at>?3
                AND (r.version IS NULL OR r.version<>c.updated_at)
             WHERE c.task=?2",params![self.actor,task,now()-RETENTION,position],|r|Ok(json!({
                 "total":r.get::<_,i64>(0)?,"threads":r.get::<_,i64>(1)?,"lastActivityAt":r.get::<_,Option<i64>>(2)?,
                 "newComments":r.get::<_,i64>(3)?,"updatedComments":r.get::<_,i64>(4)?,
                 "characters":r.get::<_,i64>(5)?,"syncRequired":position.is_none()
             })))?)
    }

    pub(super) fn query_comments(&self, q: Query) -> Result<Value> {
        self.access_task(&q.topic, &q.task, false)?;
        if self.kind == AccountKind::User {
            return Ok(Value::Array(self.group_comments(
                &q.topic,
                &[q.task],
                false,
            )?));
        }
        if let Some(number) = q.image {
            let comment = self.comment(
                q.comment_id
                    .as_deref()
                    .ok_or_else(|| TopicError::invalid("请指定评论。"))?,
            )?;
            if comment.task != q.task || comment.topic != q.topic {
                return Err(super::accounts::forbidden());
            }
            let mut result = json!({"items":[{"id":comment.id,"topic":q.topic,"task":q.task,"images":comment.images}],"hasMore":false});
            self.attach_comment_images(
                &mut result,
                "items",
                Some(number),
                &mut super::visuals::ImageBudget::new(),
            )?;
            return Ok(result);
        }
        let limit = q.limit.unwrap_or(20).clamp(1, 100);
        let mut mode = q.mode.as_deref().unwrap_or("auto");
        if mode == "auto" {
            let summary = self.discussion_summary(&q.task)?;
            mode = if summary["total"].as_u64().unwrap_or(0) <= 10
                && summary["characters"].as_u64().unwrap_or(0) <= BUDGET as u64
            {
                "all"
            } else {
                "overview"
            };
        }
        let position = self.sync_position(&q.task)?;
        if mode == "changes" && position.is_none() {
            return Ok(
                json!({"items":[],"hasMore":false,"syncRequired":true,"discussion":self.discussion_summary(&q.task)?}),
            );
        }
        let start = if mode == "changes" {
            position.unwrap_or_default()
        } else {
            i64::MIN
        };
        let cursor = match q.cursor.as_deref() {
            Some(raw) => serde_json::from_str::<Cursor>(raw).map_err(|_| bad_cursor())?,
            None => Cursor {
                mode: mode.into(),
                after: start,
                offset: 0,
                version: 0,
                partial_id: None,
            },
        };
        if cursor.mode != mode || (mode == "changes" && cursor.after != start) {
            return Err(bad_cursor());
        }
        if position.is_none() && matches!(mode, "overview" | "all") {
            let latest = self.tx.query_row(
                "SELECT coalesce(max(seq),0) FROM discussion_changes WHERE task=?1",
                [&q.task],
                |r| r.get(0),
            )?;
            self.advance(&q.task, latest)?;
        }
        if mode == "overview" {
            return self.overview(&q.task, cursor, limit);
        }
        let mut result = self.page(&q, cursor, limit)?;
        self.attach_comment_images(
            &mut result,
            "items",
            None,
            &mut super::visuals::ImageBudget::new(),
        )?;
        Ok(result)
    }

    fn overview(&self, task: &str, mut cursor: Cursor, limit: usize) -> Result<Value> {
        let mut stmt = self.tx.prepare(
            "WITH floors AS (SELECT root_id,count(*)-1 replies,max(updated_at) last,
              json_group_array(DISTINCT author) people FROM topic_comments WHERE task=?1 GROUP BY root_id)
            SELECT c.id,coalesce(nullif(substr(c.body,1,120),''),'[图片]'),f.replies,f.last,f.people,c.seq
            FROM floors f JOIN topic_comments c ON f.root_id=c.id
            WHERE (f.last,c.seq)<(?2,?3) ORDER BY f.last DESC,c.seq DESC LIMIT ?4")?;
        let first = cursor.after == i64::MIN;
        let mut rows = stmt.query(params![
            task,
            if first { i64::MAX } else { cursor.version },
            if first { i64::MAX } else { cursor.after },
            limit + 1
        ])?;
        let mut items = Vec::new();
        let mut budget = BUDGET;
        let mut more = false;
        while let Some(row) = rows.next()? {
            let preview: String = row.get(1)?;
            let len = preview.chars().count();
            if items.len() == limit || len > budget {
                more = true;
                break;
            }
            budget -= len;
            cursor.after = row.get(5)?;
            cursor.version = row.get(3)?;
            let authors: Vec<String> =
                serde_json::from_str(&row.get::<_, String>(4)?).map_err(TopicError::storage)?;
            items.push(json!({"rootId":row.get::<_,String>(0)?,"preview":preview,"replies":row.get::<_,i64>(2)?,
                "lastActivityAt":cursor.version,"participants":authors}));
        }
        self.page_result(task, items, cursor, more)
    }

    fn page_result(
        &self,
        task: &str,
        items: Vec<Value>,
        cursor: Cursor,
        more: bool,
    ) -> Result<Value> {
        let mut result =
            json!({"mode":cursor.mode,"hasMore":more,"discussion":self.discussion_summary(task)?});
        result["items"] = Value::Array(items);
        if more {
            result["nextCursor"] =
                Value::String(serde_json::to_string(&cursor).map_err(TopicError::storage)?);
        }
        Ok(result)
    }

    fn page(&self, q: &Query, mut cursor: Cursor, limit: usize) -> Result<Value> {
        let mode = cursor.mode.as_str();
        let changes = mode == "changes";
        let descending = matches!(mode, "all" | "search");
        let filter = match mode {
            "changes" | "all" => "1",
            "single" if q.comment_id.is_some() => "c.id=?5",
            "thread" if q.root_id.is_some() => {
                "c.root_id=?4 AND (?5 IS NULL OR c.seq<=(SELECT seq FROM topic_comments WHERE id=?5 AND root_id=?4))"
            }
            "search" if q.query.is_some() || q.author.is_some() =>
                "(?6 IS NULL OR instr(lower(c.body),lower(?6))>0) AND (?7 IS NULL OR c.author=?7)",
            _ => return Err(TopicError::invalid("请指定有效的评论查询模式和参数。")),
        };
        let sql = if changes {
            "SELECT d.seq,d.comment_id,d.kind FROM discussion_changes d
                LEFT JOIN topic_comments c ON c.id=d.comment_id
                LEFT JOIN discussion_reads r ON r.comment_id=c.id AND r.agent=?8 AND r.fetched_at>?9
                WHERE d.task=?1 AND d.seq>?2 AND d.changed_at>?9 AND (r.version IS NULL OR r.version<>c.updated_at)
                ORDER BY d.seq LIMIT ?3".to_string()
        } else {
            let (key, order) = if descending {
                ("-c.seq", "DESC")
            } else {
                ("c.seq", "ASC")
            };
            format!("SELECT {key},c.id,'comment' FROM topic_comments c WHERE c.task=?1 AND {key}>?2 AND {filter}
                ORDER BY c.seq {order} LIMIT ?3")
        };
        let mut stmt = self.tx.prepare(&sql)?;
        stmt.raw_bind_parameter(1, &q.task)?;
        stmt.raw_bind_parameter(2, cursor.after)?;
        stmt.raw_bind_parameter(3, limit + 1)?;
        if changes {
            stmt.raw_bind_parameter(8, &self.actor)?;
            stmt.raw_bind_parameter(9, now() - RETENTION)?;
        } else {
            for (index, value) in [
                (4, &q.root_id),
                (5, &q.comment_id),
                (6, &q.query),
                (7, &q.author),
            ] {
                if index <= stmt.parameter_count() {
                    stmt.raw_bind_parameter(index, value)?;
                }
            }
        }
        let mut rows = stmt.raw_query();
        let mut items = Vec::new();
        let mut more = false;
        let mut budget = BUDGET;
        while let Some(row) = rows.next()? {
            if items.len() >= limit || budget == 0 {
                more = true;
                break;
            }
            let key: i64 = row.get(0)?;
            let id: String = row.get(1)?;
            let kind: String = row.get(2)?;
            if cursor.offset != 0 && cursor.partial_id.as_ref() != Some(&id) {
                return Err(bad_cursor());
            }
            if kind == "deleted" {
                items.push(json!({"id":id,"change":"deleted"}));
            } else {
                let mut c = self.comment(&id)?;
                if cursor.offset != 0 && cursor.version != c.updated_at {
                    return Err(bad_cursor());
                }
                let mut chars = c.body.chars().skip(cursor.offset);
                let chunk: String = chars.by_ref().take(budget).collect();
                if chunk.is_empty() && (cursor.offset != 0 || c.images.is_empty()) {
                    return Err(bad_cursor());
                }
                let count = chunk.chars().count();
                let partial = chars.next().is_some();
                c.body = chunk;
                let mut item = json!(c);
                if changes {
                    item["change"] = json!(kind);
                }
                if cursor.offset != 0 || partial {
                    item["offset"] = json!(cursor.offset);
                    item["partial"] = json!(partial);
                }
                items.push(item);
                if partial {
                    cursor.partial_id = Some(id);
                    cursor.offset += count;
                    cursor.version = c.updated_at;
                    more = true;
                    break;
                }
                budget -= count;
                self.record_read(&c)?;
            }
            cursor.offset = 0;
            cursor.partial_id = None;
            cursor.after = key;
        }
        if cursor.offset != 0 && !more {
            return Err(bad_cursor());
        }
        if descending {
            items.reverse();
        }
        if changes && more {
            self.tx.execute(
                "UPDATE discussion_sync SET through=?1 WHERE task=?2 AND agent=?3",
                params![cursor.after, q.task, self.actor],
            )?;
        } else if changes {
            let through = self.tx.query_row(
                "SELECT max(?1,coalesce(max(seq),0)) FROM discussion_changes WHERE task=?2",
                params![cursor.after, q.task],
                |r| r.get(0),
            )?;
            self.advance(&q.task, through)?;
        }
        self.page_result(&q.task, items, cursor, more)
    }
}
