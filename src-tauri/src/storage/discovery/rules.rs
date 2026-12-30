use super::*;
#[derive(Debug, Clone, Serialize, Deserialize)]
#[serde(rename_all = "camelCase", deny_unknown_fields)]
pub struct Rule {
    pub(super) mode: String,
    quality: String,
    min_bytes: Option<u64>,
    max_bytes: Option<u64>,
    min_seconds: Option<u64>,
    max_seconds: Option<u64>,
    min_height: Option<u64>,
    include: Vec<String>,
    exclude: Vec<String>,
    pub(super) directory: String,
}
impl Default for Rule {
    fn default() -> Self {
        Self {
            mode: "media".into(),
            quality: "original".into(),
            min_bytes: None,
            max_bytes: None,
            min_seconds: None,
            max_seconds: None,
            min_height: None,
            include: vec![],
            exclude: vec![],
            directory: String::new(),
        }
    }
}
fn safe(part: &str) -> bool {
    let stem = part
        .split('.')
        .next()
        .unwrap_or("")
        .trim_end()
        .to_uppercase();
    !part.is_empty()
        && part.trim() == part
        && !part.ends_with('.')
        && !part.contains(['\\', ':', '<', '>', '"', '|', '?', '*', '{', '}'])
        && !part.chars().any(char::is_control)
        && !matches!(
            stem.as_str(),
            "CON" | "PRN" | "AUX" | "NUL" | "CONIN$" | "CONOUT$"
        )
        && !stem
            .strip_prefix("COM")
            .or_else(|| stem.strip_prefix("LPT"))
            .is_some_and(|v| v.chars().count() == 1 && v.chars().all(char::is_numeric))
}
impl Rule {
    pub(crate) fn legacy(mode: &str) -> Option<Self> {
        (mode != "inherit").then(|| Self {
            mode: mode.into(),
            ..Self::default()
        })
    }
    pub(crate) fn validate(&self) -> Result<()> {
        let q = self.quality.trim_end_matches('p');
        if !matches!(
            self.mode.as_str(),
            "inherit" | "media" | "image" | "video" | "all"
        ) || !(matches!(self.quality.as_str(), "original" | "best" | "smallest")
            || matches!(
                q,
                "144" | "240" | "360" | "480" | "540" | "720" | "1080" | "1440" | "2160" | "4320"
            ) && self.quality.len() <= q.len() + 1)
            || self.directory.len() > 512
            || !self.directory.is_empty() && !self.directory.split('/').all(safe)
            || self.include.len() + self.exclude.len() > 128
            || self
                .include
                .iter()
                .chain(&self.exclude)
                .any(|s| s.trim().is_empty() || s.len() > 256)
            || self
                .min_bytes
                .zip(self.max_bytes)
                .is_some_and(|(a, b)| a > b)
            || self
                .min_seconds
                .zip(self.max_seconds)
                .is_some_and(|(a, b)| a > b)
        {
            return Err(Error::StalePage);
        }
        Ok(())
    }
    pub(super) fn encode(&self) -> Result<String> {
        self.validate()?;
        serde_json::to_string(self).map_err(|_| Error::StalePage)
    }
    pub(super) fn decode(s: String) -> Result<Self> {
        let r: Self = serde_json::from_str(&s).map_err(|_| Error::StalePage)?;
        r.validate()?;
        Ok(r)
    }
    pub(super) fn choose<'a>(&self, row: &'a Value) -> std::result::Result<&'a str, &'static str> {
        let kind = row["kind"].as_str().ok_or("kind")?;
        if !row["downloadBlocked"].is_null() {
            return Err("restricted");
        }
        if !match self.mode.as_str() {
            "all" => true,
            "media" => matches!(kind, "video" | "photo" | "image" | "gif"),
            "image" => matches!(kind, "photo" | "image"),
            "video" => kind == "video",
            _ => false,
        } {
            return Err("kind");
        }
        let text = format!(
            "{}\n{}",
            row["name"].as_str().unwrap_or_default(),
            row["caption"].as_str().unwrap_or_default()
        )
        .to_lowercase();
        let contains = |s: &String| text.contains(&s.trim().to_lowercase());
        if self.exclude.iter().any(contains) {
            return Err("excluded");
        }
        if !self.include.is_empty() && !self.include.iter().any(contains) {
            return Err("keyword");
        }
        if self.min_seconds.is_some() || self.max_seconds.is_some() {
            let seconds = row["duration"].as_f64().ok_or("duration")?;
            if seconds < self.min_seconds.unwrap_or(0) as f64
                || seconds > self.max_seconds.unwrap_or(u64::MAX) as f64
            {
                return Err("duration");
            }
        }
        let quality = if kind == "video" {
            self.quality.as_str()
        } else {
            "original"
        };
        let variants = row["variants"]
            .as_array()
            .filter(|_| quality != "original")
            .into_iter()
            .flatten();
        std::iter::once(row)
            .chain(variants)
            .filter_map(|v| {
                let bytes = v["size"].as_u64()?;
                let edge = v["width"]
                    .as_u64()
                    .unwrap_or(0)
                    .min(v["height"].as_u64().unwrap_or(0));
                if bytes == 0
                    || bytes > 8 << 30
                    || bytes < self.min_bytes.unwrap_or(0)
                    || bytes > self.max_bytes.unwrap_or(u64::MAX)
                    || edge < self.min_height.unwrap_or(0)
                {
                    return None;
                }
                let rank = match quality {
                    "smallest" => (1, u64::MAX - bytes, edge),
                    q if q.ends_with('p') => {
                        if edge != q.strip_suffix('p')?.parse::<u64>().ok()? {
                            return None;
                        }
                        (2, edge, bytes)
                    }
                    q if q.parse::<u64>().is_ok_and(|n| n < edge) => (1, u64::MAX - edge, bytes),
                    _ if edge == 0 => (0, 0, bytes),
                    _ => (2, edge, bytes),
                };
                Some((rank, v["media_id"].as_str()?))
            })
            .reduce(|a, b| if a.0 >= b.0 { a } else { b })
            .map(|(_, s)| s)
            .ok_or("rendition")
    }
}
