use super::super::{Result, TopicError, TopicRepository};
use base64::{engine::general_purpose::STANDARD, Engine};
use rusqlite::{params, OptionalExtension};
use rustls::{pki_types::PrivatePkcs8KeyDer, ServerConfig};
use std::{net::IpAddr, sync::Arc};
use tokio_rustls::TlsAcceptor;

pub(super) fn identity(
    repo: &TopicRepository,
    addresses: &[IpAddr],
) -> Result<(TlsAcceptor, String)> {
    let names: Vec<_> = addresses.iter().map(ToString::to_string).collect();
    let hosts = names.join(",");
    // 私钥只存活跃库，同一组地址重新开启时沿用已配对的证书。
    let (cert, key) = repo.write(|tx| {
        tx.execute_batch(
            "CREATE TABLE IF NOT EXISTS topic_service_tls (
                hosts TEXT PRIMARY KEY, certificate BLOB NOT NULL, private_key BLOB NOT NULL
             )",
        )?;
        let saved: Option<(Vec<u8>, Vec<u8>)> = tx
            .query_row(
                "SELECT certificate,private_key FROM topic_service_tls WHERE hosts=?1",
                [&hosts],
                |row| Ok((row.get(0)?, row.get(1)?)),
            )
            .optional()?;
        if let Some(saved) = saved {
            return Ok(saved);
        }
        let generated = rcgen::generate_simple_self_signed(names).map_err(TopicError::storage)?;
        let cert = generated.cert.der().to_vec();
        let key = generated.key_pair.serialize_der();
        tx.execute(
            "INSERT INTO topic_service_tls VALUES (?1,?2,?3)",
            params![hosts, cert, key],
        )?;
        Ok((cert, key))
    })?;
    let certificate = STANDARD.encode(&cert);
    let tls = ServerConfig::builder()
        .with_no_client_auth()
        .with_single_cert(vec![cert.into()], PrivatePkcs8KeyDer::from(key).into())
        .map_err(TopicError::storage)?;
    Ok((TlsAcceptor::from(Arc::new(tls)), certificate))
}
