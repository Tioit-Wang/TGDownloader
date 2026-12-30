//! Only the desktop cache may supply a progressive prefix. All returns to
//! the webview are an image, a display-only image, or a miss — never raw data.
use super::*;
use crate::storage::{Store, preview_cache::photo_preview};
use serde::{Deserialize, Serialize};
use std::sync::Arc;

#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Photo {
    mode: String,
    width: f64,
    height: f64,
    dpr: f64,
    #[serde(rename = "fullKiB")]
    full_kib: u32,
}
#[derive(Deserialize, Serialize)]
#[serde(deny_unknown_fields)]
pub(super) struct Identity {
    item: i32,
    version: String,
}
const INVALID: &str = "预览参数无效";
impl Choice {
    pub(super) fn cover_request(&self, peer: &str) -> Result<Value> {
        let (kind, id) = self.media_id.split_once(':').ok_or(INVALID)?;
        if !matches!(kind, "photo" | "document")
            || !id
                .parse::<i64>()
                .is_ok_and(|n| n > 0 && n.to_string() == id)
            || self.message_id <= 0
            || self.size == 0
            || self.size > 8u64 << 30
            || self
                .identity
                .as_ref()
                .is_some_and(|v| v.item < 0 || v.version.is_empty() || v.version.len() > 1024)
        {
            return Err(INVALID);
        }
        let mut request = json!({"method":"media_cover","peer":peer,"message_id":self.message_id,"media_id":self.media_id,"size":self.size});
        if kind == "photo" {
            if let Some(p) = &self.photo {
                if !matches!(p.mode.as_str(), "economy" | "balanced" | "hd")
                    || ![p.width, p.height, p.dpr]
                        .iter()
                        .all(|n| n.is_finite() && *n > 0.)
                    || p.width.max(p.height) > 16384.
                    || p.dpr > 16.
                    || p.full_kib > 720
                {
                    return Err(INVALID);
                }
                request["photo"] = json!(p);
            } else {
                request["photo"] =
                    json!({"mode":"hd","width":400.,"height":300.,"dpr":1.,"fullKiB":96});
            }
            request["catalogIdentity"] = json!(self.identity);
        } else if self.photo.is_some() || self.identity.is_some() {
            return Err(INVALID);
        }
        Ok(request)
    }
}

pub(super) struct Context<'a> {
    pub db: &'a Arc<Store>,
    pub base: PathBuf,
    pub account: i64,
    pub root: &'a str,
    pub peer: &'a str,
    pub visit: Option<&'a str>,
}
impl Context<'_> {
    pub fn render(
        &self,
        request: Value,
        live: impl Fn() -> bool,
        fetch: impl FnOnce(Value) -> Result<Value>,
        mut received: impl FnMut(u64),
    ) -> Result<Value> {
        // Only the single-flight leader executes this callback. A waiter,
        // a disk hit or a previous rendering never replays another read's cost.
        let read = |req| {
            let mut value = fetch(req)?;
            let bytes = value
                .as_object_mut()
                .and_then(|v| v.remove("fetchedBytes"))
                .and_then(|v| v.as_u64())
                .filter(|n| *n <= 720 * 1024)
                .ok_or("引擎缺少预览计量")?;
            received(bytes);
            Ok(value)
        };
        let (value, exact, warning) = if request.get("photo").is_some() {
            let image = photo_preview(
                self.db,
                self.base.clone(),
                self.account,
                self.root,
                self.peer,
                request,
                self.visit,
                live,
                read,
            )?;
            (image.value, image.exact, image.warning)
        } else {
            (read(request)?, true, None)
        };
        let data = value["data"]
            .as_str()
            .filter(|s| s.len() <= 983040 && s.starts_with("/9j/"))
            .ok_or("预览数据无效")?;
        if exact && warning.is_none() {
            Ok(json!(data))
        } else {
            Ok(json!({"temporary":data,"warning":warning}))
        }
    }
}

#[cfg(test)]
mod tests;
