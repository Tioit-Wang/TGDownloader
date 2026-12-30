// Included only in the archived photo::tests module. The 8-byte request is
// test framing, not file payload. A new TCP connection serves each range.
use super::*;
use std::{
    io::{Read, Write},
    net::{Ipv4Addr, TcpListener, TcpStream},
    thread,
    time::Duration,
};

fn exchange(source: &[u8], offset: usize, len: usize, short: bool) -> Vec<u8> {
    let listener = TcpListener::bind((Ipv4Addr::LOCALHOST, 0)).unwrap();
    let timeout = Duration::from_secs(5);
    let mut client = TcpStream::connect_timeout(&listener.local_addr().unwrap(), timeout).unwrap();
    let (mut server, peer) = listener.accept().unwrap();
    assert_eq!(peer, client.local_addr().unwrap());
    for socket in [&server, &client] {
        socket.set_read_timeout(Some(timeout)).unwrap();
        socket.set_write_timeout(Some(timeout)).unwrap();
    }
    thread::scope(|scope| {
        let writer = scope.spawn(move || {
            let mut field = [0; 4];
            server.read_exact(&mut field).unwrap();
            let start = u32::from_be_bytes(field) as usize;
            server.read_exact(&mut field).unwrap();
            let requested = u32::from_be_bytes(field) as usize;
            assert_eq!((start, requested), (offset, len));
            let bytes = &source[start..start + requested];
            let count = if short { 4096 } else { requested };
            std::io::copy(&mut &bytes[..count], &mut server).unwrap() as usize
        });
        client.write_all(&(offset as u32).to_be_bytes()).unwrap();
        client.write_all(&(len as u32).to_be_bytes()).unwrap();
        let mut bytes = Vec::new();
        let read = client.read_to_end(&mut bytes).unwrap();
        let sent = writer.join().unwrap();
        println!("TCP offset={offset} request={len} server={sent} client={read}");
        assert_eq!(sent, read);
        assert_eq!(read, if short { 4096 } else { len });
        assert!(bytes == source[offset..offset + read]);
        bytes
    })
}

async fn fetch(
    plan: Plan,
    source: &[u8],
    range: Option<(usize, usize)>,
    short: bool,
) -> Result<Value> {
    assert_eq!(plan.declared, source.len());
    assert_eq!(plan.next_range(), range);
    assert_eq!(plan.cached(), range.is_none());
    let mut pending = range;
    let reply = plan
        .transfer(async |offset, len| {
            assert_eq!(pending.take(), Some((offset, len)));
            Ok(exchange(source, offset, len, short))
        })
        .await;
    assert!(pending.is_none());
    if short {
        assert_eq!(reply.as_ref().unwrap_err(), &"cover_incomplete");
    } else {
        let value = reply.as_ref().unwrap();
        assert_eq!(value["declared"], source.len());
        assert_eq!(value["fetchedBytes"], range.map_or(0, |(_, n)| n));
        if value.get("prefix").is_none() {
            assert_eq!(value["end"], source.len());
            assert!(value["data"] == STANDARD.encode(source));
        }
    }
    reply
}

// Insert legal JPEG comments rather than trailing bytes beyond EOI.
fn pad(mut jpeg: Vec<u8>, total: usize, position: usize) -> Vec<u8> {
    while jpeg.len() < total {
        let left = total - jpeg.len();
        let n = if left > 65537 { 49152 } else { left };
        let mut comment = vec![255, 254];
        comment.extend(((n - 2) as u16).to_be_bytes());
        comment.resize(n, 1);
        jpeg.splice(position..position, comment);
    }
    assert_eq!(jpeg.len(), total);
    jpeg
}

#[tokio::test]
async fn thresholds() {
    assert_eq!(PART, 131072);
    assert_eq!(Request::default().full_kib, 96);
    for cap in [96, 64] {
        for total in [65536, 65537, 98304, 98305, PART - 1, PART, PART + 1] {
            let jpeg = pad(chart(2), total, 2);
            let req = Request {
                full_kib: cap,
                ..Default::default()
            };
            let plan = select(&[size("w", 128, total)], total, req);
            if total > cap as usize * 1024 {
                assert_eq!(plan.unwrap_err(), "no_cover");
                println!(
                    "A1 cap={cap}KiB declared={total} no_cover calls=0 effective=0 decode=none"
                );
            } else {
                let plan = plan.unwrap();
                assert_eq!(plan.tier, "full");
                fetch(plan, &jpeg, Some((0, total)), false).await.unwrap();
                println!("A1 cap={cap}KiB declared={total} full effective={total} decode=ok");
            }
        }
        // With scan metadata, rounding to one PART must still not fetch the whole file.
        let (mut jpeg, first, _) = fixture();
        jpeg.truncate(first);
        jpeg.extend([255, 217]);
        for total in [98304, 98305, PART - 1, PART, PART + 1] {
            let source = pad(jpeg.clone(), total, first);
            let plan = select(
                &[progressive(vec![first as i32, total as i32])],
                total,
                Request {
                    full_kib: cap,
                    ..Default::default()
                },
            );
            if total <= PART && total > cap as usize * 1024 {
                assert_eq!(plan.unwrap_err(), "no_cover");
                println!(
                    "A1 scans cap={cap}KiB declared={total} no_cover calls=0 effective=0 decode=none"
                );
            } else {
                let n = total.min(PART);
                let reply = fetch(plan.unwrap(), &source, Some((0, n)), false)
                    .await
                    .unwrap();
                assert_eq!(
                    reply["tier"],
                    if n == total { "full" } else { "progressive" }
                );
                assert_eq!(reply["end"], if n == total { total } else { first });
                println!(
                    "A1 scans cap={cap}KiB declared={total} effective={n} decode=ok end={}",
                    reply["end"]
                );
            }
        }
    }
}

#[tokio::test]
async fn same_scale() {
    let variants = [2, 3, 4].map(|scale| calibration(scale, true));
    let sizes = [
        size("a", 512, 5),
        size("m", 128, variants[0].len()),
        size("x", 192, variants[1].len()),
        size("y", 256, variants[2].len()),
        size("w", 512, 50000),
    ];
    for (mode, dpr, i) in [
        (Mode::Economy, 1., 0),
        (Mode::Balanced, 1., 1),
        (Mode::Hd, 1., 2),
        (Mode::Economy, 2., 2),
    ] {
        let plan = select(
            &sizes,
            50000,
            Request {
                mode,
                dpr,
                width: 168.,
                height: 126.,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(plan.tier, "independent");
        assert_eq!(plan.thumb, ["m", "x", "y"][i]);
        let source = &variants[i];
        let reply = fetch(plan, source, Some((0, source.len())), false)
            .await
            .unwrap();
        let jpeg = STANDARD.decode(reply["data"].as_str().unwrap()).unwrap();
        let pixels = JpegDecoder::new(ZCursor::new(jpeg)).decode().unwrap();
        let (w, h) = (64 * (i + 2), 48 * (i + 2));
        let channels = pixels.len() / (w * h);
        let mut fine = 0;
        let mut profile = String::new();
        for x in 0..168 {
            let bright = pixels[(h / 2 * w + (2 * x + 1) * w / 336) * channels] > 128;
            if (42..126).contains(&x) {
                fine += usize::from(bright == (((2 * x + 1) * 32 / 336) % 2 == 0));
                profile.push(if bright { '#' } else { '.' });
            } else {
                assert_eq!(bright, ((2 * x + 1) * 8 / 336 + 3) % 2 == 0);
            }
        }
        println!(
            "A2 {mode:?} dpr={dpr} thumb={} declared={} effective={} decode=ok {w}x{h}->168x126 fine={fine}/84 {profile}",
            reply["thumb"],
            source.len(),
            reply["fetchedBytes"]
        );
        assert_eq!(fine == 84, i == 2);
    }
}

#[tokio::test]
async fn resume_retry() {
    let (mut jpeg, first, third) = fixture();
    jpeg.truncate(third);
    jpeg.extend([255, 217]);
    let source = pad(jpeg, 400000, third);
    let sizes = [progressive(vec![
        first as i32,
        (first + 49156) as i32,
        third as i32,
        400000,
    ])];
    let mut prefix = None;
    let mut accepted = 0;
    for (phase, mode, range) in [
        ("cold", Mode::Economy, Some((0, PART))),
        ("short", Mode::Hd, Some((PART, PART))),
        ("retry", Mode::Hd, Some((PART, PART))),
        ("warm", Mode::Hd, None),
    ] {
        let plan = select(
            &sizes,
            source.len(),
            Request {
                mode,
                prefix: prefix.clone(),
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(plan.tier, "progressive");
        let reply = fetch(plan, &source, range, phase == "short").await;
        if phase == "short" {
            assert_eq!(reply.unwrap_err(), "cover_incomplete");
            println!("A3 short declared=400000 rejected=4096 effective=0 decode=no_reply");
            continue;
        }
        let reply = reply.unwrap();
        accepted += reply["fetchedBytes"].as_u64().unwrap() as usize;
        let raw = STANDARD.decode(reply["prefix"].as_str().unwrap()).unwrap();
        assert!(raw == source[..accepted]);
        let end = if phase == "cold" { first } else { third };
        assert_eq!(reply["end"], end);
        let mut copy = source[..end].to_vec();
        copy.extend([255, 217]);
        assert!(reply["data"] == STANDARD.encode(copy));
        println!(
            "A3 {phase} declared=400000 calls={} effective={} prefix={accepted} decode=ok end={end}",
            usize::from(range.is_some()),
            reply["fetchedBytes"]
        );
        prefix = Some(STANDARD.encode(raw));
    }
    assert_eq!(accepted, 2 * PART);
    assert_eq!(
        select(
            &sizes,
            source.len(),
            Request {
                prefix: Some(STANDARD.encode(vec![0; PART])),
                ..Default::default()
            }
        )
        .unwrap_err(),
        "invalid_cover"
    );
    let mut damaged = source.clone();
    damaged[first..first + 4].copy_from_slice(&[255, 192, 0, 1]);
    // A corrupt later marker leaves the first preview valid. Seed that exact raw block.
    let plan = select(
        &sizes,
        source.len(),
        Request {
            prefix: Some(STANDARD.encode(&damaged[..PART])),
            ..Default::default()
        },
    )
    .unwrap();
    let fallback = fetch(plan, &damaged, Some((PART, PART)), false)
        .await
        .unwrap();
    assert_eq!(fallback["end"], first);
    println!("A3 invalid_seed=refused damaged_later effective={PART} fallback_end={first}");
}
