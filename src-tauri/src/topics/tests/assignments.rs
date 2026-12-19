use super::*;
use crate::topics::rpc::Rpc;
use serde_json::Value;
use uuid::Uuid;

const LEAF: &str = "dab837fb-7ba3-4481-a54d-3182b6058c7e";
const SIBLING: &str = "cf2549f8-7fbd-4c97-9872-7ab23f6fb67b";
const LOCAL: &str = "";

fn tree() -> CreateTopic {
    serde_json::from_value(
        json!({"id":TOPIC,"name":"树","text":"- [ ] P\n  - [ ] A\n  - [ ] B\n- [ ] C",
        "anchors":[{"id":FIRST,"from":0,"marker":2,"to":27},
                   {"id":LEAF,"from":10,"marker":12,"to":17,"parentId":FIRST},
                   {"id":SIBLING,"from":20,"marker":22,"to":27,"parentId":FIRST},
                   {"id":SECOND,"from":28,"marker":30,"to":35}]}),
    )
    .unwrap()
}

fn rpc(repo: &TopicRepository, token: &str, action: &str, params: Value) -> Result<Value> {
    let access = if token == LOCAL {
        repo.local()
    } else {
        repo.session(token)
    };
    Rpc::parse(json!({"action":action,"params":params}))?.execute(repo, access)
}

fn call(repo: &TopicRepository, token: &str, action: &str, params: Value) -> Value {
    rpc(repo, token, action, params).unwrap_or_else(|e| panic!("{action} failed: {e:?}"))
}

fn new_agent(repo: &TopicRepository, name: &str) -> SignedIn {
    repo.local().create_agent(name, None).unwrap()
}

fn delegate(repo: &TopicRepository, task: &str, agent: &SignedIn) -> Value {
    let rev = repo.local().read_topic(TOPIC).unwrap().summary.revision;
    call(
        repo,
        LOCAL,
        "delegate",
        json!({"topic":TOPIC,"task":task,"agent":agent.profile.id,"expectedRevision":rev}),
    )["id"]
        .clone()
}

fn post(repo: &TopicRepository, task: &str, body: &str) -> Value {
    call(
        repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":task,"body":body}),
    )
}

fn inbox(repo: &TopicRepository, token: &str) -> Value {
    call(repo, token, "inbox", json!({}))
}

fn notification_comments(repo: &TopicRepository, token: &str, event: &Value) -> Value {
    assert!(event.get("comments").is_none());
    let mode = if event["rootId"].is_string() {
        "thread"
    } else {
        "single"
    };
    call(
        repo,
        token,
        "comments",
        json!({"topic":event["topic"],"task":event["task"],
        "mode":mode,"rootId":event["rootId"],"commentId":event["commentId"]}),
    )["items"]
        .take()
}

fn save_tree(input: CreateTopic, rev: u64) -> SaveTopic {
    SaveTopic {
        id: TOPIC.to_owned(),
        text: input.text,
        anchors: input.anchors,
        expected_revision: rev,
        operation_id: Uuid::new_v4().to_string(),
    }
}

fn archive_fixture(text: &str) -> CreateTopic {
    let position = |name| text[..text.find(name).unwrap()].encode_utf16().count() - 6;
    let sibling = position("兄弟");
    let locked = position("受托");
    let mut input = twins();
    input.text = text.into();
    input.anchors = vec![
        TaskAnchor {
            id: FIRST.into(),
            from: sibling,
            marker: sibling + 2,
            to: sibling + 19,
            parent_id: None,
        },
        TaskAnchor {
            id: LEAF.into(),
            from: sibling + 11,
            marker: sibling + 13,
            to: sibling + 19,
            parent_id: Some(FIRST.into()),
        },
        TaskAnchor {
            id: SECOND.into(),
            from: locked,
            marker: locked + 2,
            to: locked + 8,
            parent_id: None,
        },
    ];
    input.anchors.sort_by_key(|a| a.from);
    input
}

fn claim_second(repo: &TopicRepository, text: &str) {
    repo.local().create_topic(archive_fixture(text)).unwrap();
    let agent = new_agent(repo, "执行");
    let id = delegate(repo, SECOND, &agent);
    call(repo, &agent.session.token, "claim", json!({"id":id}));
}

#[test]
fn archive_selection_only_changes_owned_topics_and_rolls_back_stale_batches() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let text = "- [ ] 受托\n\n# 归档\n\n- [x] 兄弟\n  - [x] 子项";
    owner.create_topic(archive_fixture(text)).unwrap();
    let mut other = archive_fixture(text);
    other.id = OTHER.into();
    for task in &mut other.anchors {
        task.id = Uuid::new_v4().to_string();
    }
    other.anchors[2].parent_id = Some(other.anchors[1].id.clone());
    owner.create_topic(other).unwrap();
    let mut update = archive(1);
    update.id = OTHER.into();
    owner.update_topic(update).unwrap();
    let list = call(&repo, LOCAL, "archive_topics", json!({}));
    assert_eq!(list[0]["count"], 2);
    assert_eq!(list[1]["archived"], true);
    let mut targets =
        json!([{"topic":TOPIC,"expectedRevision":1},{"topic":OTHER,"expectedRevision":1}]);
    let error = rpc(&repo, LOCAL, "clear_archives", json!({"topics":targets})).unwrap_err();
    assert_eq!(error.code, "TOPIC_CONFLICT");
    assert_eq!(owner.archive_settings(TOPIC).unwrap().count, 2);
    targets[1]["expectedRevision"] = json!(2);
    call(
        &repo,
        LOCAL,
        "set_archive_retentions",
        json!({"topics":targets,"days":90}),
    );
    assert_eq!(owner.archive_settings(TOPIC).unwrap().days, 90);
    assert_eq!(owner.archive_settings(OTHER).unwrap().days, 90);
    assert_eq!(
        call(&repo, LOCAL, "clear_archives", json!({"topics":targets})),
        4
    );
    assert_eq!(owner.archive_settings(TOPIC).unwrap().count, 0);
    assert_eq!(owner.archive_settings(OTHER).unwrap().count, 0);
}

#[test]
fn archive_cleanup_preserves_notes_active_tasks_and_preview_revision() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let text =
        "```md\n# 归档\n```\n\n- [x] 受托\n\n# 归档\n\n📝 备注\n\n- [x] 兄弟\n  - [x] 子项\n\n保留";
    owner.create_topic(archive_fixture(text)).unwrap();
    let preview = owner.archive_settings(TOPIC).unwrap();
    assert_eq!((preview.days, preview.count), (0, 2));
    assert_eq!(repo.clean_archives(i64::MAX).unwrap(), 0);
    owner
        .save_topic(save_tree(archive_fixture(&text.replace("📝", "更新")), 1))
        .unwrap();
    assert_eq!(
        owner
            .clear_archive(TOPIC, preview.revision)
            .unwrap_err()
            .code,
        "TOPIC_CONFLICT"
    );
    assert_eq!(owner.clear_archive(TOPIC, 2).unwrap(), 2);
    let doc = owner.read_topic(TOPIC).unwrap();
    assert_eq!(
        doc.text,
        "```md\n# 归档\n```\n\n- [x] 受托\n\n# 归档\n\n更新 备注\n\n\n保留"
    );
    assert_eq!(doc.anchors.len(), 1);
    assert_eq!(doc.anchors[0].id, SECOND);
    assert_eq!(doc.summary.revision, 3);
}

#[test]
fn archive_expiration_waits_for_newest_child_and_shifts_remaining_anchors() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let text =
        "# 归档\n<!-- taskrail:archive -->\n\n## 记录\n\n- [x] 兄弟\n  - [x] 子项\n- [x] 受托";
    owner.create_topic(archive_fixture(text)).unwrap();
    let conn = repo.connect().unwrap();
    conn.execute(
        "UPDATE topic_archive SET archived_at=json_object(?1,1,?2,2,?3,3)",
        [FIRST, LEAF, SECOND],
    )
    .unwrap();
    owner.set_archive_retention(TOPIC, 30).unwrap();
    let days = 30 * 86_400_000_i64;
    assert_eq!(repo.clean_archives(days + 1).unwrap(), 0);
    assert_eq!(repo.clean_archives(days + 2).unwrap(), 2);
    let doc = owner.read_topic(TOPIC).unwrap();
    assert_eq!(doc.anchors[0].id, SECOND);
    assert_eq!(
        doc.text,
        "# 归档\n<!-- taskrail:archive -->\n\n## 记录\n\n- [x] 受托"
    );
    owner.set_archive_retention(TOPIC, 0).unwrap();
    assert_eq!(repo.clean_archives(i64::MAX).unwrap(), 0);
}

#[test]
fn archive_retention_starts_unknown_dates_on_enable_and_resets_restored_tasks() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let owner = repo.local();
    let text = "# 归档\n\n- [x] 兄弟\n  - [x] 子项\n- [x] 受托";
    owner.create_topic(archive_fixture(text)).unwrap();
    let conn = repo.connect().unwrap();
    conn.execute("DELETE FROM topic_archive", []).unwrap();
    assert!(owner.set_archive_retention(TOPIC, 1).is_err());
    let start = super::super::delegation::now();
    owner.set_archive_retention(TOPIC, 30).unwrap();
    assert_eq!(repo.clean_archives(start + 30 * 86_400_000 - 1).unwrap(), 0);
    conn.execute(
        "UPDATE topic_archive SET archived_at=json_object(?1,1,?2,1,?3,1),next_due=1",
        [FIRST, LEAF, SECOND],
    )
    .unwrap();
    let restored = "- [ ] 兄弟\n  - [ ] 子项\n\n# 归档\n\n- [x] 受托";
    owner
        .save_topic(save_tree(archive_fixture(restored), 1))
        .unwrap();
    owner
        .save_topic(save_tree(archive_fixture(text), 2))
        .unwrap();
    assert_eq!(repo.clean_archives(start).unwrap(), 1);
    assert_eq!(owner.read_topic(TOPIC).unwrap().anchors.len(), 2);
    assert_eq!(open(&dir).clean_archives(i64::MAX).unwrap(), 2);
    assert_eq!(owner.archive_settings(TOPIC).unwrap().count, 0);
}

#[test]
fn locked_trees_sort_among_siblings_but_keep_their_section_and_members() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let group = "- [ ] 兄弟\n  - [ ] 子项";
    let original = format!("## 今天\n\n{group}\n- [ ] 受托");
    claim_second(&repo, &original);
    let agent = new_agent(&repo, "另一位");
    let id = delegate(&repo, FIRST, &agent);
    call(&repo, &agent.session.token, "claim", json!({"id":id}));
    let moved = format!("## 今天\n\n- [ ] 受托\n{group}");
    for invalid in [
        moved.replace("子项", "改写"),
        moved.replace("[ ] 子项", "[x] 子项"),
        moved.replace("受托\n", "受托\n\n## 明天\n\n"),
        moved.replace("受托\n", "受托\n- 记录\n"),
    ] {
        let input = archive_fixture(&invalid);
        anchors::validate(&input.text, &input.anchors).unwrap();
        assert_eq!(
            repo.local()
                .save_topic(save_tree(input, 1))
                .unwrap_err()
                .code,
            "TASK_LOCKED"
        );
    }
    let mut replaced = archive_fixture(&moved);
    replaced.anchors[2].id = OP.into();
    assert_eq!(
        repo.local()
            .save_topic(save_tree(replaced, 1))
            .unwrap_err()
            .code,
        "TASK_LOCKED"
    );
    for (rev, text) in [(1, moved), (2, original)] {
        let saved = repo
            .local()
            .save_topic(save_tree(archive_fixture(&text), rev))
            .unwrap();
        assert_eq!(saved.text, text);
    }
}

#[test]
fn nested_locked_task_sorts_by_identity_even_with_identical_text() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let id = delegate(&repo, LEAF, &agent);
    call(&repo, &agent.session.token, "claim", json!({"id":id}));
    for (rev, name) in [(1, "B"), (2, "A")] {
        let mut swapped = tree();
        swapped.text = format!("- [ ] P\n  - [ ] {name}\n  - [ ] A\n- [ ] C");
        swapped.anchors[1].id = SIBLING.into();
        swapped.anchors[2].id = LEAF.into();
        repo.local().save_topic(save_tree(swapped, rev)).unwrap();
    }
    let mut restored = tree();
    restored.text = restored.text.replace('B', "A");
    let saved = repo.local().save_topic(save_tree(restored, 3)).unwrap();
    assert_eq!(saved.anchors[1].id, LEAF);
    assert_eq!(saved.anchors[2].id, SIBLING);
    let mut edited = tree();
    edited.text = "- [ ] P\n  - [ ] 编辑\n  - [ ] A\n- [ ] C".into();
    edited.anchors[1].id = SIBLING.into();
    edited.anchors[2].id = LEAF.into();
    for (index, task) in edited.anchors.iter_mut().enumerate() {
        task.to += 1;
        if index >= 2 {
            task.from += 1;
            task.marker += 1;
        }
    }
    repo.local().save_topic(save_tree(edited, 4)).unwrap();
}

#[test]
fn claimed_task_allows_archiving_and_restoring_the_preceding_tree() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let original = "- [ ] 兄弟\n  - [x] 子项\n- [ ] 受托";
    let archived = "- [ ] 受托\n\n# 归档\n\n- [x] 兄弟\n  - [x] 子项\n";
    let restored = "- [ ] 兄弟\n  - [x] 子项\n\n- [ ] 受托\n\n# 归档\n\n";
    claim_second(&repo, original);
    for (rev, text) in [(1, archived), (2, original), (3, archived), (4, restored)] {
        let saved = repo
            .local()
            .save_topic(save_tree(archive_fixture(text), rev))
            .unwrap();
        assert_eq!(saved.summary.revision, rev + 1);
    }
}

#[test]
fn only_a_complete_tree_in_the_matching_archive_section_can_cross_a_lock() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let path = "## 周一\n\n#### 🔧\n\n";
    let original = format!("# 计划\n\n{path}- [ ] 兄弟\n  - [x] 子项\n- 记录\n- [ ] 受托");
    let active = format!("# 计划\n\n{path}- 记录\n- [ ] 受托");
    let heading = "# 归档\n<!-- taskrail:archive -->\n\n";
    let completed = "- [x] 兄弟\n  - [x] 子项\n";
    let archived = format!("{active}\n\n{heading}{path}{completed}");
    claim_second(&repo, &original);
    let reject = |input: CreateTopic| {
        let text = input.text.clone();
        let error = repo.local().save_topic(save_tree(input, 1)).unwrap_err();
        assert_eq!(error.code, "TASK_LOCKED", "{text}");
    };
    for invalid in [
        format!("{active}\n\n{completed}"),
        format!("{active}\n\n{heading}{completed}"),
        format!("{active}\n\n{heading}## 周二\n\n#### 🔧\n\n{completed}"),
        format!("{active}\n\n{heading}## 周一\n\n### 🔧\n\n{completed}"),
        format!("{active}\n\n{heading}{path}{completed}\n# 正文\n"),
        format!("{active}\n\n```\n\n{heading}{path}```\n\n{completed}"),
        format!("{active}\n\n$$\n\n{heading}{path}$$\n\n{completed}"),
        format!("{active}\n\n<pre>\n\n{heading}{path}</pre>\n\n{completed}"),
        format!("{active}\n{heading}{path}{completed}"),
        archived.replace("<!-- taskrail:archive -->\n", ""),
        archived.replace("[x] 子项", "[ ] 子项"),
        archived.replace("[x] 兄弟", "[ ] 兄弟"),
        archived.replace("子项", "改写"),
        archived.replace("- 记录\n- [ ] 受托", "- [ ] 受托\n- 记录"),
        archived.replacen(path, "", 1),
    ] {
        reject(archive_fixture(&invalid));
    }
    let mut renamed = archive_fixture(&archived);
    renamed.anchors[2].id = OP.into();
    reject(renamed);
    let mut edited = archive_fixture(&archived);
    edited.text = archived.replace("受托", "改写");
    reject(edited);
    let saved = repo
        .local()
        .save_topic(save_tree(archive_fixture(&archived), 1))
        .unwrap();
    assert_eq!(saved.text, archived);
    let restored = repo
        .local()
        .save_topic(save_tree(archive_fixture(&original), 2))
        .unwrap();
    assert_eq!(restored.text, original);
}

#[test]
fn latest_claim_locks_content_members_ancestors_and_moves_but_not_siblings() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let token = &agent.session.token;
    let id = delegate(&repo, LEAF, &agent);
    let overlap = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"expectedRevision":1});
    assert_eq!(
        rpc(&repo, LOCAL, "delegate", overlap).unwrap_err().code,
        "TASK_LOCKED"
    );
    let sibling = delegate(&repo, SIBLING, &agent);
    let mut input = save_tree(tree(), 1);
    input.text = input.text.replace('A', "新");
    repo.local().save_topic(input).unwrap();
    let pending = post(&repo, LEAF, "等待接取");
    post(&repo, SIBLING, "非受托分支");
    let claimed = call(&repo, token, "claim", json!({"id":id}));
    assert_eq!(claimed["comments"], json!([pending]));
    assert_eq!(claimed["text"], "- [ ] 新");
    assert_eq!(claimed["tasks"], json!([LEAF]));
    assert!(rpc(&repo, token, "read_topic", json!({"id":TOPIC})).is_err());
    let check = |input: SaveTopic| {
        anchors::validate(&input.text, &input.anchors).unwrap();
        assert_eq!(
            repo.local().save_topic(input).unwrap_err().code,
            "TASK_LOCKED"
        );
    };
    check(save_tree(tree(), 2));
    let mut input = save_tree(tree(), 2);
    input.text = input.text.replace('A', "新");
    let mut toggled = input.clone();
    toggled.text = toggled.text.replacen("[ ]", "[x]", 1);
    check(toggled);
    let mut reparented = input.clone();
    reparented.anchors[0].id = OP.into();
    for i in [1, 2] {
        reparented.anchors[i].parent_id = Some(OP.into());
    }
    check(reparented);
    let mut moved = input.clone();
    moved.text = "- [ ] C\n- [ ] P\n  - [ ] 新\n  - [ ] B".into();
    moved.anchors.rotate_right(1);
    for (i, t) in moved.anchors.iter_mut().enumerate() {
        let shift = if i == 0 { -28 } else { 8 };
        t.from = t.from.checked_add_signed(shift).unwrap();
        t.to = t.to.checked_add_signed(shift).unwrap();
        t.marker = t.marker.checked_add_signed(shift).unwrap();
    }
    check(moved);
    let mut indent = input.clone();
    indent.text = indent.text.replace("  - [ ] 新", "   - [ ] 新");
    indent.anchors[0].to += 1;
    indent.anchors[1].marker += 1;
    indent.anchors[1].to += 1;
    for t in &mut indent.anchors[2..] {
        t.from += 1;
        t.marker += 1;
        t.to += 1;
    }
    check(indent);
    input.text = input.text.replace('B', "改");
    repo.local().save_topic(input).unwrap();
    assert_eq!(
        call(&repo, token, "claim", json!({"id":sibling}))["text"],
        "- [ ] 改"
    );
    assert!(repo.local().delete_topic(TOPIC, 3).is_err());
    assert!(repo.local().update_topic(archive(3)).is_err());
}

#[test]
fn edited_mentions_notify_added_accounts_once_and_keep_the_claim_boundary() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "test");
    let token = &agent.session.token;
    let id = delegate(&repo, LEAF, &agent);
    let old = post(&repo, LEAF, "等待接取");
    call(&repo, token, "claim", json!({"id":id}));
    let hidden = post(&repo, LEAF, "未提及");
    call(
        &repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"交付"}),
    );
    let span = json!({"id": agent.profile.id,"start":3,"text":"@test"});
    let mut edit = json!({"id":old["id"],"body":"🍀 @test @test","mentions":[agent.profile.id],
        "mentionSpans":[span]});
    let saved = call(&repo, LOCAL, "edit_comment", edit.clone());
    assert_eq!(saved["mentionSpans"], json!([span]));
    let events = inbox(&repo, token);
    assert_eq!(events[0]["kind"], "mention");
    assert_eq!(events[0]["assignmentId"], id);
    assert_eq!(
        notification_comments(&repo, token, &events[0]),
        json!([saved])
    );
    edit["body"] = json!("🍀 @test 修改正文");
    call(&repo, LOCAL, "edit_comment", edit.clone());
    assert_eq!(inbox(&repo, token).as_array().unwrap().len(), 1);
    edit["mentionSpans"][0]["start"] = json!(1);
    assert!(rpc(&repo, LOCAL, "edit_comment", edit).is_err());
    call(
        &repo,
        LOCAL,
        "edit_comment",
        json!({"id":old["id"],"body":"@test","mentions":[]}),
    );
    assert_eq!(inbox(&repo, token).as_array().unwrap().len(), 1);
    call(&repo, token, "resume", json!({"id":id,"fence":1}));
    let like = |comment: &Value, fence: i64| {
        rpc(
            &repo,
            token,
            "like_comment",
            json!({"id":comment["id"],"assignmentId":id,"fence":fence,"liked":true}),
        )
    };
    assert_eq!(like(&hidden, 2).unwrap()["liked"], true);
    assert!(like(&old, 1).is_err());
    assert_eq!(like(&old, 2).unwrap()["liked"], true);
}

#[test]
fn explicit_mentions_deliver_one_floor_and_replies_only_one_message() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "小墨");
    let other = new_agent(&repo, "旁观");
    let token = &agent.session.token;
    let root = post(&repo, LEAF, "旧楼");
    let args = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"expectedRevision":1,
        "context":[{"from":28,"to":35}],"includeHistory":false});
    let id = call(&repo, LOCAL, "delegate", args)["id"].clone();
    let mut change = save_tree(tree(), 1);
    change.text = change.text.replace('C', "变");
    repo.local().save_topic(change).unwrap();
    post(&repo, LEAF, "接取前的另一楼");
    assert_eq!(inbox(&repo, token)[0]["kind"], "pending");
    let claim = call(&repo, token, "claim", json!({"id":id}));
    assert_eq!(claim["context"], json!(["- [ ] C"]));
    assert_eq!(claim["comments"], json!([]));
    let target = json!({"topic":TOPIC,"task":LEAF});
    assert_eq!(
        call(&repo, token, "comments", target.clone())["items"]
            .as_array()
            .unwrap()
            .len(),
        2
    );
    post(&repo, LEAF, "@小墨");
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"只讨论","mentions":[other.profile.id],"replyTo":root["id"]}),
    );
    assert_eq!(inbox(&repo, token), json!([]));
    assert_eq!(inbox(&repo, &other.session.token)[0]["kind"], "mention");
    let discussion = call(&repo, &other.session.token, "notify_inbox", json!({}));
    assert_eq!(discussion[0]["conversationKey"], format!("{TOPIC}:{LEAF}"));
    let mention = call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"请看","mentions":[agent.profile.id,agent.profile.id],"replyTo":root["id"]}),
    );
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"稍后","replyTo":root["id"]}),
    );
    let events = inbox(&repo, token);
    assert_eq!(events.as_array().unwrap().len(), 1);
    let page = notification_comments(&repo, token, &events[0]);
    let floor = page.as_array().unwrap();
    assert_eq!(
        floor
            .iter()
            .map(|c| c["body"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["旧楼", "只讨论", "请看"]
    );
    assert_eq!(
        call(&repo, token, "comments", target.clone())["items"]
            .as_array()
            .unwrap()
            .len(),
        6
    );
    call(&repo, token, "ack", json!({"through":events[0]["id"]}));
    let answer = call(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"问","replyTo":mention["id"],
        "assignmentId":id,"fence":1,"mentions":[LOCAL_ACTOR]}),
    );
    assert_eq!(answer["rootId"], root["id"]);
    assert_eq!(inbox(&repo, LOCAL).as_array().unwrap().len(), 1);
    for mentions in [json!([]), json!([agent.profile.id])] {
        call(
            &repo,
            LOCAL,
            "post_comment",
            json!({"topic":TOPIC,"task":LEAF,"body":"答","replyTo":answer["id"],"mentions":mentions}),
        );
    }
    let repo = open(&dir);
    let first = call(&repo, token, "inbox", json!({"limit":1}));
    assert_eq!(first[0]["kind"], "reply");
    assert_eq!(
        rpc(&repo, LOCAL, "notify_inbox", json!({}))
            .unwrap_err()
            .code,
        "TOPIC_FORBIDDEN"
    );
    assert_eq!(
        call(&repo, token, "notify_inbox", json!({"limit":1})),
        json!([{"id":first[0]["id"],"kind":"reply","assignmentId":id,
            "topic":TOPIC,"task":LEAF,"conversationKey":format!("{TOPIC}:{FIRST}"),
            "commentId":first[0]["commentId"],"createdAt":first[0]["createdAt"]}])
    );
    assert_eq!(
        notification_comments(&repo, token, &first[0])
            .as_array()
            .unwrap()
            .len(),
        1
    );
    let next = call(&repo, token, "inbox", json!({"after":first[0]["id"]}));
    assert_eq!(next.as_array().unwrap().len(), 1);
    assert_eq!(next[0]["kind"], "mention");
    assert_eq!(
        call(
            &repo,
            token,
            "notify_inbox",
            json!({"after":first[0]["id"]})
        ),
        json!([{"id":next[0]["id"],"kind":"mention","assignmentId":id,
            "topic":TOPIC,"task":LEAF,"conversationKey":format!("{TOPIC}:{FIRST}"),
            "commentId":next[0]["commentId"],"createdAt":next[0]["createdAt"]}])
    );
    assert_eq!(
        notification_comments(&repo, token, &next[0])
            .as_array()
            .unwrap()
            .len(),
        7
    );
    assert_eq!(
        call(&repo, token, "inbox", json!({"newestFirst":true,"limit":1})),
        next
    );
    let exact = json!({"eventId":next[0]["id"]});
    assert_eq!(call(&repo, token, "inbox", exact.clone()), next);
    assert_eq!(
        call(&repo, &other.session.token, "inbox", exact.clone()),
        json!([])
    );
    assert!(rpc(
        &repo,
        token,
        "ack",
        json!({"eventId":next[0]["id"],"through":next[0]["id"]})
    )
    .is_err());
    call(&repo, token, "ack", exact.clone());
    assert_eq!(call(&repo, token, "inbox", exact), json!([]));
    assert_eq!(inbox(&repo, token), first);
    assert!(rpc(
        &repo,
        token,
        "comments",
        json!({"topic":TOPIC,"task":SECOND})
    )
    .is_err());
    assert!(rpc(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"无租约"})
    )
    .is_err());
    assert!(rpc(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":SECOND,"body":"跨任务","replyTo":answer["id"]})
    )
    .is_err());
    call(&repo, LOCAL, "restore_todo", json!({"id":id}));
    assert_eq!(inbox(&repo, token)[0]["assignmentId"], Value::Null);
    assert!(rpc(&repo, token, "comments", target).is_ok());
    assert_eq!(
        call(&repo, LOCAL, "task_activity", json!({"topic":TOPIC}))[1]["commentCount"],
        9
    );
}

#[test]
fn review_is_explicit_and_only_the_delegator_owner_or_reviewer_can_accept() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let reviewer = new_agent(&repo, "验收");
    let editor = member(&repo, TopicRole::Editor);
    let token = &agent.session.token;
    let review = &reviewer.session.token;
    let args = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"reviewer":reviewer.profile.id,"expectedRevision":1});
    let mut invalid = args.clone();
    invalid["autoComplete"] = json!(true);
    assert!(rpc(&repo, LOCAL, "delegate", invalid).is_err());
    let mut invalid = args.clone();
    invalid["reviewer"] = json!(agent.profile.id);
    assert!(rpc(&repo, LOCAL, "delegate", invalid).is_err());
    let historical = post(&repo, LEAF, "历史");
    let id = call(&repo, LOCAL, "delegate", args)["id"].clone();
    let key = json!({"id":id});
    let claim = call(&repo, token, "claim", key.clone());
    assert_eq!(claim["comments"][0]["id"], historical["id"]);
    assert!(rpc(&repo, LOCAL, "accept", key.clone()).is_err());
    assert!(rpc(&repo, review, "assignment", key.clone()).is_err());
    let mut delivery = json!({"id":id,"fence":1,"body":"初稿"});
    assert_eq!(
        call(&repo, token, "deliver", delivery.clone())["state"],
        "delivered"
    );
    let notice = inbox(&repo, review);
    assert_eq!(notice[0]["kind"], "delivery");
    assert_eq!(
        notification_comments(&repo, review, &notice[0])[0]["mentions"],
        json!([reviewer.profile.id])
    );
    assert_eq!(inbox(&repo, LOCAL), json!([]));
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"谢谢","replyTo":notice[0]["commentId"]}),
    );
    assert_eq!(
        call(&repo, token, "assignment", key.clone())["assignment"]["state"],
        "delivered"
    );
    for denied in [token, &editor.session.token] {
        assert!(rpc(&repo, denied, "accept", key.clone()).is_err());
    }
    assert_eq!(
        call(&repo, token, "resume", json!({"id":id,"fence":1}))["fence"],
        2
    );
    assert_eq!(
        rpc(&repo, token, "deliver", delivery.clone())
            .unwrap_err()
            .code,
        "STALE_LEASE"
    );
    assert!(rpc(&repo, review, "accept", key.clone()).is_err());
    delivery["fence"] = json!(2);
    call(&repo, token, "deliver", delivery);
    assert_eq!(
        call(&repo, review, "accept", key.clone())["state"],
        "completed"
    );
    let doc = repo.local().read_topic(TOPIC).unwrap();
    assert_eq!(doc.summary.revision, 2);
    assert_eq!(doc.anchors, tree().anchors);
    assert_eq!(doc.text, "- [x] P\n  - [x] A\n  - [x] B\n- [ ] C");
    assert!(call(&repo, token, "assignment", key)["text"].is_null());
    let auto = call(
        &repo,
        LOCAL,
        "delegate",
        json!({"topic":TOPIC,"task":SECOND,"expectedRevision":2,"agent":agent.profile.id,"autoComplete":true}),
    );
    call(&repo, token, "claim", json!({"id":auto["id"]}));
    assert_eq!(
        call(
            &repo,
            token,
            "deliver",
            json!({"id":auto["id"],"fence":1,"body":"完成"})
        )["state"],
        "completed"
    );
    assert!(repo
        .local()
        .read_topic(TOPIC)
        .unwrap()
        .text
        .ends_with("- [x] C"));
}

#[test]
fn late_actions_cannot_cross_stop_reassignment_or_backup_restore() {
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(std::sync::Mutex::new(()))).unwrap();
    let repo = &store.repo;
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(repo, "执行");
    let token = &agent.session.token;
    let first = delegate(repo, FIRST, &agent);
    assert_eq!(
        call(repo, LOCAL, "cancel", json!({"id":first}))["state"],
        "cancelled"
    );
    assert!(rpc(repo, token, "claim", json!({"id":first})).is_err());
    let second = delegate(repo, FIRST, &agent);
    assert_eq!(
        call(repo, token, "decline", json!({"id":second,"reason":"忙"}))["state"],
        "declined"
    );
    for (action, expected) in [("confirm_stop", "cancelled"), ("force_end", "force_ended")] {
        let id = delegate(repo, FIRST, &agent);
        let key = json!({"id":id});
        call(repo, token, "claim", key.clone());
        call(repo, token, "heartbeat", json!({"id":id,"fence":1}));
        assert_eq!(
            call(repo, LOCAL, "cancel", key.clone())["state"],
            "cancelling"
        );
        assert_eq!(inbox(repo, token)[0]["kind"], "cancelling");
        assert!(rpc(
            repo,
            token,
            "deliver",
            json!({"id":id,"fence":1,"body":"晚到"})
        )
        .is_err());
        let result = if action == "confirm_stop" {
            call(repo, token, action, json!({"id":id,"fence":1}))
        } else {
            call(repo, LOCAL, action, key.clone())
        };
        assert_eq!(result["state"], expected);
        let replacement = delegate(repo, FIRST, &agent);
        call(repo, token, "claim", json!({"id":replacement}));
        assert!(rpc(
            repo,
            token,
            "post_comment",
            json!({"topic":TOPIC,"task":LEAF,"assignmentId":id,"fence":1,"body":"晚到"})
        )
        .is_err());
        assert!(rpc(repo, LOCAL, "restore_todo", key).is_err());
        call(repo, LOCAL, "restore_todo", json!({"id":replacement}));
    }
    let id = delegate(repo, FIRST, &agent);
    let key = json!({"id":id});
    call(repo, token, "claim", key.clone());
    let comment = post(repo, FIRST, "保留");
    let snapshot = store.manual().unwrap();
    call(repo, LOCAL, "delete_comment", json!({"id":comment["id"]}));
    store.restore(&snapshot.id).unwrap();
    assert_eq!(
        call(repo, LOCAL, "assignment", key)["assignment"]["state"],
        "force_ended"
    );
    assert!(rpc(
        repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"晚到"})
    )
    .is_err());
    assert_eq!(
        call(repo, LOCAL, "comments", json!({"topic":TOPIC,"task":FIRST}))[0]["body"],
        "保留"
    );
    delegate(repo, FIRST, &agent);
}

#[test]
fn reviewer_fallback_revocation_and_timeout_are_rechecked_on_reconnect() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let reviewer = new_agent(&repo, "验收");
    let token = &agent.session.token;
    let args = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"reviewer":reviewer.profile.id,"expectedRevision":1});
    let id = call(&repo, LOCAL, "delegate", args)["id"].clone();
    repo.connect()
        .unwrap()
        .execute(
            "UPDATE topic_delegations SET updated_at=updated_at-310000",
            [],
        )
        .unwrap();
    assert_eq!(inbox(&repo, LOCAL)[0]["kind"], "timeout");
    assert_eq!(inbox(&repo, LOCAL).as_array().unwrap().len(), 1);
    call(&repo, token, "claim", json!({"id":id}));
    assert_eq!(inbox(&repo, LOCAL), json!([]));
    repo.local()
        .revoke_agent_session(&reviewer.profile.id)
        .unwrap();
    call(
        &repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"交付"}),
    );
    let notices = inbox(&repo, LOCAL);
    assert_eq!(notices.as_array().unwrap().len(), 1);
    assert_eq!(notices[0]["kind"], "delivery");
    assert_eq!(notices[0]["comments"][0]["mentions"], json!([LOCAL_ACTOR]));
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"继续","mentions":[agent.profile.id]}),
    );
    assert_eq!(inbox(&repo, token).as_array().unwrap().len(), 1);
    repo.local()
        .set_agent_rights(
            &agent.profile.id,
            LOCAL_ACTOR,
            AgentRights {
                can_use: false,
                can_manage: true,
            },
        )
        .unwrap();
    assert_eq!(inbox(&repo, token), json!([]));
    assert_eq!(call(&repo, token, "notify_inbox", json!({})), json!([]));
    assert_eq!(call(&repo, token, "assignments", json!({})), json!([]));
    assert!(rpc(&repo, token, "resume", json!({"id":id,"fence":1})).is_err());
    assert!(rpc(
        &repo,
        token,
        "comments",
        json!({"topic":TOPIC,"task":FIRST})
    )
    .is_err());
    assert_eq!(
        call(&repo, LOCAL, "accept", json!({"id":id}))["state"],
        "completed"
    );
}

#[test]
fn only_commenters_can_post_and_only_authors_can_change_their_comments() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let member = member(&repo, TopicRole::Viewer);
    let token = &member.session.token;
    let args = json!({"topic":TOPIC,"task":FIRST,"body":"你好","mentions":[LOCAL_ACTOR]});
    assert!(rpc(&repo, token, "post_comment", args.clone()).is_err());
    repo.local()
        .set_member(TOPIC, &member.profile.id, Some(TopicRole::Commenter))
        .unwrap();
    let c = call(&repo, token, "post_comment", args);
    let edit = json!({"id":c["id"],"body":"修改"});
    assert!(rpc(&repo, LOCAL, "edit_comment", edit.clone()).is_err());
    assert_eq!(call(&repo, token, "edit_comment", edit)["body"], "修改");
    for liked in [true, true, false] {
        assert_eq!(
            call(
                &repo,
                LOCAL,
                "like_comment",
                json!({"id":c["id"],"liked":liked})
            )["likes"],
            i64::from(liked)
        );
    }
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"回复","replyTo":c["id"]}),
    );
    assert_eq!(inbox(&repo, token)[0]["comments"][0]["body"], "回复");
    repo.local()
        .set_member(TOPIC, &member.profile.id, None)
        .unwrap();
    assert_eq!(inbox(&repo, token), json!([]));
    assert!(rpc(&repo, token, "delete_comment", json!({"id":c["id"]})).is_err());
    repo.local()
        .set_member(TOPIC, &member.profile.id, Some(TopicRole::Commenter))
        .unwrap();
    call(&repo, token, "delete_comment", json!({"id":c["id"]}));
    assert_eq!(
        call(
            &repo,
            LOCAL,
            "comments",
            json!({"topic":TOPIC,"task":FIRST})
        ),
        json!([])
    );
}

fn member(repo: &TopicRepository, role: TopicRole) -> SignedIn {
    let invite = repo.local().invite().unwrap();
    let user = repo
        .register(&invite.token, "成员", "temporary-example-pass", None)
        .unwrap();
    repo.local()
        .set_member(TOPIC, &user.profile.id, Some(role))
        .unwrap();
    user
}

#[test]
fn reviewer_discussion_only_reaches_executor_on_explicit_contact_and_rechecks_session() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let reviewer = new_agent(&repo, "验收");
    let token = &agent.session.token;
    let id = call(
        &repo,
        LOCAL,
        "delegate",
        json!({
            "topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"reviewer":reviewer.profile.id,
            "expectedRevision":1,"includeHistory":false
        }),
    )["id"]
        .clone();
    call(&repo, token, "claim", json!({"id":id}));
    call(
        &repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"交付"}),
    );
    let root = post(&repo, FIRST, "另开讨论");
    let args = json!({"topic":TOPIC,"task":FIRST,
        "replyTo":root["id"],"body":"普通讨论","mentions":[reviewer.profile.id]});
    let question = call(&repo, LOCAL, "post_comment", args);
    let mut answer = json!({"topic":TOPIC,"task":FIRST,"assignmentId":id,"fence":1,
        "replyTo":question["id"],"body":"答复"});
    call(
        &repo,
        &reviewer.session.token,
        "post_comment",
        answer.clone(),
    );
    assert_eq!(inbox(&repo, token), json!([]));
    answer["mentions"] = json!([agent.profile.id]);
    call(&repo, &reviewer.session.token, "post_comment", answer);
    assert_eq!(
        notification_comments(&repo, token, &inbox(&repo, token)[0])
            .as_array()
            .unwrap()
            .len(),
        4
    );
    repo.local()
        .revoke_agent_session(&reviewer.profile.id)
        .unwrap();
    let notices = inbox(&repo, LOCAL);
    assert_eq!(
        notices
            .as_array()
            .unwrap()
            .iter()
            .filter(|n| n["kind"] == "delivery")
            .count(),
        1
    );
    assert_eq!(inbox(&repo, LOCAL), notices);
}

#[test]
fn delete_agent_preserves_history_and_releases_name() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "执行");
    let token = &agent.session.token;
    let id = delegate(&repo, SECOND, &agent);
    let params = json!({"agent":agent.profile.id});
    assert!(rpc(&repo, LOCAL, "delete_agent", params.clone()).is_err());
    call(&repo, token, "claim", json!({"id":id}));
    call(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":SECOND,"body":"记录","assignmentId":id,"fence":1}),
    );
    call(&repo, LOCAL, "restore_todo", json!({"id":id}));
    let invite = repo.local().invite().unwrap();
    let guest = repo
        .register(&invite.token, "成员", "temporary-example-pass", None)
        .unwrap();
    repo.local()
        .set_agent_rights(
            &agent.profile.id,
            &guest.profile.id,
            AgentRights {
                can_use: true,
                can_manage: false,
            },
        )
        .unwrap();
    assert!(rpc(&repo, &guest.session.token, "delete_agent", params.clone()).is_err());
    call(&repo, LOCAL, "delete_agent", params);
    assert!(repo.local().agents().unwrap().is_empty());
    assert!(repo.session(token).profile().is_err());
    assert_ne!(new_agent(&repo, "执行").profile.id, agent.profile.id);
    let history = call(&repo, LOCAL, "assignment", json!({"id":id}));
    assert_eq!(history["assignment"]["agent"]["name"], "已注销 Agent");
    let comments = call(
        &repo,
        LOCAL,
        "comments",
        json!({"topic":TOPIC,"task":SECOND}),
    );
    assert_eq!(comments[0]["body"], "记录");
    assert_eq!(comments[0]["author"]["name"], "已注销 Agent");
}

#[test]
fn standalone_discussion_grants_only_the_named_task() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "讨论");
    let stranger = new_agent(&repo, "路人");
    let token = &agent.session.token;
    let target = json!({"topic":TOPIC,"task":FIRST});
    let people = call(&repo, LOCAL, "discussion_agents", target.clone());
    assert_eq!(people["candidates"].as_array().unwrap().len(), 2);
    assert!(rpc(&repo, token, "task", target.clone()).is_err());
    let root = post(&repo, FIRST, "早期讨论");
    let invite = json!({"topic":TOPIC,"task":FIRST,"body":"请看","mentions":[agent.profile.id]});
    let commenter = member(&repo, TopicRole::Commenter);
    assert_eq!(
        call(
            &repo,
            &commenter.session.token,
            "post_comment",
            invite.clone()
        )["mentions"],
        json!([])
    );
    assert!(rpc(&repo, token, "task", target.clone()).is_err());
    call(&repo, LOCAL, "post_comment", invite);
    let detail = call(&repo, token, "task", target.clone());
    assert_eq!(detail["text"], "- [ ] P\n  - [ ] A\n  - [ ] B");
    assert_eq!(detail["tasks"], json!([FIRST, LEAF, SIBLING]));
    assert_eq!(detail["discussion"]["total"], 3);
    assert!(detail.get("workDir").is_none());
    for task in [LEAF, SECOND] {
        assert!(rpc(&repo, token, "comments", json!({"topic":TOPIC,"task":task})).is_err());
    }
    assert_eq!(inbox(&repo, token)[0]["assignmentId"], Value::Null);
    let reply = call(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"答复",
        "mentions":[stranger.profile.id],"replyTo":root["id"]}),
    );
    assert_eq!(reply["mentions"], json!([]));
    assert!(rpc(&repo, &stranger.session.token, "task", target.clone()).is_err());
    assert_eq!(
        call(
            &repo,
            token,
            "like_comment",
            json!({"id":root["id"],"liked":true})
        )["liked"],
        true
    );
    let remove = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id});
    assert!(rpc(
        &repo,
        &commenter.session.token,
        "remove_discussion_agent",
        remove.clone()
    )
    .is_err());
    call(&repo, LOCAL, "remove_discussion_agent", remove);
    assert_eq!(inbox(&repo, token), json!([]));
    assert!(rpc(&repo, token, "comments", target.clone()).is_err());
    let id = delegate(&repo, FIRST, &agent);
    call(&repo, token, "claim", json!({"id":id}));
    let remove = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id});
    assert!(rpc(&repo, LOCAL, "remove_discussion_agent", remove.clone()).is_err());
    call(
        &repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"完成"}),
    );
    call(&repo, LOCAL, "accept", json!({"id":id}));
    assert!(rpc(&repo, token, "task", target).is_ok());
    let posted = call(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"补充"}),
    );
    assert_eq!(posted["body"], "补充");
    call(&repo, LOCAL, "remove_discussion_agent", remove);
    assert!(rpc(
        &repo,
        token,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"失效"})
    )
    .is_err());
}

#[test]
fn discussion_pages_track_versions_and_expire_after_three_days() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "讨论");
    let token = &agent.session.token;
    let read = |mode: &str, mut options: Value| {
        options["topic"] = json!(TOPIC);
        options["task"] = json!(FIRST);
        options["mode"] = json!(mode);
        call(&repo, token, "comments", options)
    };
    let root = call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":FIRST,"body":"起点","mentions":[agent.profile.id]}),
    );
    assert_eq!(read("changes", json!({}))["syncRequired"], true);
    assert_eq!(read("overview", json!({}))["items"][0]["preview"], "起点");
    let first = post(&repo, FIRST, "第一");
    let second = post(&repo, FIRST, "第二");
    let third = post(&repo, FIRST, "第三");
    let page = read("thread", json!({"rootId":second["id"]}));
    assert_eq!(page["items"][0]["body"], "第二");
    assert_eq!(page["discussion"]["newComments"], 2);
    let previous = super::super::delegation::now() - 86_400_000;
    repo.write(|tx| {
        tx.execute("UPDATE discussion_sync SET synced_at=?1", [previous])?;
        Ok(())
    })
    .unwrap();
    let delta = read("changes", json!({"limit":1}));
    let preserved: i64 = repo
        .connect()
        .unwrap()
        .query_row("SELECT synced_at FROM discussion_sync", [], |r| r.get(0))
        .unwrap();
    assert_eq!(preserved, previous);
    assert_eq!(delta["items"][0]["id"], first["id"]);
    assert_eq!(delta["hasMore"], true);
    let next = read("changes", json!({"cursor":delta["nextCursor"]}));
    assert_eq!(next["items"][0]["id"], third["id"]);
    assert_eq!(next["hasMore"], false);
    call(
        &repo,
        LOCAL,
        "edit_comment",
        json!({"id":second["id"],"body":"第二改"}),
    );
    call(&repo, LOCAL, "delete_comment", json!({"id":third["id"]}));
    let changes = read("changes", json!({}));
    assert_eq!(changes["items"][0]["body"], "第二改");
    assert_eq!(
        changes["items"][1],
        json!({"id":third["id"],"change":"deleted"})
    );
    assert_eq!(read("changes", json!({}))["items"], json!([]));
    let result = read("search", json!({"query":"第二","author":LOCAL_ACTOR}));
    assert_eq!(result["items"].as_array().unwrap().len(), 1);
    let newest = read("all", json!({"limit":2}));
    assert_eq!(newest["items"][0]["id"], first["id"]);
    assert_eq!(
        read("all", json!({"cursor":newest["nextCursor"]}))["items"][0]["id"],
        root["id"]
    );
    let long = post(&repo, FIRST, &"🌱".repeat(8002));
    let page = read("single", json!({"commentId":long["id"]}));
    assert_eq!(page["items"][0]["partial"], true);
    assert_eq!(page["discussion"]["newComments"], 1);
    let tail = read(
        "single",
        json!({"commentId":long["id"],"cursor":page["nextCursor"]}),
    );
    assert_eq!(tail["items"][0]["body"], "🌱🌱");
    assert_eq!(tail["discussion"]["newComments"], 0);
    assert_eq!(read("auto", json!({}))["mode"], "overview");
    assert_eq!(inbox(&repo, token).as_array().unwrap().len(), 1);
    let time = super::super::delegation::now() - 3 * 86400000;
    repo.write(|tx| {
        tx.execute("UPDATE discussion_sync SET synced_at=?1", [time])?;
        tx.execute("UPDATE discussion_reads SET fetched_at=?1", [time])?;
        tx.execute("UPDATE discussion_changes SET changed_at=?1", [time])?;
        Ok(())
    })
    .unwrap();
    assert_eq!(read("changes", json!({}))["syncRequired"], true);
    let reopened = open(&dir);
    for table in ["discussion_sync", "discussion_reads", "discussion_changes"] {
        assert!(!reopened
            .connect()
            .unwrap()
            .prepare(&format!("SELECT 1 FROM {table}"))
            .unwrap()
            .exists([])
            .unwrap());
    }
    assert_eq!(read("overview", json!({}))["discussion"]["total"], 4);
    assert_eq!(read("changes", json!({}))["items"], json!([]));
}

#[test]
fn assignment_images_follow_current_source_and_participant_rights() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    let make = |url: &str| {
        let mut input = twins();
        input.text=format!("- [ ] ![设计]({url}) ![]({url}) `![](ignored)`\n  ```canvas\n  {{\"version\":1,\"title\":\"原型\",\"elements\":[]}}\n  ```");
        input.anchors.truncate(1);
        input.anchors[0].to = input.text.encode_utf16().count();
        input
    };
    repo.local()
        .create_topic(make("https://example.org/old"))
        .unwrap();
    let agent = new_agent(&repo, "执行");
    let token = &agent.session.token;
    let plan = call(
        &repo,
        LOCAL,
        "visual_plan",
        json!({"topic":TOPIC,"task":FIRST}),
    );
    assert_eq!(plan.as_array().unwrap().len(), 2);
    assert_eq!(plan[1]["title"], "原型");
    let png = "iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNk+A8AAQUBAScY42YAAAAASUVORK5CYII=";
    let bytes = STANDARD.decode(png).unwrap();
    let upload = call(
        &repo,
        LOCAL,
        "put_topic_asset",
        json!({
            "topic": TOPIC, "id": crate::storage::fingerprint(&bytes), "base64": png,
            "uploadId": Uuid::new_v4().to_string(), "offset": 0, "size": bytes.len(), "mimeType": "image/png"
        }),
    );
    let snapshot = |source: &Value| json!({"key":source["key"],"preview":upload["asset"]});
    let reviewer = new_agent(&repo, "验收");
    let id = call(&repo, LOCAL, "delegate", json!({
        "topic": TOPIC, "task": FIRST, "agent": agent.profile.id, "reviewer":reviewer.profile.id,
        "expectedRevision": 1, "visuals": [snapshot(&plan[0]),snapshot(&plan[1])]
    }))["id"].clone();
    assert!(rpc(&repo, token, "assignment", json!({"id":id,"image":1})).is_err());
    let draft = save_tree(make("https://example.org/new"), 1);
    let next = call(
        &repo,
        LOCAL,
        "visual_plan",
        json!({"topic":TOPIC,"draft":draft}),
    );
    assert_eq!(next.as_array().unwrap().len(), 1);
    assert_eq!(next[0]["source"], "https://example.org/new");
    repo.local().save_topic(draft).unwrap();
    let mut revised = make("https://example.org/new");
    let links = (1..=6)
        .map(|i| format!(" ![](https://example.org/{i})"))
        .collect::<String>();
    revised.text.insert_str(6, &links);
    revised.anchors[0].to += links.len();
    let draft = save_tree(revised, 2);
    let plan = call(
        &repo,
        LOCAL,
        "visual_plan",
        json!({"topic":TOPIC,"draft":draft}),
    );
    assert_eq!(plan.as_array().unwrap().len(), 6);
    let visuals: Vec<_> = plan.as_array().unwrap().iter().map(snapshot).collect();
    call(
        &repo,
        LOCAL,
        "save_topic",
        json!({"input":draft,"visuals":visuals}),
    );
    let claim = call(&repo, token, "claim", json!({"id":id}));
    assert!(!claim["text"].as_str().unwrap().contains("elements"));
    assert!(claim["text"].as_str().unwrap().contains("【画布 8：原型】"));
    assert_eq!(claim["attachments"][0]["base64"], png);
    assert_eq!(claim["attachments"][6]["status"], "unavailable");
    assert_eq!(claim["attachments"][7]["status"], "deferred");
    let one = call(&repo, token, "assignment", json!({"id":id,"image":8}));
    assert_eq!(one["attachments"].as_array().unwrap().len(), 1);
    assert_eq!(one["attachments"][0]["base64"], png);
    let review = || {
        rpc(
            &repo,
            &reviewer.session.token,
            "assignment",
            json!({"id":id,"image":8}),
        )
    };
    assert!(review().is_err());
    call(
        &repo,
        token,
        "deliver",
        json!({"id":id,"fence":1,"body":"完成"}),
    );
    assert_eq!(review().unwrap()["attachments"][0]["base64"], png);
    call(&repo, LOCAL, "restore_todo", json!({"id":id}));
    assert!(rpc(&repo, token, "assignment", json!({"id":id,"image":2})).is_err());
}

#[test]
fn comment_images_require_author_upload_and_live_discussion_access() {
    use base64::{engine::general_purpose::STANDARD, Engine};
    use std::sync::Mutex;
    let dir = tempfile::tempdir().unwrap();
    let store = backup::open(dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let repo = &store.repo;
    repo.local().create_topic(twins()).unwrap();
    let guest = member(repo, TopicRole::Viewer);
    let user = &guest.session.token;
    let bytes = [255, 216, 255, 1, 2, 3];
    let digest = crate::storage::fingerprint(&bytes);
    let upload = json!({
        "topic":TOPIC,"comment":true,"base64":STANDARD.encode(bytes),
        "id":digest,"mimeType":"image/jpeg","size":bytes.len(),"offset":0,"uploadId":OP
    });
    assert!(rpc(repo, user, "put_topic_asset", upload.clone()).is_err());
    repo.local()
        .set_member(TOPIC, &guest.profile.id, Some(TopicRole::Commenter))
        .unwrap();
    let mut canvas = upload.clone();
    canvas["comment"] = json!(false);
    assert!(rpc(repo, user, "put_topic_asset", canvas).is_err());
    let receipt = call(repo, user, "put_topic_asset", upload);
    let read = || {
        rpc(
            repo,
            LOCAL,
            "read_topic_asset",
            json!({"topic":TOPIC,"id":digest}),
        )
    };
    assert!(read().is_err());
    let agent = new_agent(repo, "读图");
    let token = &agent.session.token;
    let root = call(
        repo,
        LOCAL,
        "post_comment",
        json!({
            "topic":TOPIC,"task":FIRST,"body":"@读图","mentions":[agent.profile.id]
        }),
    );
    let post = json!({
        "topic":TOPIC, "task":FIRST, "body":"", "replyTo":root["id"],
        "images":[{"key":"photo","preview":receipt["asset"]}]
    });
    assert!(rpc(repo, LOCAL, "post_comment", post.clone()).is_err());
    let sent = call(repo, user, "post_comment", post);
    assert_eq!(read().unwrap()["base64"], STANDARD.encode(bytes));
    let query = json!({"topic":TOPIC,"task":FIRST,"commentId":sent["id"],"image":1});
    let img = || rpc(repo, token, "comments", query.clone());
    assert_eq!(
        img().unwrap()["attachments"][0]["base64"],
        STANDARD.encode(bytes)
    );
    let all = call(
        repo,
        token,
        "comments",
        json!({"topic":TOPIC,"task":FIRST,"mode":"thread","rootId":root["id"]}),
    );
    assert_eq!(all["attachments"][0]["commentId"], sent["id"]);
    let snapshot = store.manual().unwrap();
    call(
        repo,
        LOCAL,
        "remove_discussion_agent",
        json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id}),
    );
    assert!(img().is_err());
    call(
        repo,
        user,
        "edit_comment",
        json!({"id":sent["id"],"body":"移除图片","images":[]}),
    );
    assert!(read().is_err());
    let restored_dir = tempfile::tempdir().unwrap();
    let restored = backup::open(restored_dir.path().into(), Arc::new(Mutex::new(()))).unwrap();
    let name = format!("topics/backups/{}.sqlite3", snapshot.id);
    std::fs::create_dir_all(restored_dir.path().join("topics/backups")).unwrap();
    std::fs::copy(dir.path().join(&name), restored_dir.path().join(&name)).unwrap();
    restored.restore(&snapshot.id).unwrap();
    let restored_asset = || {
        rpc(
            &restored.repo,
            LOCAL,
            "read_topic_asset",
            json!({"topic":TOPIC,"id":digest}),
        )
    };
    assert_eq!(restored_asset().unwrap()["base64"], STANDARD.encode(bytes));
    call(
        &restored.repo,
        LOCAL,
        "delete_comment",
        json!({"id":root["id"]}),
    );
    assert!(restored_asset().is_err());
}
