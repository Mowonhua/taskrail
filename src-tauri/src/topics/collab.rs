use super::{
    accounts::profile_row,
    repository::{authorize, document},
    Profile, Result, TopicAccess, TopicDocument, TopicError, TopicRole,
};
use rusqlite::{params, OptionalExtension, Transaction};
use serde::{Deserialize, Serialize};
use sha2::{Digest, Sha256};
use std::{
    sync::{Condvar, Mutex, MutexGuard},
    time::{Duration, Instant},
};
use uuid::Uuid;

const PRESENCE_TTL: Duration = Duration::from_secs(15);
const MAX_WAIT_MS: u64 = 10_000;
const RECHECK: Duration = Duration::from_secs(1);
const MAX_PEERS: usize = 512;
const MAX_TOPIC_PEERS: usize = 32;
const MAX_SESSION_PEERS: usize = 8;
// HTTP 服务有 8 个普通请求许可，长轮询最多使用一半。
const MAX_WAITERS: usize = 4;
const MAX_SESSION_WAITERS: usize = 2;
type Session = Option<[u8; 32]>;

#[derive(Deserialize, Serialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Pull {
    topic: String,
    device_id: String,
    after_revision: u64,
    after_event: Option<u64>,
    wait_ms: Option<u64>,
}

#[derive(Clone, Deserialize, Serialize, PartialEq, Eq)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub(super) struct Presence {
    topic: String,
    device_id: String,
    revision: u64,
    anchor: usize,
    head: usize,
}

#[derive(Serialize)]
#[serde(rename_all = "camelCase")]
struct Cursor {
    instance_id: String,
    device_id: String,
    profile: Profile,
    revision: u64,
    anchor: usize,
    head: usize,
}

#[derive(Serialize)]
pub(super) struct Snapshot {
    revision: u64,
    #[serde(skip_serializing_if = "Option::is_none")]
    document: Option<TopicDocument>,
    role: TopicRole,
    presence: Vec<Cursor>,
    event: u64,
    changed: bool,
}

#[derive(Clone)]
struct Peer {
    instance_id: String,
    actor: String,
    session: Session,
    position: Presence,
    expires: Instant,
}

#[derive(Default)]
struct State {
    generation: u64,
    peers: Vec<Peer>,
    waiters: Vec<Session>,
}

impl State {
    fn expire(&mut self) {
        let now = Instant::now();
        self.peers.retain(|peer| peer.expires > now);
    }
}

pub(super) struct Collaboration {
    nonce: Uuid,
    state: Mutex<State>,
    wake: Condvar,
}

impl Default for Collaboration {
    fn default() -> Self {
        Self {
            nonce: Uuid::new_v4(),
            state: Mutex::default(),
            wake: Condvar::new(),
        }
    }
}

impl std::fmt::Debug for Collaboration {
    fn fmt(&self, f: &mut std::fmt::Formatter<'_>) -> std::fmt::Result {
        f.debug_struct("Collaboration").finish_non_exhaustive()
    }
}

fn busy() -> TopicError {
    TopicError::new("TOPIC_LOCKED", "当前协作连接过多，请稍后重试。")
}

impl Collaboration {
    #[cfg(test)]
    pub(super) fn waiter_count(&self) -> usize {
        self.lock().waiters.len()
    }

    fn lock(&self) -> MutexGuard<'_, State> {
        self.state.lock().unwrap_or_else(|e| e.into_inner())
    }

    fn signal(&self, state: &mut State) {
        state.generation = state.generation.wrapping_add(1);
        self.wake.notify_all();
    }

    pub(super) fn notify(&self) {
        self.signal(&mut self.lock());
    }

    pub(super) fn forget(&self, topic: &str, actor: &str) {
        let mut state = self.lock();
        state
            .peers
            .retain(|peer| peer.position.topic != topic || peer.actor != actor);
        self.signal(&mut state);
    }

    fn reserve(&self, session: Session) -> Result<Waiter<'_>> {
        let mut state = self.lock();
        if state.waiters.len() >= MAX_WAITERS
            || state.waiters.iter().filter(|&&s| s == session).count() >= MAX_SESSION_WAITERS
        {
            return Err(busy());
        }
        state.waiters.push(session);
        Ok(Waiter {
            live: self,
            session,
        })
    }

    fn wait(&self, generation: u64, remaining: Duration) {
        // 提交可能发生在读取快照与开始等待之间。用同一把锁比较代数并进入等待。
        drop(
            self.wake
                .wait_timeout_while(self.lock(), remaining.min(RECHECK), |state| {
                    state.generation == generation
                })
                .unwrap_or_else(|e| e.into_inner()),
        );
    }
}

struct Waiter<'a> {
    live: &'a Collaboration,
    session: Session,
}

impl Drop for Waiter<'_> {
    fn drop(&mut self) {
        let mut state = self.live.lock();
        if let Some(index) = state.waiters.iter().position(|&s| s == self.session) {
            state.waiters.swap_remove(index);
        }
    }
}

// 评论或委托等不改变正文的写入在原事务内调用，回滚时不会发布变化。
pub(super) fn touch(tx: &Transaction<'_>, topic: &str) -> Result<()> {
    tx.execute(
        "INSERT INTO topic_activity(topic_id,version) VALUES (?1,1)
         ON CONFLICT(topic_id) DO UPDATE SET version=version+1",
        [topic],
    )?;
    Ok(())
}

fn validate_device(device: &str) -> Result<()> {
    if device.trim().is_empty() || device.len() > 128 || device.chars().any(char::is_control) {
        return Err(TopicError::invalid("设备标识无效。"));
    }
    Ok(())
}

fn valid_selection(text: &str, anchor: usize, head: usize) -> bool {
    let (low, high) = (anchor.min(head), anchor.max(head));
    let mut offset = 0;
    for c in text.chars() {
        if offset == high {
            return true;
        }
        let next = offset + c.len_utf16();
        if offset < low && low < next || next > high {
            return false;
        }
        offset = next;
    }
    offset == high
}

impl TopicAccess<'_> {
    pub(super) fn collab_presence(&self, input: Presence) -> Result<()> {
        validate_device(&input.device_id)?;
        let live = &self.repo.collab;
        let session = self.session_hash();
        let mut state = live.lock();
        self.read_user(|tx, actor| {
            let (summary, _) = authorize(tx, actor, &input.topic, TopicRole::Viewer)?;
            if summary.revision != input.revision {
                return Err(TopicError::new(
                    "TOPIC_CONFLICT",
                    "请先同步主题再更新选区。",
                ));
            }
            let text: String = tx.query_row(
                "SELECT text FROM topics WHERE id=?1",
                [&input.topic],
                |row| row.get(0),
            )?;
            if !valid_selection(&text, input.anchor, input.head) {
                return Err(TopicError::invalid("选区超出正文或拆分了字符。"));
            }
            state.expire();
            let expires = Instant::now() + PRESENCE_TTL;
            let existing = state.peers.iter().position(|p| {
                p.session == session && p.actor == actor && p.position.device_id == input.device_id
            });
            let entering = existing.is_none_or(|i| state.peers[i].position.topic != input.topic);
            if entering
                && state
                    .peers
                    .iter()
                    .filter(|p| p.position.topic == input.topic)
                    .count()
                    >= MAX_TOPIC_PEERS
            {
                return Err(busy());
            }
            if let Some(index) = existing {
                let peer = &mut state.peers[index];
                peer.expires = expires;
                if peer.position == input {
                    return Ok(());
                }
                if entering {
                    peer.instance_id = Uuid::new_v4().to_string();
                }
                peer.position = input;
            } else {
                if state.peers.len() >= MAX_PEERS
                    || state.peers.iter().filter(|p| p.session == session).count()
                        >= MAX_SESSION_PEERS
                {
                    return Err(busy());
                }
                state.peers.push(Peer {
                    instance_id: Uuid::new_v4().to_string(),
                    session,
                    actor: actor.to_string(),
                    position: input,
                    expires,
                });
            }
            live.signal(&mut state);
            Ok(())
        })
    }

    pub(super) fn collab_leave(&self, topic: &str, device: &str) -> Result<()> {
        validate_device(device)?;
        let session = self.session_hash();
        let live = &self.repo.collab;
        self.read_user(|tx, actor| {
            authorize(tx, actor, topic, TopicRole::Viewer)?;
            let mut state = live.lock();
            state.peers.retain(|p| {
                !(p.actor == actor
                    && p.session == session
                    && p.position.topic == topic
                    && p.position.device_id == device)
            });
            live.signal(&mut state);
            Ok(())
        })
    }

    pub(super) fn collab_pull(&self, input: Pull) -> Result<Snapshot> {
        validate_device(&input.device_id)?;
        let session = self.session_hash();
        let live = &self.repo.collab;
        let wait = Duration::from_millis(input.wait_ms.unwrap_or(0).min(MAX_WAIT_MS));
        let until = Instant::now() + wait;
        let mut waiter = None;
        loop {
            let (generation, peers) = {
                let mut state = live.lock();
                state.expire();
                let peers: Vec<_> = state
                    .peers
                    .iter()
                    .filter(|p| p.position.topic == input.topic)
                    .cloned()
                    .collect();
                (state.generation, peers)
            };
            let snapshot = self.read_user(|tx, actor| {
                let (summary, role) = authorize(tx, actor, &input.topic, TopicRole::Viewer)?;
                let revision = summary.revision;
                let document = (revision != input.after_revision)
                    .then(|| document(tx, summary))
                    .transpose()?;
                let activity: Option<u64> = tx
                    .query_row(
                        "SELECT version FROM topic_activity WHERE topic_id=?1",
                        [&input.topic],
                        |row| row.get(0),
                    )
                    .optional()?;
                let mut presence = Vec::new();
                for peer in peers {
                    let pos = &peer.position;
                    if pos.revision != revision
                        || (peer.actor == actor
                            && peer.session == session
                            && pos.device_id == input.device_id)
                    {
                        continue;
                    }
                    if let Some(cursor) = peer.cursor(tx)? {
                        presence.push(cursor);
                    }
                }
                // 游标仅包含本次可见状态，其他主题的写入不能通过全局序号泄露。
                let mut digest = Sha256::new();
                digest.update(live.nonce.as_bytes());
                serde_json::to_writer(
                    &mut digest,
                    &(&input.topic, actor, revision, role, activity, &presence),
                )
                .map_err(TopicError::storage)?;
                let mut bytes = [0; 8];
                bytes.copy_from_slice(&digest.finalize()[..8]);
                let event = u64::from_le_bytes(bytes) >> 11;
                Ok(Snapshot {
                    revision,
                    role,
                    presence,
                    event,
                    changed: document.is_some() || input.after_event != Some(event),
                    document,
                })
            })?;
            let remaining = until.saturating_duration_since(Instant::now());
            if snapshot.changed || remaining.is_zero() {
                return Ok(snapshot);
            }
            if waiter.is_none() {
                waiter = Some(live.reserve(session)?);
            }
            live.wait(generation, remaining);
        }
    }
}

impl Peer {
    fn cursor(self, tx: &Transaction<'_>) -> Result<Option<Cursor>> {
        let pos = self.position;
        let profile = tx
            .query_row(
                "SELECT a.id,a.kind,a.name,a.avatar FROM accounts a JOIN topics t ON t.id=?1
             WHERE a.id=?2 AND a.kind='user'
               AND (t.owner_id=a.id OR EXISTS (
                 SELECT 1 FROM topic_members WHERE topic_id=t.id AND account_id=a.id))
               AND (?3 IS NULL OR EXISTS (
                 SELECT 1 FROM account_tokens WHERE token_hash=?3 AND account_id=a.id
                   AND purpose='session' AND expires>unixepoch()))",
                params![pos.topic, self.actor, self.session],
                profile_row,
            )
            .optional()?;
        Ok(profile.map(|profile| Cursor {
            instance_id: self.instance_id,
            device_id: pos.device_id,
            profile,
            revision: pos.revision,
            anchor: pos.anchor,
            head: pos.head,
        }))
    }
}

#[cfg(test)]
mod tests {
    use super::*;

    #[test]
    fn expired_cursor_and_poll_limits_release_their_slots() {
        let live = Collaboration::default();
        let mut state = live.lock();
        state.peers.push(Peer {
            instance_id: Uuid::new_v4().to_string(),
            actor: "local".into(),
            session: None,
            position: Presence {
                topic: "test".into(),
                device_id: "tab".into(),
                revision: 1,
                anchor: 0,
                head: 0,
            },
            expires: Instant::now(),
        });
        state.expire();
        assert!(state.peers.is_empty());
        drop(state);
        let first = live.reserve(None).unwrap();
        let second = live.reserve(None).unwrap();
        assert!(live.reserve(None).is_err());
        let third = live.reserve(Some([1; 32])).unwrap();
        let fourth = live.reserve(Some([2; 32])).unwrap();
        assert!(live.reserve(Some([3; 32])).is_err());
        drop((first, second, third, fourth));
        assert_eq!(live.waiter_count(), 0);
    }
}
