CREATE TABLE IF NOT EXISTS topics (
    id TEXT PRIMARY KEY NOT NULL,
    owner_id TEXT NOT NULL,
    name TEXT NOT NULL,
    icon TEXT,
    archived INTEGER NOT NULL DEFAULT 0,
    revision INTEGER NOT NULL DEFAULT 1 CHECK (revision > 0),
    text TEXT NOT NULL,
    anchors TEXT NOT NULL,
    deleted INTEGER NOT NULL DEFAULT 0
);
CREATE INDEX IF NOT EXISTS topics_owner ON topics(owner_id, deleted);

-- 删除待办或主题后仍保留归属，防止历史引用指向另一主题。
CREATE TABLE IF NOT EXISTS topic_task_ids (
    id TEXT PRIMARY KEY NOT NULL,
    topic_id TEXT NOT NULL REFERENCES topics(id)
);

CREATE TABLE IF NOT EXISTS topic_operations (
    topic_id TEXT NOT NULL REFERENCES topics(id),
    revision INTEGER NOT NULL,
    actor_id TEXT NOT NULL,
    kind TEXT NOT NULL,
    operation_id TEXT UNIQUE,
    request_hash TEXT,
    summary TEXT,
    PRIMARY KEY (topic_id, revision)
);
