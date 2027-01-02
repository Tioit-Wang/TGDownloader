use super::*;
#[test]
fn rejects_ambiguous_names_and_escape() {
    for bad in [
        "CON",
        "prn.jpg",
        "Com1",
        "LPT².txt",
        "nul .png",
        "AUX",
        "..",
        ".",
        "",
        "C:",
        "\\server",
        "a:b",
        ".TDL-cache",
        "end.",
        "end ",
        "{unknown}",
        "bad*",
        "a//b",
    ] {
        assert!(
            validate(&format!("{bad}/{{group}}/{{file}}")).is_err(),
            "{bad}"
        );
    }
    for bad in [
        "{file}",
        "{group}/{file}.exe",
        "{group}/{file}/{file}",
        "/{group}/{file}",
    ] {
        assert!(validate(bad).is_err())
    }
}
#[test]
fn classified_paths_survive_queue_reopen() {
    let template = "资料/{group}/{type}/{month}/备份_{file}";
    let filter = Filter::all().with_layout(template.into()).unwrap();
    let mut m = json!({"protected":false,"id":1,"chat":{"protected":false,"id":"-10"},"date":1704067199,"media":{"id":"photo:77","kind":"photo","mime":"image/jpeg","size":3}});
    let row = filter.select(&m).unwrap();
    assert_eq!(row["path"], "资料/-10/image/2023-12/备份_1_photo_77.jpg");
    m["date"] = json!(1704067200);
    m["media"] = json!({"id":"document:55","kind":"document","mime":"video/mp4","size":3});
    let video = filter.select(&m).unwrap();
    assert_eq!(
        video["path"],
        "资料/-10/video/2024-01/备份_1_document_55.mp4"
    );
    let dir = tempfile::tempdir().unwrap();
    let path = dir.path().join("tasks.db");
    let db = crate::storage::Store::open(&path).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    db.enqueue(1, "root".into(), vec![video.clone()]).unwrap();
    drop(db);
    let db = crate::storage::Store::open(&path).unwrap();
    let job = db.claim_next(1, "root".into()).unwrap().unwrap();
    assert_eq!(job.row["layout"], template);
    let fresh = apply(job.row["layout"].as_str().unwrap(), &m, media(&m).unwrap()).unwrap();
    assert_eq!(fresh["path"], video["path"]);
    assert_eq!(job.row["path_slot"], 0);
    assert_eq!(
        job.row["path"],
        crate::storage::queue::allocated_path(1, &fresh, 0).unwrap()
    );
    assert_eq!(
        Filter::all().select(&m).unwrap()["path"],
        "-10/1_document_55.mp4"
    );
}
