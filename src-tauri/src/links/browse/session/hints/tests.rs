use super::*;
fn launch(root: &Path) -> Worker {
    with_profile(Profile::acquire(root, NonZeroU64::MIN).unwrap(), "shared")
}
fn watched(root: &Path) -> Session {
    let mut s = empty();
    assert!(s.existing(42, root, PROXY).unwrap().is_none());
    s.pin(&launch(root), 42, root, PROXY, 5, "a").unwrap();
    s
}
#[test]
fn verified_scope_and_aba() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut s = watched(root);
    let acquire = || Profile::acquire(root, NonZeroU64::MIN);
    let (mut w, _) = s.existing(42, root, PROXY).unwrap().unwrap();
    let pid = status(&mut w);
    for (owner, path, proxy) in [
        (43, root, PROXY),
        (42, Path::new("other"), PROXY),
        (42, root, ""),
    ] {
        assert_eq!(s.pin(&w, owner, path, proxy, 5, "b"), Err(CHANGED));
    }
    assert_eq!(s.pin(&w, 42, root, PROXY, 5, ""), Err(CHANGED));
    s.pin(&w, 42, root, PROXY, 5, "b").unwrap();
    assert_eq!(s.pin(&w, 42, root, PROXY, 5, "c"), Err(CHANGED));
    drop(w);
    for (owner, generation, token) in [(42, 5, "a"), (43, 5, "b"), (42, 4, "b")] {
        s.release_watch(owner, generation, token);
        assert!(acquire().is_err());
        assert_eq!(
            status(&mut s.existing(42, root, PROXY).unwrap().unwrap().0),
            pid
        );
    }
    s.release_watch(42, 5, "b");
    assert!(acquire().is_ok());
}
#[test]
fn wrong_domain_and_handoff_yield_profile() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    for (owner, path, proxy) in [
        (43, root, PROXY),
        (42, Path::new("other"), PROXY),
        (42, root, ""),
    ] {
        let mut s = watched(root);
        assert!(s.existing(owner, path, proxy).unwrap().is_none());
        assert!(Profile::acquire(root, NonZeroU64::MIN).is_ok());
    }
    let mut s = watched(root);
    s.handoff().unwrap();
    assert!(s.pin(&launch(root), 42, root, PROXY, 5, "b").is_err());
}
#[test]
fn stop_during_read_idle_and_queue_keeps_inboxes() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let session = Mutex::new(watched(root));
    let borrow = || {
        session
            .lock()
            .unwrap()
            .existing(42, root, PROXY)
            .unwrap()
            .unwrap()
            .0
    };
    let mut page = borrow();
    let read = ReadGuard::register(&session, &page, 42, root, PROXY).unwrap();
    let mut history = borrow();
    let idle = IdleGuard::register(&session, &history, 42, root, PROXY).unwrap();
    let (mut queue, _, _) = session
        .lock()
        .unwrap()
        .start(42, root, PROXY, Tuning::default(), || {
            panic!("duplicate engine")
        })
        .unwrap();
    let ids = [&mut page, &mut history, &mut queue]
        .map(|w| w.send(json!({"method":"status"}), WAIT).unwrap());
    std::thread::scope(|scope| {
        let stop = scope.spawn(|| session.lock().unwrap().release_watch(42, 5, "a"));
        let pid = status(&mut borrow());
        stop.join().unwrap();
        assert!(session.lock().unwrap().hints.is_none());
        for (w, id) in [&mut page, &mut history, &mut queue].into_iter().zip(ids) {
            let reply = w.receive().unwrap();
            assert_eq!(reply.id, id);
            assert_eq!(reply.data, pid);
        }
    });
    drop((queue, history, page, idle, read));
    assert!(Profile::acquire(root, NonZeroU64::MIN).is_err());
    session.lock().unwrap().end();
    assert!(Profile::acquire(root, NonZeroU64::MIN).is_ok());
}
#[test]
fn retune_then_pin_departed_queue_and_disconnect() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut s = watched(root);
    let tuning = Tuning::new(8, 0).unwrap();
    let (mut queue, _, _) = s
        .start(42, root, PROXY, tuning, || {
            Ok((launch(root), root.into(), 42))
        })
        .unwrap();
    assert!(s.hints.is_none());
    let pid = status(&mut queue);
    let (w, _) = s.existing(42, root, PROXY).unwrap().unwrap();
    drop(queue);
    s.end();
    s.pin(&w, 42, root, PROXY, 5, "b").unwrap();
    drop(w);
    s.release_watch(42, 5, "a");
    let (mut w, applied) = s.existing(42, root, PROXY).unwrap().unwrap();
    assert_eq!(applied, tuning);
    assert_eq!(status(&mut w), pid);
    let (q, _, _) = s
        .start(42, root, PROXY, tuning, || panic!("lost tuning"))
        .unwrap();
    drop(q);
    w.send(json!({"method":"download"}), WAIT).unwrap();
    drop(w);
    s.end();
    assert!(s.hints.is_none());
    assert!(Profile::acquire(root, NonZeroU64::MIN).is_ok());
}
#[test]
fn broken_stream_releases_on_lookup() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let mut s = watched(root);
    let (mut w, tuning) = s.existing(42, root, PROXY).unwrap().unwrap();
    s.player = Some(player(w.fork(), root, tuning));
    w.send(json!({"method":"download"}), WAIT).unwrap();
    drop(w);
    assert!(s.existing(42, root, PROXY).unwrap().is_none());
    let p = s.player.as_ref().unwrap();
    assert!(p.worker.is_none() && p.block.is_none());
    assert!(Profile::acquire(root, NonZeroU64::MIN).is_ok());
    let mut fresh = launch(root);
    s.pin(&fresh, 42, root, PROXY, 5, "b").unwrap();
    let pid = status(&mut fresh);
    drop(fresh);
    s.release_watch(42, 5, "b");
    let mut stream = s.player.take().unwrap();
    assert_eq!(stream.id, 125);
    assert_eq!(status(stream.worker.as_mut().unwrap()), pid);
    drop(stream);
    assert!(Profile::acquire(root, NonZeroU64::MIN).is_ok());
}

#[test]
fn standalone_drops_passive_pin_only() {
    let tmp = tempfile::tempdir().unwrap();
    let root = tmp.path();
    let acquire = || Profile::acquire(root, NonZeroU64::MIN).map_err(|_| IDLE_BUSY);
    let session = Mutex::new(watched(root));
    assert!(acquire().is_err());
    let active = session
        .lock()
        .unwrap()
        .existing(42, root, PROXY)
        .unwrap()
        .unwrap();
    assert!(standalone_in(&session, acquire).is_err());
    drop(active);
    assert!(acquire().is_ok());
    *session.lock().unwrap() = watched(root);
    let independent = standalone_in(&session, acquire).unwrap();
    assert!(acquire().is_err());
    drop(independent);
    assert!(acquire().is_ok());
    println!(
        "FIXTURE T4 watch-only profile yielded; independent inbox kept exclusive; standalone releases on drop"
    );
}
