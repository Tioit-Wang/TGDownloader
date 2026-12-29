use std::{
    io::{BufReader, Read},
    net::Ipv4Addr,
    sync::Arc,
};
use tauri_plugin_dialog::DialogExt;
use tokio_rustls::{
    TlsAcceptor,
    rustls::{
        self,
        pki_types::{CertificateDer, PrivateKeyDer, pem::PemObject},
    },
};

type Result<T> = std::result::Result<T, &'static str>;
fn address(raw: &str) -> Result<Ipv4Addr> {
    raw.parse::<Ipv4Addr>()
        .ok()
        .filter(Ipv4Addr::is_private)
        .ok_or("请填写本机的私有 IPv4 地址，不支持公网或通配地址")
}
fn pick(app: &tauri::AppHandle, title: &str) -> Result<impl Read> {
    let path = app
        .dialog()
        .file()
        .set_title(title)
        .add_filter("PEM", &["pem", "crt", "key"])
        .blocking_pick_file()
        .ok_or("已取消选择，未开启局域网")?
        .into_path()
        .map_err(|_| "请选择本地 PEM 文件")?;
    if !matches!(path.components().next(),Some(std::path::Component::Prefix(p)) if matches!(p.kind(),std::path::Prefix::Disk(_)|std::path::Prefix::VerbatimDisk(_)))
    {
        return Err("请选择本地磁盘上的文件");
    }
    let file = std::fs::File::open(path).map_err(|_| "无法打开 PEM 文件")?;
    if !file
        .metadata()
        .is_ok_and(|m| m.is_file() && m.len() <= 1_048_576)
    {
        return Err("请选择不超过 1 MiB 的 PEM 文件");
    }
    Ok(file.take(1_048_576))
}
fn build(cert: impl Read, key: impl Read) -> Result<TlsAcceptor> {
    let chain = CertificateDer::pem_reader_iter(BufReader::new(cert))
        .collect::<std::result::Result<Vec<_>, _>>()
        .map_err(|_| "无法读取 PEM 证书链")?;
    let key =
        PrivateKeyDer::from_pem_reader(BufReader::new(key)).map_err(|_| "无法读取 PEM 私钥")?;
    let config = rustls::ServerConfig::builder_with_provider(Arc::new(
        rustls::crypto::aws_lc_rs::default_provider(),
    ))
    .with_safe_default_protocol_versions()
    .map_err(|_| "TLS 协议不可用")?
    .with_no_client_auth()
    .with_single_cert(chain, key)
    .map_err(|_| "证书无效或与私钥不匹配")?;
    Ok(TlsAcceptor::from(Arc::new(config)))
}
pub(super) fn configure(app: tauri::AppHandle, raw: String) -> Result<(Ipv4Addr, TlsAcceptor)> {
    let ip = address(&raw)?;
    let cert = pick(&app, "选择 HTTPS 证书链（PEM，需包含所选 IP）")?;
    let key = pick(&app, "选择匹配的 HTTPS 私钥（PEM）")?;
    Ok((ip, build(cert, key)?))
}

#[cfg(test)]
mod tests {
    use super::*;
    use crate::{storage::Store, web::Server};
    #[test]
    fn private_ipv4_only() {
        for ip in ["192.168.1.10", "10.0.0.7", "172.16.0.1"] {
            assert!(address(ip).is_ok());
        }
        for ip in [
            "0.0.0.0",
            "127.0.0.1",
            "::",
            "192.0.2.1",
            "172.32.0.1",
            "example.invalid",
            "",
        ] {
            assert!(address(ip).is_err());
        }
    }
    #[tokio::test]
    async fn tls_pairing_and_no_plaintext_fallback() {
        let identity = rcgen::generate_simple_self_signed(vec!["127.0.0.1".into()]).unwrap();
        let cert = identity.cert.pem();
        let key = identity.signing_key.serialize_pem();
        let other = rcgen::KeyPair::generate().unwrap().serialize_pem();
        assert!(build(cert.as_bytes(), other.as_bytes()).is_err());
        assert!(build(&b"invalid"[..], key.as_bytes()).is_err());
        let tls = build(cert.as_bytes(), key.as_bytes()).unwrap();
        let dir = tempfile::tempdir().unwrap();
        let db = Arc::new(Store::open(&dir.path().join("db")).unwrap());
        db.register(42, "a".repeat(64)).unwrap();
        let (server, code) =
            Server::start(db, 42, "root".into(), 0, Some((Ipv4Addr::LOCALHOST, tls)))
                .await
                .unwrap();
        assert!(server.url.starts_with("https://127.0.0.1:"));
        let client = reqwest::Client::builder()
            .use_rustls_tls()
            .no_proxy()
            .timeout(std::time::Duration::from_secs(5))
            .add_root_certificate(reqwest::Certificate::from_pem(cert.as_bytes()).unwrap())
            .build()
            .unwrap();
        let queue = format!("{}/api/media", server.url);
        assert!(
            client
                .get(queue.replace("https:", "http:"))
                .send()
                .await
                .is_err()
        );
        assert_eq!(client.get(&queue).send().await.unwrap().status(), 401);
        let response = client
            .post(format!("{}/api/pair", server.url))
            .header("Origin", &server.url)
            .body(code)
            .send()
            .await
            .unwrap();
        assert_eq!(response.status(), 200);
        let auth: serde_json::Value =
            serde_json::from_str(&response.text().await.unwrap()).unwrap();
        let result = client
            .get(&queue)
            .bearer_auth(auth["token"].as_str().unwrap())
            .send()
            .await
            .unwrap();
        assert_eq!(result.status(), 200);
        assert_eq!(result.text().await.unwrap(), "[]");
        server.stop().await;
    }
}
