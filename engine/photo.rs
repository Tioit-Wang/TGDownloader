//! Ordinary Photo previews only. A document thumb must never select its body.
use super::cover::LIMIT;
use crate::Result;
use base64::{Engine as _, engine::general_purpose::STANDARD};
use desktop_download::PART;
use grammers_client::tl::enums::PhotoSize;
use serde::Deserialize;
use serde_json::{Value, json};
use zune_jpeg::{
    JpegDecoder,
    zune_core::{bytestream::ZCursor, options::DecoderOptions},
};

#[derive(Debug, Clone, Copy, Deserialize)]
#[serde(rename_all = "lowercase")]
pub enum Mode {
    Economy,
    Balanced,
    Hd,
}

#[derive(Debug, Deserialize)]
#[serde(deny_unknown_fields)]
pub struct Request {
    pub mode: Mode,
    pub width: f64,
    pub height: f64,
    pub dpr: f64,
    #[serde(rename = "fullKiB")]
    pub full_kib: u32,
    pub prefix: Option<String>,
}
impl Default for Request {
    fn default() -> Self {
        Self {
            mode: Mode::Hd,
            width: 400.,
            height: 300.,
            dpr: 1.,
            full_kib: 96,
            prefix: None,
        }
    }
}
impl Request {
    pub fn validate(&self) -> Result<()> {
        if ![self.width, self.height, self.dpr]
            .into_iter()
            .all(|v| v.is_finite() && v > 0.)
            || self.width.max(self.height) > 16384.
            || self.dpr > 16.
            || self
                .prefix
                .as_ref()
                .is_some_and(|s| s.len() > (2 * PART).div_ceil(3) * 4)
        {
            return Err("invalid_media");
        }
        Ok(())
    }
}

#[derive(Debug)]
pub struct Plan {
    pub thumb: String,
    pub declared: usize,
    pub target: usize,
    tier: &'static str,
    dims: (usize, usize),
    ends: Vec<usize>,
    raw: Vec<u8>,
    // Only bytes delivered by this request's reads; never count seeded raw blocks.
    fetched: u64,
}

struct Size<'a> {
    kind: &'a str,
    w: usize,
    h: usize,
    bytes: usize,
    scans: &'a [i32],
}
fn remote(s: &PhotoSize) -> Option<Size<'_>> {
    let (kind, w, h, n, scans) = match s {
        PhotoSize::Size(x) => (&x.r#type, x.w, x.h, x.size, &[][..]),
        PhotoSize::Progressive(x) => (&x.r#type, x.w, x.h, *x.sizes.last()?, x.sizes.as_slice()),
        _ => return None,
    };
    // Telegram a,b,c,d are square crops; unknown labels have no fit guarantee.
    if !matches!(kind.as_str(), "s" | "m" | "x" | "y" | "w")
        || n <= 0
        || !(1..=8192).contains(&w)
        || !(1..=8192).contains(&h)
        || w * h > 16_777_216
        || scans.first().is_some_and(|v| *v <= 0)
        || scans.windows(2).any(|p| p[0] >= p[1])
    {
        return None;
    }
    Some(Size {
        kind,
        w: w as usize,
        h: h as usize,
        bytes: n as usize,
        scans,
    })
}
impl Size<'_> {
    fn plan(&self, tier: &'static str) -> Plan {
        Plan {
            thumb: self.kind.into(),
            declared: self.bytes,
            target: self.bytes,
            tier,
            dims: (self.w, self.h),
            ends: vec![],
            raw: vec![],
            fetched: 0,
        }
    }
}

pub(super) fn select(sizes: &[PhotoSize], total: usize, req: Request) -> Result<Plan> {
    req.validate()?;
    let sizes: Vec<_> = sizes.iter().filter_map(remote).collect();
    // InputPhotoFileLocation identifies a variant by label alone. Ambiguous
    // duplicate labels could alias a cheap thumbnail to the full object.
    let mut seen = std::collections::HashSet::new();
    if sizes.iter().any(|s| !seen.insert(s.kind)) {
        return Err("no_cover");
    }
    let full = sizes
        .iter()
        .filter(|s| s.bytes == total)
        .max_by_key(|s| s.w * s.h);
    let (scale, stages) = match req.mode {
        Mode::Economy => (0.75, 1),
        Mode::Balanced => (1., 2),
        Mode::Hd => (1.5, 3),
    };
    let mut independent = Vec::new();
    for s in &sizes {
        if s.bytes >= total || s.bytes > LIMIT {
            continue;
        }
        if let Some(f) = full {
            // Permit one pixel of aspect rounding, not a square crop masquerading as a fit.
            if (s.w * f.h).abs_diff(s.h * f.w) > f.w.max(f.h) + s.w.max(s.h) {
                continue;
            }
        }
        independent.push(s);
    }
    // Contain, not cover: enough pixels along the limiting side of the fitted box.
    if let Some(s) = independent
        .iter()
        .filter(|s| {
            let ratio = (req.width / s.w as f64).min(req.height / s.h as f64);
            ratio * req.dpr * scale <= 1.
        })
        .min_by_key(|s| s.bytes)
    {
        return Ok(s.plan("independent"));
    }
    if let Some(s) = full {
        let allow_full = total <= LIMIT && total as u64 <= u64::from(req.full_kib) * 1024;
        if allow_full && req.prefix.is_none() {
            return Ok(s.plan("full"));
        }
        let mut p = s.plan("progressive");
        p.ends = s
            .scans
            .iter()
            .copied()
            .map(|n| n as usize)
            .take(stages)
            .take_while(|&n| {
                n <= if stages < 3 { PART } else { 2 * PART } && n.next_multiple_of(PART) < total
            })
            .collect();
        if let Some(&end) = p.ends.last() {
            p.target = end.next_multiple_of(PART);
            if let Some(text) = req.prefix {
                p.raw = STANDARD.decode(text).map_err(|_| "invalid_cover")?;
                if p.raw.is_empty()
                    || !p.raw.len().is_multiple_of(PART)
                    || p.raw.len() >= total
                    || p.raw.len() > 2 * PART
                {
                    return Err("invalid_cover");
                }
                // A broken cache is not permission to silently read an entire new prefix.
                if !p
                    .ends
                    .iter()
                    .any(|&n| n <= p.raw.len() && p.preview(n).is_some())
                {
                    return Err("invalid_cover");
                }
            }
            if allow_full {
                // Settings may now permit completion. Resume instead of
                // fetching the already validated first block again.
                p.target = total;
                p.ends.clear();
                p.tier = "full";
            }
            return Ok(p);
        }
    }
    independent
        .iter()
        .max_by_key(|s| s.w * s.h)
        .map(|s| s.plan("fallback"))
        .ok_or("no_cover")
}

impl Plan {
    pub async fn transfer(
        mut self,
        mut fetch: impl AsyncFnMut(usize, usize) -> Result<Vec<u8>>,
    ) -> Result<Value> {
        while let Some((offset, len)) = self.next_range() {
            self.append(fetch(offset, len).await?)?;
        }
        self.finish()
    }

    pub fn cached(&self) -> bool {
        self.raw.len() >= self.target
    }
    pub fn next_range(&self) -> Option<(usize, usize)> {
        let offset = self.raw.len();
        (!self.cached()).then(|| (offset, (self.target - offset).min(PART)))
    }
    pub fn append(&mut self, chunk: Vec<u8>) -> Result<()> {
        if self.next_range().is_none_or(|(_, len)| len != chunk.len()) {
            return Err("cover_incomplete");
        }
        self.fetched += chunk.len() as u64;
        self.raw.extend(chunk);
        Ok(())
    }
    fn preview(&self, end: usize) -> Option<Vec<u8>> {
        let mut data = self.raw.get(..end)?.to_vec();
        let progressive = !self.ends.is_empty();
        if progressive && !data.ends_with(&[255, 217]) {
            if data.last() == Some(&255) {
                data.pop();
            }
            data.extend([255, 217]);
        }
        if !super::cover::valid(&data) {
            return None;
        }
        let opts = DecoderOptions::default()
            .set_max_width(self.dims.0)
            .set_max_height(self.dims.1)
            .set_strict_mode(true);
        let mut decoder = JpegDecoder::new_with_options(ZCursor::new(data.as_slice()), opts);
        decoder.decode_headers().ok()?;
        if decoder.dimensions() != Some(self.dims)
            || (progressive && !decoder.info()?.sof.is_progressive())
        {
            return None;
        }
        decoder.decode().ok()?;
        Some(data)
    }
    pub fn finish(self) -> Result<Value> {
        if !self.cached() {
            return Err("cover_incomplete");
        }
        let (end, jpeg) = if self.ends.is_empty() {
            (
                self.declared,
                self.preview(self.declared).ok_or("invalid_cover")?,
            )
        } else {
            // Walk backwards over already fetched scan boundaries, never fetch to repair a bad decode.
            self.ends
                .iter()
                .rev()
                .find_map(|&n| self.preview(n).map(|jpeg| (n, jpeg)))
                .ok_or("invalid_cover")?
        };
        let mut reply = json!({"data":STANDARD.encode(jpeg),"tier":self.tier,"thumb":self.thumb,"declared":self.declared,"end":end});
        reply["fetchedBytes"] = self.fetched.into();
        if !self.ends.is_empty() {
            reply["prefix"] = Value::String(STANDARD.encode(self.raw));
        }
        Ok(reply)
    }
}

#[cfg(test)]
mod tests {
    use super::*;
    use grammers_client::tl::types as t;
    fn size(k: &str, w: i32, n: usize) -> PhotoSize {
        PhotoSize::Size(t::PhotoSize {
            r#type: k.into(),
            w,
            h: w * 3 / 4,
            size: n as i32,
        })
    }
    fn progressive(ends: Vec<i32>) -> PhotoSize {
        PhotoSize::Progressive(t::PhotoSizeProgressive {
            r#type: "w".into(),
            w: 8,
            h: 8,
            sizes: ends,
        })
    }
    #[test]
    fn threshold_and_physical_rounding() {
        for cap in [96, 64] {
            for total in [98304, 98305, 131072] {
                let req = Request {
                    full_kib: cap,
                    ..Default::default()
                };
                let p = select(&[progressive(vec![4200, 27000, total as i32])], total, req).ok();
                let range = p.as_ref().and_then(Plan::next_range);
                assert_eq!(range, (cap == 96 && total == 98304).then_some((0, total)));
                println!("FIXTURE A1 cap={cap}KiB declared={total} planned={range:?} part={PART}");
            }
        }
    }
    #[test]
    fn pixels_and_crop() {
        let sizes = [
            size("a", 1200, 5),
            size("m", 320, 1900),
            size("x", 480, 6800),
            size("y", 960, 18500),
            size("w", 1920, 80000),
        ];
        for (mode, dpr, want) in [
            (Mode::Economy, 1., "m"),
            (Mode::Balanced, 1., "x"),
            (Mode::Hd, 1., "y"),
            (Mode::Balanced, 2., "y"),
        ] {
            let p = select(
                &sizes,
                80000,
                Request {
                    mode,
                    dpr,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!((p.thumb.as_str(), p.tier), (want, "independent"));
            println!(
                "FIXTURE A2 mode={mode:?} dpr={dpr} fit={:?} bytes={} type={want}",
                p.dims, p.declared
            );
        }
    }
    #[test]
    fn invalid_metadata_and_wire_fail_closed() {
        for ends in [
            vec![0, 400000],
            vec![5000, 4000, 400000],
            vec![1, 1, 400000],
            vec![262145, 400000],
        ] {
            assert!(select(&[progressive(ends)], 400000, Request::default()).is_err());
        }
        assert!(
            select(
                &[size("w", 400, 5000), size("w", 1920, 400000)],
                400000,
                Request::default()
            )
            .is_err()
        );
        let mut bad = size("x", 640, 5000);
        if let PhotoSize::Size(x) = &mut bad {
            x.h = 640;
        }
        let p = select(
            &[bad, size("s", 80, 1400), size("w", 1920, 400000)],
            400000,
            Request::default(),
        )
        .unwrap();
        assert_eq!((p.tier, p.thumb.as_str()), ("fallback", "s"));
        let mut wire = json!({"width":320,"height":160,"dpr":1.25,"fullKiB":96,"mode":"hd"});
        assert!(
            serde_json::from_value::<Request>(wire.clone())
                .unwrap()
                .validate()
                .is_ok()
        );
        wire["mode"] = json!("original");
        assert!(serde_json::from_value::<Request>(wire).is_err());
        assert!(
            Request {
                dpr: 0.,
                ..Default::default()
            }
            .validate()
            .is_err()
        );
    }

    // Synthetic 8x8 gray progressive JPEG, DC scan followed by comment padding.
    fn fixture() -> (Vec<u8>, usize, usize) {
        let mut b = vec![255, 216, 255, 219, 0, 67, 0];
        b.extend([1; 64]);
        b.extend([
            255, 194, 0, 11, 8, 0, 8, 0, 8, 1, 1, 17, 0, 255, 196, 0, 20, 0, 1,
        ]);
        b.extend([0; 16]);
        b.extend([255, 218, 0, 8, 1, 1, 0, 0, 0, 0, 127]);
        let first = b.len();
        for _ in 0..3 {
            b.extend([255, 254, 0xc0, 0x02]);
            b.extend(vec![1; 49152]);
        }
        let third = b.len();
        b.resize(PART * 2, 0);
        (b, first, third)
    }
    #[tokio::test]
    async fn progressive_ranges_and_corruption() {
        let (raw, a, b) = fixture();
        let sizes = [progressive(vec![
            a as i32,
            (a + 49156) as i32,
            b as i32,
            400000,
        ])];
        let mut prefix = None;
        for (mode, expected) in [
            (Mode::Economy, Some((0, PART))),
            (Mode::Hd, Some((PART, PART))),
            (Mode::Hd, None),
        ] {
            let p = select(
                &sizes,
                400000,
                Request {
                    mode,
                    prefix,
                    ..Default::default()
                },
            )
            .unwrap();
            assert_eq!(p.next_range(), expected);
            assert_eq!(p.cached(), expected.is_none());
            let mut reads = vec![];
            let reply = p
                .transfer(async |o, n| {
                    reads.push((o, n));
                    Ok(raw[o..o + n].to_vec())
                })
                .await
                .unwrap();
            assert_eq!(reads, expected.into_iter().collect::<Vec<_>>());
            assert_eq!(
                reply["fetchedBytes"].as_u64(),
                Some(if expected.is_some() { PART as u64 } else { 0 })
            );
            assert_eq!(
                reply["end"],
                if matches!(mode, Mode::Economy) { a } else { b }
            );
            let bytes = STANDARD.decode(reply["prefix"].as_str().unwrap()).unwrap();
            assert_eq!(bytes, raw[..bytes.len()]);
            assert!(serde_json::to_vec(&reply).unwrap().len() + 256 < 1024 * 1024);
            println!(
                "FIXTURE A3 declared=400000 mode={mode:?} offsets+lengths={reads:?} fetched={} raw={} decodedEnd={}",
                reply["fetchedBytes"],
                bytes.len(),
                reply["end"]
            );
            prefix = Some(STANDARD.encode(bytes));
        }
        assert!(
            select(
                &sizes,
                400000,
                Request {
                    prefix: Some(STANDARD.encode(vec![0; PART])),
                    ..Default::default()
                }
            )
            .is_err()
        );
        let resumed = select(
            &sizes,
            400000,
            Request {
                prefix,
                full_kib: 400,
                ..Default::default()
            },
        )
        .unwrap();
        assert_eq!(resumed.next_range(), Some((2 * PART, PART)));
        assert_eq!(resumed.tier, "full");
        let mut p = select(&sizes, 400000, Request::default()).unwrap();
        assert!(p.append(vec![0; PART - 1]).is_err());
        assert_eq!(p.next_range(), Some((0, PART)));
        let mut damaged = raw.clone();
        damaged[a..a + 4].copy_from_slice(&[255, 192, 0, 1]);
        for part in damaged.chunks(PART) {
            p.append(part.to_vec()).unwrap();
        }
        let fallback = p.finish().unwrap();
        assert_eq!(fallback["end"], a);
        assert_eq!(fallback["fetchedBytes"], 2 * PART);
        println!(
            "FIXTURE A3 damaged later scans: decodedEnd={a} fetched={}",
            fallback["fetchedBytes"]
        );
    }
    // Encode a grayscale 8x6 calibration grid as constant 8x8 JPEG blocks.
    // DC values +/- 64 with quantizer 8 give luma 64 and 192. Only three
    // difference categories (0,7,8) plus AC EOB are needed.
    fn chart(scale: usize) -> Vec<u8> {
        calibration(scale, false)
    }
    fn calibration(scale: usize, fine: bool) -> Vec<u8> {
        let (w, h) = ((64 * scale) as u16, (48 * scale) as u16);
        let mut b = vec![255, 216, 255, 219, 0, 67, 0];
        b.extend([8; 64]);
        b.extend([255, 192, 0, 11, 8]);
        b.extend(h.to_be_bytes());
        b.extend(w.to_be_bytes());
        b.extend([1, 1, 17, 0, 255, 196, 0, 22, 0, 0, 3]);
        b.extend([0; 14]);
        b.extend([0, 7, 8]);
        b.extend([255, 196, 0, 20, 16, 1]);
        b.extend([0; 16]);
        b.extend([255, 218, 0, 8, 1, 1, 0, 0, 63, 0]);
        let mut bits = String::new();
        let mut prev = 0;
        for y in 0..6 * scale {
            for x in 0..8 * scale {
                // A central stripe panel: the two smaller variants undersample
                // the 8-pixel bars of a 256x192 reference and lose line pairs.
                let bright = if fine && (2 * scale..6 * scale).contains(&x) {
                    (x * 4 / scale) % 2 == 0
                } else {
                    (x / scale + y / scale) % 2 == 0
                };
                let dc = if bright { 64 } else { -64 };
                bits.push_str(match dc - prev {
                    0 => "00",
                    64 => "011000000",
                    128 => "1010000000",
                    -128 => "1001111111",
                    _ => unreachable!(),
                });
                bits.push('0');
                prev = dc;
            }
        }
        while !bits.len().is_multiple_of(8) {
            bits.push('1');
        }
        for bits in bits.as_bytes().chunks_exact(8) {
            let byte = u8::from_str_radix(std::str::from_utf8(bits).unwrap(), 2).unwrap();
            b.push(byte);
            if byte == 255 {
                b.push(0);
            }
        }
        b.extend([255, 217]);
        b
    }
    #[test]
    fn same_scale_decoded_chart_preserves_edges_and_contrast() {
        let grids = [chart(1), chart(2), chart(3)];
        let sizes = [
            size("m", 64, grids[0].len()),
            size("x", 128, grids[1].len()),
            size("y", 192, grids[2].len()),
            size("w", 256, 50000),
        ];
        for (i, mode) in [Mode::Economy, Mode::Balanced, Mode::Hd]
            .into_iter()
            .enumerate()
        {
            let mut p = select(
                &sizes,
                50000,
                Request {
                    mode,
                    width: 84.,
                    height: 63.,
                    dpr: 1.,
                    ..Default::default()
                },
            )
            .unwrap();
            let scale = p.dims.0 / 64;
            assert_eq!(scale, [1, 2, 2][i]);
            p.append(grids[scale - 1].clone()).unwrap();
            let bytes = STANDARD
                .decode(p.finish().unwrap()["data"].as_str().unwrap())
                .unwrap();
            let pixels = JpegDecoder::new(ZCursor::new(bytes)).decode().unwrap();
            let channels = pixels.len() / (64 * 48 * scale * scale);
            let mut hits = 0;
            for y in 0..48 {
                for x in 0..64 {
                    let v = pixels[(y * scale * 64 * scale + x * scale) * channels];
                    let expected: u8 = if (x / 8 + y / 8) % 2 == 0 { 192 } else { 64 };
                    if v.abs_diff(expected) <= 1 {
                        hits += 1;
                    }
                }
            }
            assert_eq!(hits, 3072);
            println!(
                "FIXTURE A2 mode={mode:?} decoded={}x{} display=64x48 luma=64/192 edge+interior={hits}/3072",
                64 * scale,
                48 * scale
            );
        }
    }

    #[tokio::test]
    async fn same_display_fine_lines_and_meter() {
        let variants = [
            calibration(2, true),
            calibration(3, true),
            calibration(4, true),
        ];
        let sizes = [
            size("a", 512, 5),
            size("m", 128, variants[0].len()),
            size("x", 192, variants[1].len()),
            size("y", 256, variants[2].len()),
            size("w", 512, 50000),
        ];
        for (mode, dpr, index) in [
            (Mode::Economy, 1., 0),
            (Mode::Balanced, 1., 1),
            (Mode::Hd, 1., 2),
            (Mode::Economy, 2., 2),
        ] {
            let p = select(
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
            assert_eq!(p.tier, "independent");
            assert_eq!(p.thumb, ["m", "x", "y"][index]);
            let source = &variants[index];
            let result = p
                .transfer(async |offset, len| {
                    assert_eq!((offset, len), (0, source.len()));
                    Ok(source.clone())
                })
                .await
                .unwrap();
            assert_eq!(result["fetchedBytes"], source.len());
            let jpeg = STANDARD.decode(result["data"].as_str().unwrap()).unwrap();
            let pixels = JpegDecoder::new(ZCursor::new(jpeg)).decode().unwrap();
            let (w, h) = (64 * (index + 2), 48 * (index + 2));
            let channels = pixels.len() / (w * h);
            let mut matches = 0;
            let mut profile = String::new();
            for x in 0..168 {
                let value = pixels[((h / 2) * w + (2 * x + 1) * w / 336) * channels];
                let bright = value > 128;
                if (42..126).contains(&x) {
                    let expected = ((2 * x + 1) * 32 / 336) % 2 == 0;
                    matches += usize::from(bright == expected);
                    profile.push(if bright { '#' } else { '.' });
                } else {
                    assert_eq!(bright, (((2 * x + 1) * 8 / 336) + 3) % 2 == 0);
                }
            }
            println!(
                "FIXTURE A2 {mode:?} dpr={dpr} src={w}x{h} display=168x126 fetched={} fine={matches}/84 {profile}",
                source.len()
            );
            assert_eq!(matches == 84, index == 2);
        }
    }

    #[tokio::test]
    async fn full_and_fallback_payloads() {
        let mut full = chart(2);
        // Pad with two legal COM segments before the quantization table.
        for n in [49152, 98304 - full.len() - 49152] {
            let mut comment = vec![255, 254];
            comment.extend(((n - 2) as u16).to_be_bytes());
            comment.resize(n, 1);
            full.splice(2..2, comment);
        }
        let small = chart(1);
        let sizes = [size("s", 64, small.len()), size("w", 128, full.len())];
        for (cap, tier, source) in [(96, "full", &full), (64, "fallback", &small)] {
            let p = select(
                &sizes,
                full.len(),
                Request {
                    full_kib: cap,
                    ..Default::default()
                },
            )
            .unwrap();
            let reply = p
                .transfer(async |o, n| Ok(source[o..o + n].to_vec()))
                .await
                .unwrap();
            assert_eq!(reply["tier"], tier);
            assert_eq!(reply["fetchedBytes"], source.len());
            assert_eq!(reply["data"], STANDARD.encode(source));
            println!(
                "FIXTURE A1 cap={cap}KiB tier={tier} declared={} fetched={} decoded=ok",
                reply["declared"], reply["fetchedBytes"]
            );
        }
    }
}
