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

// 仅把证书作为根仍可能信任它签发的其他证书。握手时先精确匹配，再验证名称、有效期与签名。
#[derive(Debug)]
struct Pinned {
    leaf: CertificateDer<'static>,
    verifier: Arc<WebPkiServerVerifier>,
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
        if leaf.as_ref() != self.leaf.as_ref() {
            return Err(Error::InvalidCertificate(CertificateError::UnknownIssuer));
        }
        self.verifier
            .verify_server_cert(leaf, chain, name, ocsp, now)
    }
    fn verify_tls12_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        self.verifier.verify_tls12_signature(message, cert, dss)
    }
    fn verify_tls13_signature(
        &self,
        message: &[u8],
        cert: &CertificateDer<'_>,
        dss: &DigitallySignedStruct,
    ) -> std::result::Result<HandshakeSignatureValid, Error> {
        self.verifier.verify_tls13_signature(message, cert, dss)
    }
    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.verifier.supported_verify_schemes()
    }
}

fn pinned_tls(certificate: &str) -> Result<ClientConfig> {
    let leaf = CertificateDer::from(
        STANDARD
            .decode(certificate)
            .map_err(|_| invalid_certificate())?,
    );
    let mut roots = RootCertStore::empty();
    roots.add(leaf.clone()).map_err(|_| invalid_certificate())?;
    let verifier = WebPkiServerVerifier::builder(Arc::new(roots))
        .build()
        .map_err(|_| invalid_certificate())?;
    Ok(ClientConfig::builder()
        .dangerous()
        .with_custom_certificate_verifier(Arc::new(Pinned { leaf, verifier }))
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

    fn request(self, rpc: &Rpc) -> Result<RequestBuilder> {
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
        if let Some(pin) = self.certificate {
            client = client.tls_backend_preconfigured(pinned_tls(&pin)?);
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
        if let Some(token) = self.token {
            request = request.bearer_auth(token);
        }
        Ok(request)
    }
}

async fn send(request: RequestBuilder) -> std::result::Result<Value, RpcError> {
    let mut response = request.send().await.map_err(transport)?;
    let status = response.status();
    let invalid = || TopicError::new("TOPIC_PROTOCOL", "主题服务响应无效。");
    if status.is_redirection() {
        return Err(invalid().into());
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

pub(super) async fn remote_rpc(
    remote: Value,
    request: Value,
) -> std::result::Result<Value, RpcError> {
    let request = tauri::async_runtime::spawn_blocking(move || {
        if !remote.is_object() {
            return Err(TopicError::invalid("请提供服务连接参数。"));
        }
        decode::<Remote>(remote)?.request(&Rpc::parse(request)?)
    })
    .await
    .map_err(TopicError::storage)??;
    send(request).await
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

async fn dispatch(
    state: &Result<Arc<LocalStore>>,
    pending: &vault::PendingSessions,
    request: Value,
    remote: Option<Value>,
) -> std::result::Result<Value, RpcError> {
    if let Some(remote) = remote {
        if matches!(
            request["action"].as_str(),
            Some("register" | "login" | "pair")
        ) {
            let endpoint = decode::<Remote>(remote.clone())?;
            let mut signed = remote_rpc(remote, request).await?;
            pending.remember(endpoint, &signed)?;
            if let Some(fields) = signed.as_object_mut() {
                fields.remove("serviceKey");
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
