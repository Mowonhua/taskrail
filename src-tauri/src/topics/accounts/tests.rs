use super::*;
use crate::topics::rpc::Rpc;
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque::Suite;
use opaque_ke::{
    ClientLogin, ClientLoginFinishParameters, ClientRegistration,
    ClientRegistrationFinishParameters, CredentialResponse, RegistrationResponse,
};
use rand::rngs::OsRng;
use serde_json::{json, Value};

const PASSWORD: &str = "temporary-password";

fn rpc(access: TopicAccess<'_>, action: &str, params: Value) -> Result<Value> {
    Rpc::parse(json!({"action":action,"params":params}))?.execute(access.repo, access)
}

fn upload(repo: &TopicRepository, password: &str) -> Value {
    let password = password.as_bytes();
    let client = ClientRegistration::<Suite>::start(&mut OsRng, password).unwrap();
    let start = rpc(
        repo.session(""),
        "opaque_registration_start",
        json!({"request": STANDARD.encode(client.message.serialize())}),
    )
    .unwrap();
    let id = start["credentialId"].as_str().unwrap();
    crate::topics::validate_id(id).unwrap();
    let bytes = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let finish = client
        .state
        .finish(
            &mut OsRng,
            password,
            RegistrationResponse::deserialize(&bytes).unwrap(),
            ClientRegistrationFinishParameters::default(),
        )
        .unwrap();
    json!({"credentialId":id,"upload":STANDARD.encode(finish.message.serialize())})
}

fn login_proof(repo: &TopicRepository, name: &str, password: &str) -> Result<Value> {
    let password = password.as_bytes();
    let client = ClientLogin::<Suite>::start(&mut OsRng, password).unwrap();
    let start = rpc(
        repo.session(""),
        "opaque_login_start",
        json!({"name":name,"request":STANDARD.encode(client.message.serialize())}),
    )?;
    let bytes = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let finish = client
        .state
        .finish(
            &mut OsRng,
            password,
            CredentialResponse::deserialize(&bytes).unwrap(),
            ClientLoginFinishParameters::default(),
        )
        .map_err(|_| invalid_credentials())?;
    Ok(
        json!({"challengeId":start["challengeId"],"finalization":STANDARD.encode(finish.message.serialize())}),
    )
}

impl TopicRepository {
    pub fn login(&self, name: &str, password: &str) -> Result<SignedIn> {
        let proof = login_proof(self, name, password)?;
        let signed = rpc(self.session(""), "opaque_login_finish", proof)?;
        Ok(serde_json::from_value(signed).unwrap())
    }
}

#[test]
fn registration_obeys_the_policy_at_finish_and_binds_each_id_once() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let policy = |value: &str| {
        rpc(
            repo.local(),
            "set_registration_policy",
            json!({"registration":value}),
        )
        .unwrap()
    };
    let register = |mut params: Value| {
        params["invite"] = json!("");
        params["name"] = json!("访客");
        rpc(repo.session(""), "opaque_register", params)
    };
    assert_eq!(
        rpc(repo.session(""), "service_info", json!({})).unwrap()["registration"],
        "invite"
    );
    let blocked = upload(&repo, PASSWORD);
    policy("closed");
    assert_eq!(register(blocked).unwrap_err().code, "TOPIC_FORBIDDEN");
    let ready = upload(&repo, PASSWORD);
    policy("open");
    let signed = register(ready.clone()).unwrap();
    assert_eq!(register(ready).unwrap_err().code, "INVALID_CREDENTIALS");
    let token = signed["session"]["token"].as_str().unwrap();
    assert_eq!(
        rpc(repo.session(token), "account_info", json!({})).unwrap(),
        json!({"owner":false,"hasPassword":true})
    );
    assert_eq!(
        rpc(
            repo.session(token),
            "set_registration_policy",
            json!({"registration":"closed"})
        )
        .unwrap_err()
        .code,
        "TOPIC_FORBIDDEN"
    );
    let logged = repo.login("访客", PASSWORD).unwrap();
    assert_eq!(
        signed["serviceKey"].as_str(),
        Some(logged.service_key.as_deref().unwrap())
    );
}

#[test]
fn replacing_a_local_password_invalidates_sessions_and_unfinished_logins() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let info = |access| rpc(access, "account_info", json!({}));
    let finish = |proof| rpc(repo.session(""), "opaque_login_finish", proof);
    assert_eq!(info(repo.session("")).unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(
        info(repo.local()).unwrap(),
        json!({"owner":true,"hasPassword":false})
    );
    rpc(
        repo.local(),
        "opaque_set_local_password",
        upload(&repo, PASSWORD),
    )
    .unwrap();
    let proof = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    let signed = finish(proof.clone()).unwrap();
    assert_eq!(finish(proof).unwrap_err().code, "INVALID_CREDENTIALS");
    let token = signed["session"]["token"].as_str().unwrap();
    assert_eq!(
        info(repo.session(token)).unwrap(),
        json!({"owner":true,"hasPassword":true})
    );

    let next = upload(&repo, "new-temporary-password");
    assert_eq!(
        rpc(
            repo.session(token),
            "opaque_set_local_password",
            next.clone()
        )
        .unwrap_err()
        .code,
        "TOPIC_FORBIDDEN"
    );
    let stale = login_proof(&repo, "本机用户", PASSWORD).unwrap();
    rpc(repo.local(), "opaque_set_local_password", next).unwrap();
    assert_eq!(info(repo.session(token)).unwrap_err().code, "UNAUTHORIZED");
    assert_eq!(finish(stale).unwrap_err().code, "INVALID_CREDENTIALS");
    let proof = login_proof(&repo, "本机用户", "new-temporary-password").unwrap();
    let mut invalid = proof.clone();
    let mut bytes = STANDARD
        .decode(invalid["finalization"].as_str().unwrap())
        .unwrap();
    bytes[0] ^= 1;
    invalid["finalization"] = json!(STANDARD.encode(bytes));
    assert_eq!(finish(invalid).unwrap_err().code, "INVALID_CREDENTIALS");
    assert_eq!(finish(proof).unwrap_err().code, "INVALID_CREDENTIALS");
    let logged = repo.login("本机用户", "new-temporary-password").unwrap();
    assert_eq!(logged.profile.id, LOCAL_ACTOR);
}

#[test]
fn unknown_names_return_fresh_challenges_with_stable_oprf_evaluations() {
    let dir = tempfile::tempdir().unwrap();
    let repo = TopicRepository::open(dir.path().join("topics.sqlite3")).unwrap();
    let client = ClientLogin::<Suite>::start(&mut OsRng, PASSWORD.as_bytes()).unwrap();
    let request = STANDARD.encode(client.message.serialize());
    let start = |name: &str| {
        let reply = rpc(
            repo.session(""),
            "opaque_login_start",
            json!({"name":name,"request":request}),
        )
        .unwrap();
        let bytes = STANDARD
            .decode(reply["response"].as_str().unwrap())
            .unwrap();
        CredentialResponse::<Suite>::deserialize(&bytes).unwrap();
        (reply["challengeId"].clone(), bytes)
    };
    let (first, a) = start("Missing");
    let (second, b) = start("missing");
    assert_ne!(first, second);
    assert_eq!(a[..32], b[..32]);
    assert_ne!(a[32..], b[32..]);
    assert_eq!(
        rpc(
            repo.session(""),
            "opaque_login_finish",
            json!({"challengeId":first,"finalization":STANDARD.encode([0u8;64])})
        )
        .unwrap_err()
        .code,
        "INVALID_CREDENTIALS"
    );
}
