use super::*;
const FORMATS: [&str; 6] = ["jpg", "png", "webp", "mp4", "webm", "mkv"];
const MAX: u64 = 8 << 30;
pub(super) struct Filter {
    formats: Vec<String>,
    min: u64,
    max: u64,
    layout: String,
    browsing: bool,
    quality: Quality,
}

#[derive(Clone, Copy)]
enum Quality {
    Original,
    Best,
    Smallest,
    Cap(u64),
}

fn short_edge(media: &Value) -> u64 {
    let dimension = |key: &str| media[key].as_u64().unwrap_or(0);
    dimension("width").min(dimension("height"))
}
impl Filter {
    pub(super) fn browsing() -> Self {
        Self {
            browsing: true,
            ..Self::all()
        }
    }
    pub(super) fn new(formats: Vec<String>, min: u64, max: u64) -> Result<Self> {
        if formats.is_empty()
            || formats.len() > FORMATS.len()
            || formats.iter().any(|f| !FORMATS.contains(&f.as_str()))
        {
            return Err("请选择支持的图片或视频格式");
        }
        if min > max || max == 0 || max > MAX {
            return Err("大小范围无效，请检查上下限（最大 8192 MiB）");
        }
        Ok(Self {
            formats,
            min,
            max,
            layout: layout::LEGACY.into(),
            browsing: false,
            quality: Quality::Original,
        })
    }
    pub(super) fn with_layout(mut self, template: String) -> Result<Self> {
        layout::validate(&template)?;
        self.layout = template;
        Ok(self)
    }
    pub(super) fn with_quality(mut self, quality: Option<&str>) -> Result<Self> {
        self.quality = match quality.unwrap_or("original") {
            "original" => Quality::Original,
            "best" => Quality::Best,
            "smallest" => Quality::Smallest,
            value @ ("360" | "480" | "720" | "1080" | "1440" | "2160") => {
                Quality::Cap(value.parse().map_err(|_| "下载画质无效")?)
            }
            _ => return Err("下载画质无效"),
        };
        Ok(self)
    }
    pub(super) fn select(&self, message: &Value) -> Result<Value> {
        if self.browsing {
            let mut row = parse_media(message, true)?;
            // Keep the searchable caption separate from the link preview's short display text.
            if let Some(text) = message["text"].as_str() {
                row["caption"] = json!(text);
            }
            if let Some(mime) = message["media"]["mime"].as_str() {
                row["mime"] = json!(mime);
            }
            if !row["path"]
                .as_str()
                .and_then(|p| p.rsplit_once('.'))
                .is_some_and(|(_, ext)| FORMATS.contains(&ext))
            {
                row["downloadBlocked"] = json!("仅浏览：暂不支持下载此格式");
            }
            return Ok(row);
        }
        let a = &message["media"];
        let Some(variants) = a["variants"].as_array().filter(|_| {
            !matches!(self.quality, Quality::Original)
                && matches!(a["kind"].as_str(), Some("video" | "document"))
                && a["mime"].as_str().is_some_and(|s| s.starts_with("video/"))
        }) else {
            return self.checked(message);
        };
        // Rank only versions that survive the user's format and byte filters.
        // Match quality.ts: higher bytes break resolution ties; a size tie
        // for Smallest prefers higher resolution. Exact ties keep main first.
        let original = self.checked(message);
        let rank = |row: &Value| {
            let edge = short_edge(row);
            let size = row["size"].as_u64().unwrap_or(0);
            match self.quality {
                Quality::Smallest => (1, u64::MAX - size, edge),
                Quality::Cap(_) if edge == 0 => (0, 0, size),
                Quality::Cap(cap) if edge > cap => (1, u64::MAX - edge, size),
                _ => (2, edge, size),
            }
        };
        let mut selected = original;
        for variant in variants {
            let Some(id) = variant["media_id"].as_str() else {
                continue;
            };
            if a["id"] == id {
                continue;
            }
            let Ok(row) = resolve_version(message, id).and_then(|m| self.checked(&m)) else {
                continue;
            };
            if selected
                .as_ref()
                .ok()
                .is_none_or(|current| rank(&row) > rank(current))
            {
                selected = Ok(row);
            }
        }
        selected
    }
    fn checked(&self, message: &Value) -> Result<Value> {
        let row = media(message)?;
        let ext = row["path"]
            .as_str()
            .and_then(|p| p.rsplit_once('.'))
            .ok_or("缺少格式")?
            .1;
        if !self.formats.iter().any(|f| f == ext) {
            return Err("已筛除：格式不匹配");
        }
        let bytes = row["size"].as_u64().ok_or("大小未知")?;
        if !(self.min..=self.max).contains(&bytes) {
            return Err("已筛除：大小超出范围");
        }
        layout::apply(&self.layout, message, row)
    }
    pub(super) fn all() -> Self {
        Self::new(FORMATS.map(String::from).to_vec(), 0, MAX).unwrap()
    }
}

#[test]
fn quality_ties_match_desktop() {
    // Keep in sync with scripts/check-quality.mjs.
    for (quality, edge, size, alt_edge, alt_size, want) in [
        ("best", 720, 100, 720, 200, 2),
        ("720", 720, 100, 720, 200, 2),
        ("480", 720, 100, 720, 200, 2),
        ("smallest", 720, 100, 1080, 100, 2),
        ("best", 720, 100, 720, 100, 1),
        ("720", 0, 300, 1080, 100, 2),
        ("720", 0, 100, 0, 200, 2),
        ("best", 0, 100, 0, 200, 2),
        ("smallest", 720, 100, 720, 100, 1),
        ("original", 720, 100, 1080, 200, 1),
    ] {
        let msg = json!({"id":7,"protected":false,"chat":{"id":"-10","protected":false},
            "media":{"kind":"video","mime":"video/mp4","id":"document:1","size":size,"width":1920,"height":edge,
                "variants":[{"media_id":"document:1","size":size,"width":1920,"height":edge},
                {"media_id":"document:2","size":alt_size,"width":1920,"height":alt_edge}]}});
        let selected = Filter::all()
            .with_quality(Some(quality))
            .unwrap()
            .select(&msg)
            .unwrap();
        assert_eq!(selected["media_id"], format!("document:{want}"));
    }
}
