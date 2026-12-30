use super::{PART_SIZES, Path, checkpoint_data};

/// Check a held final file before reusing its v2 digest. A valid digest can
/// predate publication (including a crash or a lost rename race). A successful
/// publication consumes the data part; an orphaned index alone is harmless.
pub fn ensure_published(path: &Path, key: &str, size: u64) -> crate::Result<()> {
    let identity = format!("tmd-v2:{key}");
    for block in PART_SIZES {
        let data = checkpoint_data(path, &identity, size, block);
        match data.symlink_metadata() {
            Err(error) if error.kind() == std::io::ErrorKind::NotFound => {}
            Ok(_) => return Err("output_exists"),
            Err(_) => return Err("unsafe_partial"),
        }
    }
    Ok(())
}
