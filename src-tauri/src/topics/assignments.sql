-- 历史委托、事件和评论保留已注销 Agent 的原始 ID。
CREATE TABLE IF NOT EXISTS topic_delegations (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    task TEXT NOT NULL REFERENCES topic_task_ids(id),
    agent TEXT NOT NULL,
    delegator TEXT NOT NULL REFERENCES accounts(id),
    reviewer TEXT,
    auto_complete INTEGER NOT NULL,
    include_history INTEGER NOT NULL,
    history_through INTEGER NOT NULL,
    context TEXT NOT NULL,
    work_dir TEXT,
    state TEXT NOT NULL CHECK(state IN ('pending','running','delivered','cancelling',
        'completed','cancelled','declined','force_ended','restored')),
    fence INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    CHECK (reviewer IS NULL OR (agent<>reviewer AND NOT auto_complete))
);
CREATE INDEX IF NOT EXISTS delegation_topic ON topic_delegations(topic_id,state);
CREATE INDEX IF NOT EXISTS delegation_agent ON topic_delegations(agent,updated_at);
CREATE INDEX IF NOT EXISTS delegation_reviewer ON topic_delegations(reviewer,updated_at);

CREATE TABLE IF NOT EXISTS delegation_images (
    assignment_id TEXT NOT NULL REFERENCES topic_delegations(id) ON DELETE CASCADE,
    source TEXT NOT NULL,
    snapshot TEXT NOT NULL,
    PRIMARY KEY(assignment_id,source)
);

CREATE TABLE IF NOT EXISTS delegation_events (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    assignment_id TEXT NOT NULL REFERENCES topic_delegations(id),
    actor TEXT NOT NULL,
    state TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    reason TEXT,
    comment_id TEXT
);
CREATE INDEX IF NOT EXISTS delegation_timeline ON delegation_events(assignment_id,seq);

CREATE TABLE IF NOT EXISTS topic_comments (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    id TEXT NOT NULL UNIQUE,
    topic_id TEXT NOT NULL REFERENCES topics(id),
    task TEXT NOT NULL REFERENCES topic_task_ids(id),
    author TEXT NOT NULL,
    body TEXT NOT NULL,
    root_id TEXT NOT NULL,
    reply_to TEXT,
    mentions TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL,
    assignment_id TEXT REFERENCES topic_delegations(id)
);
CREATE INDEX IF NOT EXISTS comments_task ON topic_comments(topic_id,task,seq);
CREATE INDEX IF NOT EXISTS comments_thread ON topic_comments(root_id,seq);

CREATE TABLE IF NOT EXISTS comment_image_uploads (
    topic_id TEXT NOT NULL REFERENCES topics(id),
    actor TEXT NOT NULL,
    asset_id TEXT NOT NULL,
    PRIMARY KEY(topic_id, actor, asset_id)
);

CREATE TABLE IF NOT EXISTS comment_images (
    topic_id TEXT NOT NULL REFERENCES topics(id),
    comment_id TEXT PRIMARY KEY REFERENCES topic_comments(id) ON DELETE CASCADE,
    images TEXT NOT NULL
);
CREATE INDEX IF NOT EXISTS comment_images_topic ON comment_images(topic_id);

CREATE TABLE IF NOT EXISTS topic_comment_likes (
    topic_id TEXT NOT NULL REFERENCES topics(id),
    comment_id TEXT NOT NULL REFERENCES topic_comments(id) ON DELETE CASCADE,
    actor TEXT NOT NULL REFERENCES accounts(id),
    PRIMARY KEY(comment_id,actor)
);

-- 队列只记录投递边界。重连时按当前权限读取评论，讨论资格独立校验。
CREATE TABLE IF NOT EXISTS topic_inbox (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    recipient TEXT NOT NULL REFERENCES accounts(id),
    topic_id TEXT NOT NULL REFERENCES topics(id),
    task TEXT NOT NULL,
    assignment_id TEXT REFERENCES topic_delegations(id),
    kind TEXT NOT NULL,
    created_at INTEGER NOT NULL,
    comment_id TEXT,
    root_id TEXT,
    through_seq INTEGER,
    acknowledged INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS inbox_pending ON topic_inbox(recipient,acknowledged,id);
CREATE INDEX IF NOT EXISTS inbox_access ON topic_inbox(assignment_id,recipient,root_id,through_seq);
