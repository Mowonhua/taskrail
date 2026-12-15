CREATE TABLE IF NOT EXISTS discussion_agents (
    topic_id TEXT NOT NULL REFERENCES topics(id) ON DELETE CASCADE,
    task TEXT NOT NULL REFERENCES topic_task_ids(id),
    agent TEXT NOT NULL,
    inviter TEXT NOT NULL,
    PRIMARY KEY(task,agent,inviter),
    FOREIGN KEY(agent,inviter) REFERENCES agent_grants(agent_id,user_id) ON DELETE CASCADE
);
CREATE TRIGGER IF NOT EXISTS discussion_revoke AFTER UPDATE OF can_use ON agent_grants
WHEN NEW.can_use=0 BEGIN
    DELETE FROM discussion_agents WHERE agent=OLD.agent_id AND inviter=OLD.user_id;
END;
CREATE TRIGGER IF NOT EXISTS discussion_leave AFTER DELETE ON topic_members BEGIN
    DELETE FROM discussion_agents WHERE topic_id=OLD.topic_id AND inviter=OLD.account_id;
END;
CREATE TRIGGER IF NOT EXISTS discussion_demote AFTER UPDATE OF role ON topic_members
WHEN NEW.role<>'editor' BEGIN
    DELETE FROM discussion_agents WHERE topic_id=OLD.topic_id AND inviter=OLD.account_id;
END;

CREATE TABLE IF NOT EXISTS discussion_reads (
    agent TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    comment_id TEXT NOT NULL REFERENCES topic_comments(id) ON DELETE CASCADE,
    version INTEGER NOT NULL,
    fetched_at INTEGER NOT NULL,
    PRIMARY KEY(agent,comment_id)
);
CREATE INDEX IF NOT EXISTS discussion_reads_expiry ON discussion_reads(fetched_at);
CREATE TABLE IF NOT EXISTS discussion_sync (
    agent TEXT NOT NULL REFERENCES accounts(id) ON DELETE CASCADE,
    task TEXT NOT NULL REFERENCES topic_task_ids(id),
    through INTEGER NOT NULL,
    synced_at INTEGER NOT NULL,
    PRIMARY KEY(agent,task)
);
CREATE INDEX IF NOT EXISTS discussion_sync_expiry ON discussion_sync(synced_at);

-- 只保留各评论的末次变化。正文从当前评论读取，删除只留下标识。
CREATE TABLE IF NOT EXISTS discussion_changes (
    seq INTEGER PRIMARY KEY AUTOINCREMENT,
    task TEXT NOT NULL,
    comment_id TEXT NOT NULL UNIQUE,
    kind TEXT NOT NULL,
    changed_at INTEGER NOT NULL
);
CREATE INDEX IF NOT EXISTS discussion_delta ON discussion_changes(task,seq);
CREATE INDEX IF NOT EXISTS discussion_changes_expiry ON discussion_changes(changed_at);
CREATE TRIGGER IF NOT EXISTS discussion_created AFTER INSERT ON topic_comments BEGIN
    DELETE FROM discussion_changes WHERE comment_id=NEW.id;
    INSERT INTO discussion_changes(task,comment_id,kind,changed_at)
    VALUES(NEW.task,NEW.id,'created',NEW.created_at);
END;
CREATE TRIGGER IF NOT EXISTS discussion_edited AFTER UPDATE OF body,mentions ON topic_comments BEGIN
    DELETE FROM discussion_changes WHERE comment_id=NEW.id;
    INSERT INTO discussion_changes(task,comment_id,kind,changed_at)
    VALUES(NEW.task,NEW.id,'updated',CAST((julianday('now')-2440587.5)*86400000 AS INTEGER));
END;
CREATE TRIGGER IF NOT EXISTS discussion_deleted AFTER DELETE ON topic_comments BEGIN
    DELETE FROM discussion_changes WHERE comment_id=OLD.id;
    INSERT INTO discussion_changes(task,comment_id,kind,changed_at)
    VALUES(OLD.task,OLD.id,'deleted',CAST((julianday('now')-2440587.5)*86400000 AS INTEGER));
END;
