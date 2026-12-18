use argon2::Argon2;
use base64::{engine::general_purpose::STANDARD, Engine};
use opaque_ke::{
    errors::ProtocolError, rand::rngs::OsRng, CipherSuite, ClientLogin,
    ClientLoginFinishParameters, ClientRegistration, ClientRegistrationFinishParameters,
    CredentialResponse, RegistrationResponse, Ristretto255, TripleDh,
};
use reqwest::{Client, Response};
use serde_json::{json, Value};
use sha2::Sha512;

struct OpaqueSuite;

impl CipherSuite for OpaqueSuite {
    type OprfCs = Ristretto255;
    type KeyExchange = TripleDh<Ristretto255, Sha512>;
    type Ksf = Argon2<'static>;
}

pub(super) async fn service_rpc(
    client: &Client,
    url: &str,
    token: Option<&str>,
    action: &str,
    params: Value,
) -> Response {
    let mut request = client
        .post(format!("{url}/api/v1/rpc"))
        .json(&json!({"action":action,"params":params}));
    if let Some(token) = token {
        request = request.bearer_auth(token);
    }
    request.send().await.unwrap()
}

pub(super) async fn data(response: Response) -> Value {
    let status = response.status();
    let value: Value = response.json().await.unwrap();
    assert!(
        status.is_success(),
        "HTTP {status}，错误码 {}",
        value["code"]
    );
    value
}

pub(super) async fn opaque_register(
    client: &Client,
    url: &str,
    invite: &str,
    name: &str,
    password: &str,
) -> Value {
    let mut rng = OsRng;
    let password = password.as_bytes();
    let registration = ClientRegistration::<OpaqueSuite>::start(&mut rng, password).unwrap();
    let start = data(
        service_rpc(
            client,
            url,
            None,
            "opaque_registration_start",
            json!({"request":STANDARD.encode(registration.message.serialize())}),
        )
        .await,
    )
    .await;
    let credential_id = start["credentialId"].as_str().unwrap();
    assert_eq!(
        uuid::Uuid::parse_str(credential_id).unwrap().get_version(),
        Some(uuid::Version::Random)
    );
    let response = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let upload = registration
        .state
        .finish(
            &mut rng,
            password,
            RegistrationResponse::deserialize(&response).unwrap(),
            ClientRegistrationFinishParameters::default(),
        )
        .unwrap()
        .message;
    data(
        service_rpc(
            client,
            url,
            None,
            "opaque_register",
            json!({
                "credentialId": credential_id,
                "upload": STANDARD.encode(upload.serialize()),
                "invite": invite,
                "name": name
            }),
        )
        .await,
    )
    .await
}

pub(super) async fn opaque_login(
    client: &Client,
    url: &str,
    name: &str,
    password: &str,
) -> Result<Value, ProtocolError> {
    let mut rng = OsRng;
    let password = password.as_bytes();
    let login = ClientLogin::<OpaqueSuite>::start(&mut rng, password).unwrap();
    let start = data(
        service_rpc(
            client,
            url,
            None,
            "opaque_login_start",
            json!({"name":name,"request":STANDARD.encode(login.message.serialize())}),
        )
        .await,
    )
    .await;
    let response = STANDARD
        .decode(start["response"].as_str().unwrap())
        .unwrap();
    let challenge_id = start["challengeId"].as_str().unwrap();
    let finish = login.state.finish(
        &mut rng,
        password,
        CredentialResponse::deserialize(&response).unwrap(),
        ClientLoginFinishParameters::default(),
    )?;
    let signed_in = data(
        service_rpc(
            client,
            url,
            None,
            "opaque_login_finish",
            json!({
                "challengeId": challenge_id,
                "finalization": STANDARD.encode(finish.message.serialize())
            }),
        )
        .await,
    )
    .await;
    assert!(!signed_in["serviceKey"].as_str().unwrap().is_empty());
    Ok(signed_in)
}
