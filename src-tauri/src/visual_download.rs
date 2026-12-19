use crate::canvas_assets::MAX_IMAGE_BYTES;
use reqwest::{redirect::Policy, Client};
use std::{
    net::{IpAddr, SocketAddr},
    time::Duration,
};
use url::{Host, Url};

fn public(ip: IpAddr) -> bool {
    match ip {
        IpAddr::V4(ip) => !matches!(
            ip.octets(),
            [0 | 10 | 127, ..]
                | [100, 64..=127, ..]
                | [169, 254, ..]
                | [172, 16..=31, ..]
                | [192, 0, 0 | 2, _]
                | [192, 88, 99, _]
                | [192, 168, ..]
                | [198, 18 | 19, ..]
                | [198, 51, 100, _]
                | [203, 0, 113, _]
                | [224..=255, ..]
        ),
        IpAddr::V6(ip) => {
            let [first, second, ..] = ip.segments();
            (0x2000..0x4000).contains(&first)
                && !matches!(
                    (first, second),
                    (0x2001, 0..=0x1ff | 0xdb8) | (0x2002, _) | (0x3fff, 0..=0xfff)
                )
        }
    }
}

fn external_domain(host: &str) -> bool {
    let host = host.trim_end_matches('.');
    let Some((name, suffix)) = host.rsplit_once('.') else {
        return false;
    };
    !name.is_empty()
        && !matches!(
            suffix,
            "localhost"
                | "localdomain"
                | "local"
                | "lan"
                | "internal"
                | "intranet"
                | "home"
                | "corp"
                | "private"
                | "arpa"
                | "invalid"
                | "test"
        )
}

fn allowed_resolution(addresses: &[SocketAddr]) -> bool {
    // Fake-IP 仅用于域名转发，URL 直接指定的 IP 仍按公网规则校验。
    !addresses.is_empty() && addresses.iter().all(|address| {
        public(address.ip())
            || matches!(address.ip(), IpAddr::V4(ip) if matches!(ip.octets(), [198, 18 | 19, ..]))
    })
}

async fn download(mut url: Url) -> Option<Vec<u8>> {
    let _ = rustls::crypto::ring::default_provider().install_default();
    for _ in 0..=4 {
        if !matches!(url.scheme(), "https" | "http")
            || !url.username().is_empty()
            || url.password().is_some()
        {
            return None;
        }
        let port = url.port_or_known_default()?;
        let mut builder = Client::builder().redirect(Policy::none());
        match url.host()? {
            Host::Domain(host) if external_domain(host) => {
                // 代理接收原域名。直连时固定解析结果，避免二次解析。
                let addresses: Vec<SocketAddr> =
                    tokio::net::lookup_host((host, port)).await.ok()?.collect();
                if !allowed_resolution(&addresses) {
                    return None;
                }
                builder = builder.resolve_to_addrs(host, &addresses);
            }
            Host::Ipv4(ip) if public(ip.into()) => {}
            Host::Ipv6(ip) if public(ip.into()) => {}
            _ => return None,
        }
        #[cfg(target_os = "android")]
        {
            let mut roots = rustls::RootCertStore::empty();
            roots.add_parsable_certificates(
                webpki_root_certs::TLS_SERVER_ROOT_CERTS.iter().cloned(),
            );
            builder = builder.tls_backend_preconfigured(
                rustls::ClientConfig::builder()
                    .with_root_certificates(roots)
                    .with_no_client_auth(),
            );
        }
        let mut response = builder.build().ok()?.get(url.clone()).send().await.ok()?;
        if response.status().is_redirection() {
            url = url
                .join(response.headers().get("location")?.to_str().ok()?)
                .ok()?;
            continue;
        }
        if !response.status().is_success()
            || response
                .content_length()
                .is_some_and(|n| n > MAX_IMAGE_BYTES as u64)
        {
            return None;
        }
        let mut bytes = Vec::new();
        while let Some(chunk) = response.chunk().await.ok()? {
            if bytes.len() + chunk.len() > MAX_IMAGE_BYTES {
                return None;
            }
            bytes.extend_from_slice(&chunk);
        }
        return Some(bytes);
    }
    None
}

#[tauri::command]
pub(crate) async fn download_assignment_image(url: String) -> Result<tauri::ipc::Response, ()> {
    let url = Url::parse(&url).map_err(|_| ())?;
    tokio::time::timeout(Duration::from_secs(12), download(url))
        .await
        .ok()
        .flatten()
        .map(tauri::ipc::Response::new)
        .ok_or(())
}

#[cfg(test)]
mod tests {
    use super::*;
    #[test]
    fn fake_ip_requires_an_external_domain() {
        for url in [
            "http://localhost",
            "https://LOCALHOST./a",
            "http://test.localhost",
            "http://printer",
            "http://nas.local",
            "http://camera.lan",
            "http://router.home.arpa",
            "https://files.internal",
            "https://localhost.localdomain",
        ] {
            let parsed = Url::parse(url).unwrap();
            assert!(!external_domain(parsed.domain().unwrap()), "{url}");
        }
        assert!(external_domain("images.example.org"));
        assert!(external_domain("local.example.com."));
        let fake: SocketAddr = "198.18.1.55:443".parse().unwrap();
        let other: SocketAddr = "198.19.255.254:443".parse().unwrap();
        assert!(allowed_resolution(&[fake, other]));
        assert!(!public(fake.ip()));
        assert!(!public(other.ip()));
        assert!(!allowed_resolution(&[]));
        assert!(!allowed_resolution(&[
            fake,
            "192.168.1.20:443".parse().unwrap()
        ]));
        assert!(!allowed_resolution(&[fake, "[::1]:443".parse().unwrap()]));
        assert!(allowed_resolution(&["1.1.1.1:443".parse().unwrap()]));
    }

    #[test]
    fn public_addresses_only() {
        for host in [
            "127.0.0.1",
            "10.1.2.3",
            "100.64.0.1",
            "169.254.169.254",
            "192.168.2.10",
            "::1",
            "::ffff:127.0.0.1",
            "fd00::1",
            "fe80::1",
            "2002:7f00:1::1",
            "64:ff9b::a00:1",
        ] {
            assert!(!public(host.parse().unwrap()), "{host}");
        }
        assert!(public("2606:4700:4700::1111".parse().unwrap()));
        assert!(public("1.1.1.1".parse().unwrap()));
    }
}
