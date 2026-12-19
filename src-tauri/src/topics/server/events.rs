use super::super::{delegation::Work, AccountKind, Result, TopicError, TopicRepository};
use crate::agent_mcp::McpBody;
use http_body_util::BodyExt;
use hyper::{
    body::{Body, Bytes, Frame},
    header::{CACHE_CONTROL, CONTENT_TYPE},
    Response,
};
use rusqlite::params;
use std::{
    convert::Infallible,
    pin::Pin,
    sync::Arc,
    task::{Context, Poll},
    time::Duration,
};
use tokio::{
    sync::{broadcast, mpsc, OwnedSemaphorePermit},
    task::spawn_blocking,
    time::{interval, MissedTickBehavior},
};

struct EventBody(mpsc::Receiver<Bytes>);

impl Body for EventBody {
    type Data = Bytes;
    type Error = Infallible;

    fn poll_frame(
        mut self: Pin<&mut Self>,
        cx: &mut Context<'_>,
    ) -> Poll<Option<std::result::Result<Frame<Bytes>, Infallible>>> {
        self.0
            .poll_recv(cx)
            .map(|item| item.map(|bytes| Ok(Frame::data(bytes))))
    }
}

pub(super) struct Events {
    repo: TopicRepository,
    token: Arc<str>,
    agent: String,
    after: i64,
    updates: broadcast::Receiver<String>,
    output: mpsc::Sender<Bytes>,
    _permit: OwnedSemaphorePermit,
}

async fn check(
    repo: TopicRepository,
    token: Arc<str>,
    after: Option<i64>,
) -> Result<(String, i64, bool)> {
    spawn_blocking(move || {
        let mut conn = repo.connect()?;
        let tx = conn.transaction()?;
        let actor = repo.session(&token).agent_id(&tx)?;
        let latest = tx.query_row(
            "SELECT coalesce(max(id),?2) FROM topic_inbox
             WHERE recipient=?1 AND acknowledged=0 AND id>?2",
            params![actor, after.unwrap_or_default()],
            |row| row.get(0),
        )?;
        let work = Work {
            tx: &tx,
            path: &repo.path,
            actor,
            kind: AccountKind::Agent,
        };
        let changed =
            after.is_some_and(|id| latest > id) && !work.notify_inbox(after, Some(1))?.is_empty();
        Ok((work.actor, latest, changed))
    })
    .await
    .map_err(TopicError::storage)?
}

impl Events {
    pub(super) async fn open(
        repo: &TopicRepository,
        token: String,
        permit: OwnedSemaphorePermit,
    ) -> Result<(Self, Response<McpBody>)> {
        let updates = repo.inbox_events.subscribe();
        let token: Arc<str> = token.into();
        let (agent, after, _) = check(repo.clone(), token.clone(), None).await?;
        let (output, body) = mpsc::channel(4);
        let response = Response::builder()
            .header(CONTENT_TYPE, "text/event-stream")
            .header(CACHE_CONTROL, "no-store")
            .body(EventBody(body).boxed())
            .expect("固定响应头有效");
        let events = Self {
            repo: repo.clone(),
            token,
            agent,
            after,
            updates,
            output,
            _permit: permit,
        };
        Ok((events, response))
    }

    pub(super) async fn run(mut self) {
        let mut heartbeat = interval(Duration::from_secs(15));
        heartbeat.set_missed_tick_behavior(MissedTickBehavior::Skip);
        heartbeat.tick().await;
        let _ = self
            .output
            .try_send(Bytes::from_static(b"event: ready\ndata: {}\n\n"));
        loop {
            let keep_alive = tokio::select! {
                _ = self.output.closed() => return,
                _ = heartbeat.tick() => true,
                update = self.updates.recv() => match update {
                    Ok(recipient) if recipient != self.agent => continue,
                    Err(broadcast::error::RecvError::Closed) => return,
                    _ => false,
                }
            };
            let Ok((agent, latest, changed)) =
                check(self.repo.clone(), self.token.clone(), Some(self.after)).await
            else {
                return;
            };
            if agent != self.agent {
                return;
            }
            self.after = latest;
            let frame = if changed {
                Bytes::from_static(b"event: inbox\ndata: {}\n\n")
            } else if keep_alive {
                Bytes::from_static(b": keep-alive\n\n")
            } else {
                continue;
            };
            if self.output.try_send(frame).is_err() {
                return;
            }
        }
    }
}
