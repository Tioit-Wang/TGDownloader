use super::{Reply, Request, read_range, reject};

pub(super) fn respond(id: i64, origin: &str, req: &Request<Vec<u8>>) -> Option<Reply> {
    if !matches!(id, 1 | 2) || std::env::var("TGD_UNIFIED_E2E").as_deref() != Ok("1") {
        return None;
    }
    // Only an explicit TGD_PROFILE_DIR yields an isolated directory. Never use app data.
    let profile = crate::workspace::isolated_dir().ok()??;
    for name in ["sample.webm", "sample.mp4"] {
        let path = profile.join(name);
        if !path.symlink_metadata().is_ok_and(|m| m.is_file()) {
            continue;
        }
        if let Ok(mut file) = std::fs::File::open(&path)
            && let Ok(meta) = file.metadata()
            && meta.is_file()
        {
            return Some(
                read_range(&mut file, &path, meta.len(), origin, req)
                    .unwrap_or_else(|| reject(404)),
            );
        }
    }
    Some(reject(404))
}
