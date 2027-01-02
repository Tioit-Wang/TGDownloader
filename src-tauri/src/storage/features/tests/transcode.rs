use super::*;

#[test]
fn cross_group_equal_duration() {
    // Default regression deliberately holds byte count constant as well as duration.
    // scripts/check-feature-transcode.mjs supplies actual decoded WebM samples.
    let (source, changed, kind) = match std::env::var_os("TG_TEST_VP8_DIR") {
        Some(dir) => {
            let read = |name| fs::read(Path::new(&dir).join(name)).unwrap();
            (read("source.webm"), read("changed.webm"), "webm")
        }
        None => (vec![42; 4096], vec![43; 4096], "synthetic"),
    };
    assert_ne!(source, changed);
    let f = Fixture::new();
    let add = |n, data: &[u8]| {
        f.add_file(
            n,
            n,
            data,
            "webm",
            json!({"duration":1,"width":160,"height":96,"codec":"vp8"}),
        )
    };
    let a = add(1, &source);
    let copy = add(2, &source);
    let other = add(3, &changed);
    assert_ne!(a["peer"], copy["peer"]);
    assert_ne!(a["peer"], other["peer"]);
    black_cover(&f);
    READ.set(0);
    assert_eq!(f.fill(), 3);
    assert_eq!(READ.get(), source.len() * 2 + changed.len());
    println!(
        "INPUT mode={kind} source={} changed={} indexed_bytes={}",
        hex(&Sha256::digest(&source)),
        hex(&Sha256::digest(&changed)),
        READ.replace(0)
    );
    for pass in 1..=2 {
        let result = f.query(&a);
        assert_eq!(READ.get(), 0);
        assert_eq!(result["pending"], 0);
        assert_eq!(result["missing"], 0);
        assert_eq!(result["otherQuality"], json!([]));
        assert_eq!(result["exact"].as_array().unwrap().len(), 1);
        assert_eq!(result["similar"].as_array().unwrap().len(), 1);
        let exact = &result["exact"][0];
        let similar = &result["similar"][0];
        for (item, expected) in [(&result["target"], &a), (exact, &copy), (similar, &other)] {
            assert_eq!(item["status"], "ready");
            for key in ["id", "peer", "name", "bytes"] {
                assert_eq!(item["row"][key], expected[key]);
            }
            assert_eq!(item["row"]["durationMs"], 1000);
            assert_eq!(item["width"], 160);
            assert_eq!(item["height"], 96);
            assert_eq!(item["codec"], "vp8");
        }
        assert_ne!(copy["name"], other["name"]);
        assert!(exact["evidence"].to_string().contains("SHA-256"));
        let weak = similar["evidence"].to_string();
        for reason in ["正文摘要不同", "时长接近", "距离 0", "证据不足"] {
            assert!(weak.contains(reason), "{weak}");
        }
        println!(
            "QUERY pass={pass} duration_ms=1000 exact_peer={} similar_peer={} evidence={weak} body_bytes={}",
            exact["row"]["peer"],
            similar["row"]["peer"],
            READ.get()
        );
    }
}
