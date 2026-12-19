CREATE TABLE IF NOT EXISTS service_settings (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    service_id TEXT NOT NULL,
    registration TEXT NOT NULL DEFAULT 'invite' CHECK (registration IN ('closed','invite','open'))
);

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

CREATE TABLE IF NOT EXISTS topic_archive (
    topic_id TEXT PRIMARY KEY NOT NULL REFERENCES topics(id),
    days INTEGER NOT NULL CHECK (days IN (0,30,90,180,365)),
    archived_at TEXT NOT NULL,
    next_due INTEGER
);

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

CREATE TABLE IF NOT EXISTS accounts (
    id TEXT PRIMARY KEY NOT NULL,
    kind TEXT NOT NULL CHECK (kind IN ('user', 'agent')),
    name TEXT NOT NULL UNIQUE COLLATE NOCASE,
    avatar TEXT,
    service_owner INTEGER NOT NULL DEFAULT 0 CHECK (service_owner IN (0, 1)),
    CHECK (kind = 'user' OR service_owner = 0),
    CHECK (id <> 'local' OR service_owner = 1)
);
CREATE UNIQUE INDEX IF NOT EXISTS accounts_owner ON accounts(service_owner) WHERE service_owner = 1;

CREATE TABLE IF NOT EXISTS closed_accounts (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE
);

CREATE VIEW IF NOT EXISTS current_users AS
    SELECT * FROM accounts WHERE kind='user' AND id NOT IN (SELECT account_id FROM closed_accounts);

CREATE TABLE IF NOT EXISTS account_service_keys (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    service_key TEXT NOT NULL UNIQUE
);

CREATE TABLE IF NOT EXISTS account_passwords (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id),
    password_hash TEXT NOT NULL,
    CHECK (account_id <> 'local')
);

CREATE TABLE IF NOT EXISTS opaque_server (
    singleton INTEGER PRIMARY KEY CHECK (singleton = 1),
    setup BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS opaque_passwords (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    credential_id TEXT NOT NULL UNIQUE,
    password_file BLOB NOT NULL
);

CREATE TABLE IF NOT EXISTS legacy_login_salts (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES opaque_passwords(account_id) ON DELETE CASCADE,
    salt TEXT NOT NULL
);

CREATE TABLE IF NOT EXISTS account_security (
    account_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    disabled INTEGER NOT NULL DEFAULT 0 CHECK (disabled IN (0,1)),
    login_epoch INTEGER NOT NULL DEFAULT 0,
    recovery_hash BLOB CHECK (length(recovery_hash) = 32),
    CHECK (account_id <> 'local')
);

CREATE TABLE IF NOT EXISTS account_tokens (
    id TEXT PRIMARY KEY NOT NULL,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    purpose TEXT NOT NULL CHECK (purpose IN ('session', 'invite', 'pair')),
    token_hash BLOB UNIQUE NOT NULL,
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS tokens_account ON account_tokens(account_id);
CREATE INDEX IF NOT EXISTS tokens_expiry ON account_tokens(expires);

CREATE TABLE IF NOT EXISTS session_devices (
    token_id TEXT PRIMARY KEY NOT NULL REFERENCES account_tokens(id) ON DELETE CASCADE,
    device_name TEXT,
    platform TEXT,
    created_at INTEGER,
    last_active_at INTEGER NOT NULL
);

CREATE TABLE IF NOT EXISTS agent_bindings (
    id TEXT PRIMARY KEY NOT NULL,
    agent_id TEXT UNIQUE NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    state TEXT NOT NULL CHECK (state IN ('pending', 'paired')),
    token_hash BLOB UNIQUE NOT NULL CHECK (length(token_hash) = 32),
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_bindings_expiry ON agent_bindings(expires);

CREATE TABLE IF NOT EXISTS agent_binding_sessions (
    id TEXT PRIMARY KEY NOT NULL,
    binding_id TEXT NOT NULL REFERENCES agent_bindings(id) ON DELETE CASCADE,
    token_hash BLOB UNIQUE NOT NULL CHECK (length(token_hash) = 32),
    expires INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS agent_binding_sessions_binding ON agent_binding_sessions(binding_id);
CREATE INDEX IF NOT EXISTS agent_binding_sessions_expiry ON agent_binding_sessions(expires);

CREATE TABLE IF NOT EXISTS agent_notifications (
    agent_id TEXT PRIMARY KEY NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    status TEXT NOT NULL CHECK (status IN ('pending','authorization','unsupported','verifying','verified')),
    failed INTEGER NOT NULL DEFAULT 0 CHECK (failed IN (0,1)),
    last_seen INTEGER NOT NULL,
    challenge_hash BLOB CHECK (length(challenge_hash)=32),
    challenge_expires INTEGER
);

CREATE VIEW IF NOT EXISTS agent_notification_status AS
    SELECT agent_id, CASE
        WHEN failed OR (status IN ('verifying','verified') AND last_seen<=unixepoch()-120)
             OR (status='verifying' AND challenge_expires<=unixepoch()) THEN 'error'
        ELSE status END AS status
    FROM agent_notifications;

CREATE VIEW IF NOT EXISTS active_agent_connections AS
    SELECT agent_id,id AS binding_id,state,expires FROM agent_bindings WHERE expires>unixepoch()
    UNION ALL
    SELECT t.account_id,NULL,'http',t.expires
    FROM account_tokens t JOIN accounts a ON a.id=t.account_id
    WHERE a.kind='agent' AND t.purpose='session' AND t.expires>unixepoch();

CREATE TABLE IF NOT EXISTS topic_members (
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    account_id TEXT NOT NULL REFERENCES accounts(id),
    role TEXT NOT NULL CHECK (role IN ('viewer', 'commenter', 'editor')),
    grant_id TEXT NOT NULL,
    PRIMARY KEY (topic_id, account_id)
);
CREATE INDEX IF NOT EXISTS members_account ON topic_members(account_id, topic_id);

CREATE TABLE IF NOT EXISTS topic_activity (
    topic_id TEXT PRIMARY KEY NOT NULL REFERENCES topics(id),
    version INTEGER NOT NULL
);

-- 同一目录的文件按摘要去重，只有向该主题实际上传过的图片才可被正文引用后下载。
CREATE TABLE IF NOT EXISTS topic_asset_uploads (
    topic_id TEXT NOT NULL REFERENCES topics(id),
    asset_id TEXT NOT NULL,
    PRIMARY KEY (topic_id, asset_id)
);

CREATE TABLE IF NOT EXISTS agent_grants (
    agent_id TEXT NOT NULL REFERENCES accounts(id),
    user_id TEXT NOT NULL REFERENCES accounts(id),
    can_manage INTEGER NOT NULL CHECK (can_manage IN (0, 1)),
    can_use INTEGER NOT NULL CHECK (can_use IN (0, 1)),
    CHECK (can_manage OR can_use),
    PRIMARY KEY (agent_id, user_id)
);
CREATE INDEX IF NOT EXISTS grants_user ON agent_grants(user_id, agent_id);
