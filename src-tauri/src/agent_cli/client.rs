use crate::agent_tools::{redact_secret, valid_token, ToolError, ToolResult};
use base64::{engine::general_purpose::STANDARD, Engine};
use reqwest::{Client, StatusCode};
use rustls::{
    client::{
        danger::{HandshakeSignatureValid, ServerCertVerified, ServerCertVerifier},
        WebPkiServerVerifier,
    },
    pki_types::{CertificateDer, ServerName, UnixTime},
    CertificateError, DigitallySignedStruct, RootCertStore, SignatureScheme,
};
use serde_json::{json, Value};
use std::{
    net::{Ipv4Addr, Ipv6Addr, SocketAddr},
    sync::Arc,
    time::Duration,
};
use url::{Host, Url};

#[derive(Clone)]
pub(super) struct RpcClient {
    endpoint: RpcEndpoint,
    token: Arc<str>,
}

pub(super) fn service_url(raw: &str) -> Result<Url, ToolError> {
    let error =
        || config_error("请指定 HTTPS 服务地址或回环 HTTP 地址，地址仅包含协议、主机和端口。");
    let url = Url::parse(raw).map_err(|_| error())?;
    let loopback = match url.host() {
        Some(Host::Ipv4(addr)) => addr.is_loopback(),
        Some(Host::Ipv6(addr)) => addr.is_loopback(),
        Some(Host::Domain(name)) => name == "localhost",
        None => false,
    };
    if url.host().is_none()
        || !(url.scheme() == "https" || url.scheme() == "http" && loopback)
        || !url.username().is_empty()
        || url.password().is_some()
        || url.path() != "/"
        || url.query().is_some()
        || url.fragment().is_some()
    {
        return Err(error());
    }
    Ok(url)
}

pub(super) fn config_error(message: &str) -> ToolError {
    ToolError::new("AGENT_CONFIG_ERROR", message)
}

impl RpcClient {
    pub(super) async fn events(&self) -> Result<reqwest::Response, ToolError> {
        let url = self
            .endpoint
            .endpoint
            .join("/api/v1/agent/events")
            .expect("已校验服务地址");
        self.endpoint
            .http
            .get(url)
            .bearer_auth(self.token.as_ref())
            .header("Accept", "text/event-stream")
            .timeout(Duration::from_secs(900))
            .send()
            .await
            .ok()
            .filter(|r| {
                r.status() == StatusCode::OK
                    && r.headers()
                        .get("content-type")
                        .and_then(|v| v.to_str().ok())
                        .is_some_and(|v| v.split(';').next() == Some("text/event-stream"))
            })
            .ok_or_else(|| ToolError::new("STREAM_UNAVAILABLE", "实时通知暂时不可用。"))
    }

    pub(super) fn new(
        url: &Url,
        certificate: Option<&str>,
        token: String,
    ) -> Result<Self, ToolError> {
        if !valid_token(&token) {
            return Err(ToolError::unauthorized());
        }
        Ok(RpcEndpoint::new(url, certificate)?.authenticated(token))
    }

    pub(super) async fn verified_profile(&self, expected: Option<&str>) -> ToolResult {
        let value = self.call(json!({"action":"profile","params":{}})).await?;
        if value["kind"] != "agent" {
            return Err(ToolError::forbidden());
        }
        let id = value["id"]
            .as_str()
            .filter(|id| !id.is_empty() && *id != crate::topics::LOCAL_ACTOR);
        if id.is_none() || expected.is_some_and(|expected| id != Some(expected)) {
            return Err(ToolError::new(
                "AGENT_IDENTITY_MISMATCH",
                "服务返回的 Agent 与已绑定身份不一致。",
            ));
        }
        Ok(value)
    }

    pub(super) async fn call(&self, request: Value) -> ToolResult {
        self.endpoint.send(request, Some(&self.token)).await
    }
}

#[derive(Clone)]
pub(super) struct RpcEndpoint {
    http: Client,
    endpoint: Url,
}

impl RpcEndpoint {
    pub(super) fn new(url: &Url, certificate: Option<&str>) -> Result<Self, ToolError> {
        let provider = rustls::crypto::ring::default_provider();
        let _ = provider.clone().install_default();
        let mut builder = Client::builder()
            .redirect(reqwest::redirect::Policy::none())
            .no_proxy()
            .timeout(Duration::from_secs(30));
        if url.scheme() == "http" && url.host_str() == Some("localhost") {
            builder = builder.resolve_to_addrs(
                "localhost",
                &[
                    SocketAddr::from((Ipv4Addr::LOCALHOST, 0)),
                    SocketAddr::from((Ipv6Addr::LOCALHOST, 0)),
                ],
            );
        }
        if let Some(certificate) = certificate {
            if url.scheme() != "https" {
                return Err(config_error("固定证书需要 HTTPS 服务地址。"));
            }
            let invalid_cert = || config_error("固定证书须为服务提供的 base64 DER 证书。");
            let certificate =
                CertificateDer::from(STANDARD.decode(certificate).map_err(|_| invalid_cert())?);
            let mut roots = RootCertStore::empty();
            roots.add(certificate.clone()).map_err(|_| invalid_cert())?;
            let provider = Arc::new(provider);
            let verifier =
                WebPkiServerVerifier::builder_with_provider(Arc::new(roots), provider.clone())
                    .build()
                    .map_err(|_| invalid_cert())?;
            let tls = rustls::ClientConfig::builder_with_provider(provider)
                .with_safe_default_protocol_versions()
                .map_err(|_| invalid_cert())?
                .dangerous()
                .with_custom_certificate_verifier(Arc::new(PinnedCertificate {
                    certificate,
                    verifier,
                }))
                .with_no_client_auth();
            builder = builder.tls_backend_preconfigured(tls);
        }
        let http = builder
            .build()
            .map_err(|_| config_error("无法初始化 Taskrail HTTP 客户端。"))?;
        Ok(Self {
            http,
            endpoint: url.join("/api/v1/rpc").expect("服务地址已校验"),
        })
    }

    pub(super) fn authenticated(self, token: String) -> RpcClient {
        RpcClient {
            endpoint: self,
            token: token.into(),
        }
    }

    pub(super) async fn send(&self, request: Value, token: Option<&str>) -> ToolResult {
        let response = self.http.post(self.endpoint.clone()).json(&request);
        let response = match token {
            Some(token) => response.bearer_auth(token),
            None => response,
        }
        .send()
        .await
        .map_err(|_| ToolError::new("CONNECTION_FAILED", "无法连接指定的 Taskrail 服务。"))?;
        let status = response.status();
        if status.is_redirection() {
            return Err(ToolError::new(
                "UNEXPECTED_REDIRECT",
                "Taskrail 服务返回重定向。",
            ));
        }
        let mut value: Value = response
            .json()
            .await
            .map_err(|_| invalid_response(status))?;
        if let Some(token) = token {
            redact_secret(&mut value, token);
        } else if !status.is_success() {
            return Err(if status == StatusCode::UNAUTHORIZED {
                ToolError::unauthorized()
            } else {
                ToolError::new(
                    "BINDING_FAILED",
                    "无法完成身份绑定，请检查接入指引和服务状态。",
                )
            });
        }
        if status.is_success() {
            Ok(value)
        } else {
            Err(serde_json::from_value(value).unwrap_or_else(|_| invalid_response(status)))
        }
    }
}

fn invalid_response(status: StatusCode) -> ToolError {
    ToolError::new(
        "INVALID_RESPONSE",
        &format!("Taskrail 服务返回无效结果（HTTP {}）。", status.as_u16()),
    )
}

#[derive(Debug)]
struct PinnedCertificate {
    certificate: CertificateDer<'static>,
    verifier: Arc<WebPkiServerVerifier>,
}

impl ServerCertVerifier for PinnedCertificate {
    fn verify_server_cert(
        &self,
        end_entity: &CertificateDer<'_>,
        intermediates: &[CertificateDer<'_>],
        server_name: &ServerName<'_>,
        ocsp: &[u8],
        now: UnixTime,
    ) -> Result<ServerCertVerified, rustls::Error> {
        if end_entity.as_ref() != self.certificate.as_ref() {
            return Err(CertificateError::UnknownIssuer.into());
        }
        self.verifier
            .verify_server_cert(end_entity, intermediates, server_name, ocsp, now)
    }

    fn verify_tls12_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.verifier
            .verify_tls12_signature(message, certificate, signature)
    }

    fn verify_tls13_signature(
        &self,
        message: &[u8],
        certificate: &CertificateDer<'_>,
        signature: &DigitallySignedStruct,
    ) -> Result<HandshakeSignatureValid, rustls::Error> {
        self.verifier
            .verify_tls13_signature(message, certificate, signature)
    }

    fn supported_verify_schemes(&self) -> Vec<SignatureScheme> {
        self.verifier.supported_verify_schemes()
    }
}
