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

fn save_tree(input: CreateTopic, rev: u64) -> SaveTopic {
    SaveTopic {
        id: TOPIC.to_owned(),
        text: input.text,
        anchors: input.anchors,
        expected_revision: rev,
        operation_id: Uuid::new_v4().to_string(),
    }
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
    let claimed = call(&repo, token, "claim", json!({"id":id}));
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
fn explicit_mentions_deliver_one_floor_and_replies_only_one_message() {
    let dir = tempfile::tempdir().unwrap();
    let repo = open(&dir);
    repo.local().create_topic(tree()).unwrap();
    let agent = new_agent(&repo, "小墨");
    let other = new_agent(&repo, "旁观");
    let token = &agent.session.token;
    let root = post(&repo, LEAF, "旧楼");
    post(&repo, LEAF, "其他楼");
    let args = json!({"topic":TOPIC,"task":FIRST,"agent":agent.profile.id,"expectedRevision":1,
        "context":[{"from":28,"to":35}],"includeHistory":false});
    let id = call(&repo, LOCAL, "delegate", args)["id"].clone();
    let mut change = save_tree(tree(), 1);
    change.text = change.text.replace('C', "变");
    repo.local().save_topic(change).unwrap();
    assert_eq!(inbox(&repo, token)[0]["kind"], "pending");
    let claim = call(&repo, token, "claim", json!({"id":id}));
    assert_eq!(claim["context"], json!(["- [ ] C"]));
    assert_eq!(claim["comments"], json!([]));
    let target = json!({"topic":TOPIC,"task":LEAF});
    assert_eq!(call(&repo, token, "comments", target.clone()), json!([]));
    post(&repo, LEAF, "@小墨");
    call(
        &repo,
        LOCAL,
        "post_comment",
        json!({"topic":TOPIC,"task":LEAF,"body":"只讨论","mentions":[other.profile.id],"replyTo":root["id"]}),
    );
    assert_eq!(inbox(&repo, token), json!([]));
    assert_eq!(inbox(&repo, &other.session.token), json!([]));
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
    let floor = events[0]["comments"].as_array().unwrap();
    assert_eq!(
        floor
            .iter()
            .map(|c| c["body"].as_str().unwrap())
            .collect::<Vec<_>>(),
        ["旧楼", "只讨论", "请看"]
    );
    assert_eq!(
        call(&repo, token, "comments", target.clone()),
        events[0]["comments"]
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
    assert_eq!(first[0]["comments"].as_array().unwrap().len(), 1);
    let next = call(&repo, token, "inbox", json!({"after":first[0]["id"]}));
    assert_eq!(next.as_array().unwrap().len(), 1);
    assert_eq!(next[0]["kind"], "mention");
    assert_eq!(next[0]["comments"].as_array().unwrap().len(), 7);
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
    assert_eq!(inbox(&repo, token), json!([]));
    assert!(rpc(&repo, token, "comments", target).is_err());
    assert_eq!(
        call(&repo, LOCAL, "task_activity", json!({"topic":TOPIC}))[1]["commentCount"],
        9
    );
}
