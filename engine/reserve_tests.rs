// Included in transfer::tests in the pinned build only.
#[test]
fn reserve_stops_writer_and_resumes_verified_parts() {
    use crate::reserve::SCRIPT;
    let Sample(ref path) = Sample::new();
    let files = paths(path, ID, SIZE, BLOCK);
    let attempt = |offsets: &[u64], script: Vec<(u64, crate::Result<u64>)>, error| {
        SCRIPT.with(|s| *s.borrow_mut() = script.into());
        let (work, rx) = sync_channel(4);
        for &at in offsets {
            work.send((at, part(at, part_len(SIZE, at, BLOCK))))
                .unwrap();
        }
        drop(work);
        let (events, mut updates) = mpsc::channel(8);
        let result = write_parts(path, &files, SIZE, BLOCK, &rx, &events);
        assert_eq!(result.err(), error);
        SCRIPT.with(|s| assert!(s.borrow().is_empty()));
        updates.try_recv().ok()
    };
    let low = Some("disk_space_low");
    let unknown = "disk_space_unknown";
    assert!(attempt(&[], vec![(96, Ok(95))], low).is_none());
    assert_eq!(fs::metadata(&files.1).unwrap().len(), 0);
    attempt(
        &[0, BLOCK],
        vec![
            (96, Ok(96)),
            (BLOCK, Ok(BLOCK)),
            (32, Ok(32)),
            (BLOCK, Ok(BLOCK - 1)),
        ],
        low,
    );
    let first = part(0, PART_SIZE);
    assert_eq!(fs::read(&files.0).unwrap(), first);
    let bitmap = fs::read(&files.1).unwrap();
    assert_eq!(&bitmap[..32], &Sha256::digest(&first)[..]);
    assert_eq!(&bitmap[32..], &[0; 64]);
    attempt(&[2 * BLOCK], vec![(BLOCK + 7, Ok(7))], low);
    assert_eq!(fs::read(&files.0).unwrap(), first);
    attempt(
        &[BLOCK],
        vec![(BLOCK, Ok(BLOCK)), (32, Err(unknown))],
        Some(unknown),
    );
    assert_eq!(fs::read(&files.1).unwrap(), bitmap);
    assert!(!path.exists());
    let plan = attempt(&[BLOCK, 2 * BLOCK], vec![], None);
    assert!(
        matches!(plan, Some(Ok(Written::Plan(ref missing, BLOCK))) if missing == &[BLOCK, 2 * BLOCK])
    );
    let expected = [first, part(BLOCK, PART_SIZE), part(2 * BLOCK, 7)].concat();
    assert_eq!(
        Sha256::digest(fs::read(&files.0).unwrap()),
        Sha256::digest(expected)
    );
}
