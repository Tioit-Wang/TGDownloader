use std::{env, fs, path::PathBuf};
fn main() {
    println!("cargo:rerun-if-changed=../dist");
    let dist = PathBuf::from(env::var_os("CARGO_MANIFEST_DIR").unwrap()).join("../dist");
    let mut assets = String::from("&[\n");
    if dist.join("index.html").is_file() {
        assets.push_str(&format!(
            "(\"/\",\"text/html; charset=utf-8\",include_bytes!({:?})),\n",
            dist.join("index.html")
        ));
        for entry in fs::read_dir(dist.join("assets")).unwrap().flatten() {
            if !entry.file_type().unwrap().is_file() {
                continue;
            }
            let path = entry.path();
            let mime = match path.extension().and_then(|s| s.to_str()) {
                Some("js") => "text/javascript",
                Some("css") => "text/css",
                _ => continue,
            };
            let url = format!("/assets/{}", entry.file_name().to_str().unwrap());
            assets.push_str(&format!("({url:?},{mime:?},include_bytes!({path:?})),\n"));
        }
    }
    assets.push(']');
    fs::write(
        PathBuf::from(env::var_os("OUT_DIR").unwrap()).join("assets.rs"),
        assets,
    )
    .unwrap();
    tauri_build::build()
}
