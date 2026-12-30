use std::{
    io::{Read, Write},
    net::{Ipv4Addr, SocketAddr, TcpStream},
    time::{Duration, Instant},
};

type Result<T> = std::result::Result<T, &'static str>;
pub(crate) const DEFAULT_PROXY: &str = "127.0.0.1:7890";

pub(crate) fn effective(value: &str) -> &str {
    match value.trim() {
        "" => DEFAULT_PROXY,
        address => address,
    }
}

pub(crate) fn endpoint(value: &str) -> Result<SocketAddr> {
    effective(value)
        .parse::<SocketAddr>()
        .ok()
        .filter(|a| a.ip() == Ipv4Addr::LOCALHOST && a.port() != 0)
        .ok_or("仅支持 127.0.0.1:端口 的本机 SOCKS5 代理")
}

pub(crate) fn probe(value: &str) -> Result<u64> {
    let addr = endpoint(value)?;
    let start = Instant::now();
    let budget = Duration::from_secs(8);
    let socket = TcpStream::connect_timeout(&addr, Duration::from_secs(3))
        .map_err(|_| "无法连接本机代理，请检查端口和代理程序")?;
    socket
        .set_write_timeout(Some(Duration::from_secs(1)))
        .map_err(|_| "无法设置代理超时")?;
    let send = |mut s: &TcpStream, data: &[u8]| s.write_all(data).map_err(|_| "代理连接已中断");
    let read = |mut s: &TcpStream, mut data: &mut [u8]| -> Result<()> {
        while !data.is_empty() {
            let left = budget
                .checked_sub(start.elapsed())
                .filter(|d| !d.is_zero())
                .ok_or("代理响应超时")?;
            s.set_read_timeout(Some(left))
                .map_err(|_| "无法设置代理超时")?;
            let n = s.read(data).map_err(|_| "代理响应超时或中断")?;
            if n == 0 {
                return Err("代理响应不完整");
            }
            data = &mut data[n..];
        }
        Ok(())
    };
    send(&socket, &[5, 1, 0])?;
    let mut method = [0; 2];
    read(&socket, &mut method)?;
    if method != [5, 0] {
        return Err("需要支持免认证的 SOCKS5 代理，请检查协议");
    }
    // The proxy resolves the destination. Never resolve it locally or retry directly.
    let host = b"api.telegram.org";
    let mut request = vec![5, 1, 0, 3, host.len() as u8];
    request.extend(host);
    request.extend(443u16.to_be_bytes());
    send(&socket, &request)?;
    let mut header = [0; 4];
    read(&socket, &mut header)?;
    if header[..3] != [5, 0, 0] {
        return Err("代理未能建立 Telegram 连接");
    }
    let len = match header[3] {
        1 => 4,
        4 => 16,
        3 => {
            let mut n = [0];
            read(&socket, &mut n)?;
            if n[0] == 0 {
                return Err("代理返回空地址");
            }
            usize::from(n[0])
        }
        _ => return Err("代理返回未知地址类型"),
    };
    read(&socket, &mut [0; 257][..len + 2])?;
    Ok(start.elapsed().as_millis() as u64)
}

#[tauri::command]
pub async fn test_proxy(proxy: String) -> Result<u64> {
    tauri::async_runtime::spawn_blocking(move || probe(&proxy))
        .await
        .map_err(|_| "连接测试线程异常")?
        .inspect(|_| crate::journal::Event::ProxyTest.status(true))
        .inspect_err(|_| crate::journal::Event::ProxyTest.status(false))
}

#[cfg(test)]
mod tests {
    use super::*;
    use std::net::TcpListener;
    fn serve(method: [u8; 2], reply: &[u8]) -> Result<u64> {
        let server = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
        let addr = server.local_addr().unwrap();
        std::thread::scope(|scope| {
            scope.spawn(|| {
                let (mut client, _) = server.accept().unwrap();
                client
                    .set_read_timeout(Some(Duration::from_secs(3)))
                    .unwrap();
                let mut hello = [0; 3];
                client.read_exact(&mut hello).unwrap();
                assert_eq!(hello, [5, 1, 0]);
                client.write_all(&method).unwrap();
                if method == [5, 0] {
                    let mut request = [0; 23];
                    client.read_exact(&mut request).unwrap();
                    assert_eq!(&request, b"\x05\x01\x00\x03\x10api.telegram.org\x01\xbb");
                    client.write_all(reply).unwrap();
                }
            });
            probe(&addr.to_string())
        })
    }
    #[test]
    fn defaults_only_blank_addresses() {
        for value in ["", " \t\n"] {
            assert_eq!(endpoint(value).unwrap().to_string(), "127.0.0.1:7890");
        }
        assert_eq!(endpoint(" 127.0.0.1:1080 ").unwrap().port(), 1080);
    }
    #[test]
    fn only_local_nonzero() {
        for value in [
            "direct",
            "user:pass@127.0.0.1:7890",
            "socks5://127.0.0.1:7890",
            "localhost:123",
            "127.0.0.2:1",
            "127.0.0.1:0",
            "[::1]:80",
            "127.0.0.1:65536",
        ] {
            assert!(endpoint(value).is_err())
        }
    }
    #[test]
    fn accepts_complete_connect_only() {
        for (kind, len) in [(1, 4), (4, 16)] {
            let mut reply = vec![5, 0, 0, kind];
            reply.resize(len + 6, 0);
            serve([5, 0], &reply).unwrap();
        }
        serve([5, 0], &[5, 0, 0, 3, 1, b'a', 0, 1]).unwrap();
    }
    #[test]
    fn rejects_auth_denial_truncation_and_invalid_address() {
        assert!(serve([5, 2], &[]).is_err());
        for reply in [
            &[5, 5, 0, 1][..],
            &[5, 0, 0, 1, 0],
            &[5, 0, 0, 3, 0],
            &[5, 0, 0, 7],
        ] {
            assert!(serve([5, 0], reply).is_err())
        }
    }
    #[test]
    #[ignore = "requires TGD_TEST_PROXY"]
    fn configured_proxy() {
        let addr = std::env::var("TGD_TEST_PROXY").expect("set TGD_TEST_PROXY");
        println!("SOCKS5 CONNECT accepted in {} ms", probe(&addr).unwrap())
    }
}
