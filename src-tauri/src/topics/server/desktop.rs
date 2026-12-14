use super::{
    http::{serve, Backend},
    tls, LocalStore, Result, Service, ServiceInfo, TopicError,
};
use crate::topics::TopicRepository;
use std::{
    net::{IpAddr, Ipv4Addr, SocketAddr},
    path::PathBuf,
    sync::Arc,
};
use tokio::{
    net::TcpListener,
    task::{spawn_blocking, JoinHandle},
};
use tokio_rustls::TlsAcceptor;

pub(super) struct Listener {
    url: String,
    certificate: Option<String>,
    task: JoinHandle<std::io::Result<()>>,
}

impl Drop for Listener {
    fn drop(&mut self) {
        self.task.abort();
    }
}

fn lan_ip(ip: IpAddr) -> bool {
    matches!(ip, IpAddr::V4(v4) if v4.is_private() || v4.is_link_local())
}

fn unavailable(_: std::io::Error) -> TopicError {
    TopicError::new("TOPIC_LISTEN", "无法监听主题服务地址。")
}

impl Listener {
    async fn bind(
        ip: IpAddr,
        backend: Arc<Backend>,
        tls: Option<&(TlsAcceptor, String)>,
    ) -> Result<Self> {
        let socket = if tls.is_some() {
            match TcpListener::bind((ip, 8421)).await {
                Ok(listener) => listener,
                Err(e) if e.kind() == std::io::ErrorKind::AddrInUse => {
                    TcpListener::bind((ip, 0)).await.map_err(unavailable)?
                }
                Err(e) => return Err(unavailable(e)),
            }
        } else {
            TcpListener::bind((ip, 0)).await.map_err(unavailable)?
        };
        let addr = socket.local_addr().map_err(unavailable)?;
        let scheme = if tls.is_some() { "https" } else { "http" };
        Ok(Self {
            url: format!("{scheme}://{addr}"),
            certificate: tls.map(|(_, cert)| cert.clone()),
            task: tokio::spawn(serve(
                socket,
                tls.map(|(acceptor, _)| acceptor.clone()),
                backend,
            )),
        })
    }
}

impl Service {
    pub(crate) fn loopback_url(&self) -> Option<String> {
        self.listeners
            .iter()
            .find(|listener| listener.certificate.is_none() && !listener.task.is_finished())
            .map(|listener| listener.url.clone())
    }

    pub(super) fn info(&self) -> ServiceInfo {
        let mut info = ServiceInfo::default();
        for listener in self.listeners.iter().filter(|l| !l.task.is_finished()) {
            info.running = true;
            if let Some(cert) = &listener.certificate {
                info.lan = true;
                info.certificate = Some(cert.clone());
                info.urls.insert(0, listener.url.clone());
            } else {
                info.urls.push(listener.url.clone());
            }
        }
        info
    }

    pub(crate) async fn start(&mut self, store: Arc<LocalStore>, lan: bool) -> Result<ServiceInfo> {
        self.listeners.retain(|l| !l.task.is_finished());
        let backend = Arc::new(Backend::Embedded(store.clone()));
        if !self.listeners.iter().any(|l| l.certificate.is_none()) {
            self.listeners
                .push(Listener::bind(Ipv4Addr::LOCALHOST.into(), backend.clone(), None).await?);
        }
        if !lan {
            self.close(true).await;
        } else if !self.info().lan {
            let (ips, tls) = spawn_blocking(move || {
                let mut ips: Vec<_> = if_addrs::get_if_addrs()
                    .map_err(unavailable)?
                    .into_iter()
                    .map(|i| i.ip())
                    .filter(|ip| lan_ip(*ip))
                    .collect();
                ips.sort_unstable();
                ips.dedup();
                if ips.is_empty() {
                    return Err(TopicError::new("TOPIC_LISTEN", "没有可用的局域网地址。"));
                }
                let tls = tls::identity(&store.repo, &ips)?;
                Ok((ips, tls))
            })
            .await
            .map_err(TopicError::storage)??;
            let mut listeners = Vec::new();
            for ip in ips {
                listeners.push(Listener::bind(ip, backend.clone(), Some(&tls)).await?);
            }
            self.listeners.extend(listeners);
        }
        Ok(self.info())
    }

    async fn close(&mut self, lan_only: bool) {
        let mut kept = Vec::new();
        for mut listener in self.listeners.drain(..) {
            if lan_only && listener.certificate.is_none() {
                kept.push(listener);
            } else {
                listener.task.abort();
                let _ = (&mut listener.task).await;
            }
        }
        self.listeners = kept;
    }

    pub(super) async fn stop(&mut self) {
        self.close(false).await;
    }
}

pub async fn run_standalone(
    path: PathBuf,
    bind: SocketAddr,
    owner: String,
    password: String,
) -> Result<()> {
    let ip = bind.ip();
    if !ip.is_loopback() && !lan_ip(ip) {
        return Err(TopicError::invalid("请指定回环或局域网 IP 地址。"));
    }
    let (repo, tls) = spawn_blocking(move || {
        let repo = TopicRepository::open_standalone(path, &owner, &password)?;
        let tls = if ip.is_loopback() {
            None
        } else {
            Some(tls::identity(&repo, &[ip])?)
        };
        Ok::<_, TopicError>((repo, tls))
    })
    .await
    .map_err(TopicError::storage)??;
    let listener = TcpListener::bind(bind).await.map_err(unavailable)?;
    let addr = listener.local_addr().map_err(unavailable)?;
    let scheme = if tls.is_some() { "https" } else { "http" };
    let info = ServiceInfo {
        running: true,
        lan: tls.is_some(),
        urls: vec![format!("{scheme}://{addr}")],
        certificate: tls.as_ref().map(|(_, cert)| cert.clone()),
    };
    println!("{}", serde_json::json!(info));
    let server = serve(
        listener,
        tls.map(|(acceptor, _)| acceptor),
        Arc::new(Backend::Standalone(repo)),
    );
    tokio::select! {
        result = server => result.map_err(unavailable),
        result = tokio::signal::ctrl_c() => result.map_err(TopicError::storage),
    }
}
