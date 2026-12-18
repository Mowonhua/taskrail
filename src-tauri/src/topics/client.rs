use super::{
    backup::LocalStore,
    commands::decode,
    rpc::{Identity, Rpc},
    Result, TopicError,
};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{redirect::Policy, Client, RequestBuilder};
use rustls::{
    client::{
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        WebPkiServerVerifier,
    },
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, ClientConfig, DigitallySignedStruct, Error, RootCertStore, SignatureScheme,
};
use serde::{Deserialize, Serialize};
use serde_json::Value;
use sha2::{Digest, Sha256};
use std::{sync::Arc, time::Duration};
use tauri::State;
use url::{Host, Url};

pub(crate) mod vault;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
struct Remote {
    url: String,
    #[serde(skip_serializing_if = "Option::is_none")]
    token: Option<String>,
    #[serde(skip_serializing_if = "Option::is_none")]
    certificate: Option<String>,
}

#[derive(Debug, Deserialize, Serialize)]
pub(crate) struct RpcError {
    code: String,
    message: String,
}

impl From<TopicError> for RpcError {
    fn from(error: TopicError) -> Self {
        Self {
            code: error.code.into(),
            message: error.message.into(),
        }
    }
}

fn transport(_: reqwest::Error) -> TopicError {
    TopicError::new(
        "TOPIC_NETWORK",
        "无法连接主题服务，请检查服务地址、网络和证书。",
    )
}

fn invalid_certificate() -> TopicError {
    TopicError::invalid("服务证书无效。")
}

#[derive(Debug)]
enum CertificatePin {
    Leaf(CertificateDer<'static>, Arc<WebPkiServerVerifier>),
    Sha256([u8; 32]),
}

#[derive(Debug)]
struct Pinned {
    pin: CertificatePin,
    algorithms: rustls::crypto::WebPkiSupportedAlgorithms,
}

fn leaf_verifier(leaf: CertificateDer<'static>) -> Result<Arc<WebPkiServerVerifier>> {
    let mut roots = RootCertStore::empty();
    roots.add(leaf).map_err(|_| invalid_certificate())?;
    WebPkiServerVerifier::builder(Arc::new(roots))
        .build()
        .map_err(|_| invalid_certificate())
}

impl ServerCertVerifier for Pinned {
    fn verify_server_cert(
        &self,
        leaf: &CertificateDer<'_>,
        chain: &[CertificateDer<'_>],
        name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> std::result::Result<ServerCertVerified, Error> {
        let mismatch = || Error::InvalidCertificate(CertificateError::UnknownIssuer);
        let verifier = match &self.pin {
            CertificatePin::Leaf(expected, verifier) if expected.as_ref() == leaf.as_ref() => {
                verifier.clone()
            }
            CertificatePin::Sha256(expected)
                if Sha256::digest(leaf.as_ref())[..] == expected[..] =>
            {
                leaf_verifier(leaf.clone().into_owned()).map_err(|_| mismatch())?
            }
            _ => return Err(mismatch()),
        };
        verifier.verify_server_cert(leaf, chain, name, ocsp, now)
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls12_signature(message, cert, dss, &self.algorithms)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        rustls::crypto::verify_tls13_signature(message, cert, dss, &self.algorithms)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.algorithms.supported_schemes()
    }
}

fn pinned_tls(certificate: &str) -> Result<ClientConfig> {
    let pin = if let Some(hash) = certificate.strip_prefix("sha256:") {
        let bytes = STANDARD.decode(hash).map_err(|_| invalid_certificate())?;
        CertificatePin::Sha256(bytes.try_into().map_err(|_| invalid_certificate())?)
    } else {
        let leaf = CertificateDer::from(
            STANDARD
                .decode(certificate)
                .map_err(|_| invalid_certificate())?,
        );
        let verifier = leaf_verifier(leaf.clone())?;
        CertificatePin::Leaf(leaf, verifier)
    };
    let builder = ClientConfig::builder();
    let algorithms = builder.crypto_provider().signature_verification_algorithms;
    Ok(builder
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned { pin, algorithms }))
        .with_no_client_auth())
}

fn invalid_url() -> TopicError {
    TopicError::invalid("请使用 HTTPS 服务根地址或本机回环地址。")
}

impl Remote {
    fn service_url(&self) -> Result<Url> {
        let url = Url::parse(&self.url).map_err(|_| invalid_url())?;
        let loopback = match url.host() {
            Some(Host::Ipv4(ip)) => ip.is_loopback(),
            Some(Host::Ipv6(ip)) => ip.is_loopback(),
            Some(Host::Domain("localhost")) => true,
            Some(Host::Domain(_)) => false,
            None => return Err(invalid_url()),
        };
        if !url.username().is_empty()
            || url.password().is_some()
            || url.path() != "/"
            || url.query().is_some()
            || url.fragment().is_some()
            || (url.scheme() != "https"
                && !(url.scheme() == "http" && loopback && self.certificate.is_none()))
        {
            return Err(invalid_url());
        }
        Ok(url)
    }

    fn uses_fingerprint(&self) -> bool {
        self.certificate
            .as_deref()
            .is_some_and(|pin| pin.starts_with("sha256:"))
    }

    fn request(&self, rpc: &Rpc) -> Result<RequestBuilder> {
        let mut url = self.service_url()?;
        url.set_path("/api/v1/rpc");
        let _ = rustls::crypto::ring::default_provider().install_default();
        let mut client = Client::builder()
            .redirect(Policy::none())
            .no_proxy()
            .connect_timeout(Duration::from_secs(8))
            .timeout(Duration::from_secs(30));
        if url.host_str() == Some("localhost") {
            client = client.resolve(
                "localhost",
                (
                    [127, 0, 0, 1],
                    url.port_or_known_default().ok_or_else(invalid_url)?,
                )
                    .into(),
            );
        }
        if let Some(pin) = &self.certificate {
            if self.uses_fingerprint() {
                if !matches!(rpc, Rpc::Pair { .. } | Rpc::ServiceInfo {}) || self.token.is_some() {
                    return Err(invalid_certificate());
                }
                client = client.tls_info(true);
            }
            client = client.tls_backend_preconfigured(pinned_tls(pin)?);
        } else {
            #[cfg(target_os = "android")]
            {
                let mut roots = RootCertStore::empty();
                roots.add_parsable_certificates(
                    webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned(),
                );
                let tls = ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth();
                client = client.tls_backend_preconfigured(tls);
            }
        }
        let mut request = client.build().map_err(transport)?.post(url).json(rpc);
        if let Some(token) = &self.token {
            request = request.bearer_auth(token);
        }
        Ok(request)
    }
}

async fn send(
    request: RequestBuilder,
    endpoint: &mut Remote,
) -> std::result::Result<Value, RpcError> {
    let mut response = request.send().await.map_err(transport)?;
    let status = response.status();
    let invalid = || TopicError::new("TOPIC_PROTOCOL", "主题服务响应无效。");
    if status.is_redirection() {
        return Err(invalid().into());
    }
    if endpoint.uses_fingerprint() {
        // 仅从本次已验证的 TLS 连接恢复完整证书，不能信任 RPC 正文中的证书。
        let leaf = response
            .extensions()
            .get::<reqwest::tls::TlsInfo>()
            .and_then(reqwest::tls::TlsInfo::peer_certificate)
            .ok_or_else(invalid_certificate)?;
        endpoint.certificate = Some(STANDARD.encode(leaf));
    }
    let mut bytes = Vec::new();
    while let Some(chunk) = response.chunk().await.map_err(transport)? {
        if bytes.len() + chunk.len() > 32 * 1024 * 1024 {
            return Err(invalid().into());
        }
        bytes.extend_from_slice(&chunk);
    }
    if !status.is_success() {
        return Err(serde_json::from_slice(&bytes).map_err(|_| invalid())?);
    }
    Ok(serde_json::from_slice(&bytes).map_err(|_| invalid())?)
}

async fn exchange(remote: Value, request: Value) -> std::result::Result<(Remote, Value), RpcError> {
    let (mut endpoint, request) = tauri::async_runtime::spawn_blocking(move || {
        if !remote.is_object() {
            return Err(TopicError::invalid("请提供服务连接参数。"));
        }
        let endpoint = decode::<Remote>(remote)?;
        let request = endpoint.request(&Rpc::parse(request)?)?;
        Ok((endpoint, request))
    })
    .await
    .map_err(TopicError::storage)??;
    let result = send(request, &mut endpoint).await?;
    Ok((endpoint, result))
}

pub(super) async fn remote_rpc(
    remote: Value,
    request: Value,
) -> std::result::Result<Value, RpcError> {
    Ok(exchange(remote, request).await?.1)
}

#[tauri::command]
pub(crate) async fn topic_rpc(
    state: State<'_, Result<Arc<LocalStore>>>,
    pending: State<'_, vault::PendingSessions>,
    request: Value,
    remote: Option<Value>,
) -> std::result::Result<Value, RpcError> {
    #[cfg(not(target_os = "android"))]
    if request["action"] == "delete_agent" {
        if let Ok(root) = crate::agent_cli::binding::stdio_store() {
            if root.is_dir() {
                return delete_and_cleanup(state.inner(), &pending, request, remote, &root).await;
            }
        }
    }
    dispatch(state.inner(), &pending, request, remote).await
}

#[cfg(not(target_os = "android"))]
async fn delete_and_cleanup(
    state: &Result<Arc<LocalStore>>,
    pending: &vault::PendingSessions,
    request: Value,
    remote: Option<Value>,
    root: &std::path::Path,
) -> std::result::Result<Value, RpcError> {
    let agent = request["params"]["agent"]
        .as_str()
        .ok_or_else(|| TopicError::invalid("请指定 Agent。"))?
        .to_owned();
    // 删除后服务端不再保留绑定 ID。预读失败不能阻止管理者注销。
    let binding = dispatch(
        state,
        pending,
        serde_json::json!({
            "action":"agent_binding", "params":{"agent":agent}
        }),
        remote.clone(),
    )
    .await
    .ok();
    let result = dispatch(state, pending, request, remote).await?;
    if let Some(id) = binding
        .as_ref()
        .and_then(|value| value["bindingId"].as_str())
    {
        if let Err(error) = crate::agent_cli::binding::cleanup_deleted(root, id, &agent).await {
            eprintln!("已注销 Agent，本机绑定清理未完成：{}", error.code);
        }
    }
    Ok(result)
}

pub(super) async fn dispatch(
    state: &Result<Arc<LocalStore>>,
    pending: &vault::PendingSessions,
    request: Value,
    remote: Option<Value>,
) -> std::result::Result<Value, RpcError> {
    if let Some(remote) = remote {
        if remote["url"] == vault::EMBEDDED_URL {
            let endpoint: Remote = decode(remote)?;
            if endpoint.certificate.is_some() {
                return Err(invalid_certificate().into());
            }
            let store = state.clone()?;
            let identity = Identity::Session(endpoint.token.clone().unwrap_or_default());
            let rpc = Rpc::parse(request)?;
            let login = matches!(rpc, Rpc::Register { .. } | Rpc::Login { .. });
            let mut result =
                tauri::async_runtime::spawn_blocking(move || rpc.embedded(&store, identity))
                    .await
                    .map_err(TopicError::storage)??;
            if login {
                pending.remember(endpoint, &result)?;
                if let Some(fields) = result.as_object_mut() {
                    fields.remove("serviceKey");
                }
            }
            return Ok(result);
        }
        if request["action"] == "service_info" {
            let (endpoint, mut result) = exchange(remote, request).await?;
            if let Some(fields) = result.as_object_mut() {
                fields.insert("verifiedCertificate".into(), endpoint.certificate.into());
            }
            return Ok(result);
        }
        if matches!(
            request["action"].as_str(),
            Some("register" | "login" | "pair")
        ) {
            let pair = request["action"] == "pair";
            let (endpoint, mut signed) = exchange(remote, request).await?;
            let certificate = endpoint.certificate.clone();
            pending.remember(endpoint, &signed)?;
            if let Some(fields) = signed.as_object_mut() {
                fields.remove("serviceKey");
                if pair {
                    fields.insert("verifiedCertificate".into(), certificate.into());
                }
            }
            return Ok(signed);
        }
        return remote_rpc(remote, request).await;
    }
    let store = state.clone()?;
    Ok(tauri::async_runtime::spawn_blocking(move || {
        Rpc::parse(request)?.embedded(&store, Identity::Local)
    })
    .await
    .map_err(TopicError::storage)??)
}
