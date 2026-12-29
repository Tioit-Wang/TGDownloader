#[cfg(not(windows))]
fn main() {
    eprintln!("SKIP: window_smoke requires Windows tray events and process handles");
}

#[cfg(windows)]
#[path = "../src/shell.rs"]
mod shell;
#[cfg(windows)]
use std::{
    io::{BufRead, BufReader, Write},
    os::windows::io::{AsRawHandle, FromRawHandle, OwnedHandle},
    process::{Command, Stdio},
    sync::mpsc,
    time::Duration,
};
#[cfg(windows)]
use tauri::Manager;
#[cfg(windows)]
use windows_sys::Win32::System::Threading::{
    OpenProcess, PROCESS_SYNCHRONIZE, WaitForSingleObject,
};
#[cfg(windows)]
fn command() -> Command {
    Command::new(std::env::current_exe().unwrap())
}
#[cfg(windows)]
fn suite() {
    let tmp = tempfile::tempdir().unwrap();
    for args in [vec![], vec!["--tray"]] {
        let mut child = command()
            .args(args)
            .env("WINDOW_TEST_ROOT", tmp.path())
            .stdin(Stdio::piped())
            .stdout(Stdio::piped())
            .spawn()
            .unwrap();
        let mut engine = None;
        for line in BufReader::new(child.stdout.take().unwrap()).lines() {
            let line = line.unwrap();
            println!("{line}");
            if let Some(pid) = line.strip_prefix("ENGINE ") {
                let h = unsafe { OpenProcess(PROCESS_SYNCHRONIZE, 0, pid.parse().unwrap()) };
                assert!(!h.is_null());
                engine = Some(unsafe { OwnedHandle::from_raw_handle(h) });
                writeln!(child.stdin.as_mut().unwrap(), "ready").unwrap();
            }
        }
        assert!(child.wait().unwrap().success());
        assert_eq!(
            unsafe { WaitForSingleObject(engine.unwrap().as_raw_handle(), 3000) },
            0
        );
        println!("PASS desktop exited and supervised login engine terminated");
    }
}
#[cfg(windows)]
fn main() {
    let Some(root) = std::env::var_os("WINDOW_TEST_ROOT") else {
        return suite();
    };
    let name = shell::instance_name(
        r"Local\app.tgdownloader.windowtest",
        Some(std::path::Path::new(&root)),
    );
    let Some(instance) = shell::claim(&name).unwrap() else {
        return;
    };
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "app.tgdownloader.windowtest".into();
    std::thread::spawn(|| {
        std::thread::sleep(Duration::from_secs(25));
        eprintln!("window smoke timeout");
        std::process::exit(2)
    });
    tauri::Builder::default().setup(move |app|{
 shell::install(app,instance)?;
 let w=app.get_webview_window("main").unwrap();
 let path=app.path().app_local_data_dir()?.join("window.json");
 let (tx,rx)=mpsc::channel();w.on_window_event(move|ev|{if matches!(ev,tauri::WindowEvent::CloseRequested{..}){let _=tx.send(());}});
 std::thread::spawn(move||{
 let tray=std::env::args().any(|s|s=="--tray");
 assert_ne!(w.is_visible().unwrap(),tray);
 let size=tauri::LogicalSize::new(680u32,520u32);
 if tray {
 assert_eq!(w.inner_size().unwrap().to_logical::<u32>(w.scale_factor().unwrap()),size);
 println!("PASS tray startup hidden; restored 680x520 across launches");
 }else{w.set_size(size).unwrap();}
 let profile=tg_downloader::profile::Profile::acquire(std::path::Path::new(&root),1.try_into().unwrap()).unwrap();
 let mut login=profile.login(std::path::Path::new(&std::env::var_os("TGD_TEST_ENGINE").unwrap())).unwrap();
 let _job=tg_downloader::ipc::supervise(&login).unwrap();
 let mut frame=String::new();BufReader::new(login.stdout.take().unwrap()).read_line(&mut frame).unwrap();assert!(frame.contains("\"login\""));
 println!("ENGINE {}",login.id());std::io::stdin().read_line(&mut String::new()).unwrap();
 if !tray {w.close().unwrap();rx.recv_timeout(Duration::from_secs(5)).unwrap();assert_eq!(std::fs::read_to_string(path).unwrap(),"[680,520]");println!("PASS close saved dimensions");}
 assert!(!w.is_visible().unwrap());
 assert!(command().arg("--tray").status().unwrap().success());
 assert!(!w.is_visible().unwrap());assert!(login.try_wait().unwrap().is_none());println!("PASS silent duplicate stayed hidden; login engine alive");
 let (signal,wake)=mpsc::channel();tauri::Listener::once(&w,"instance-wake",move |_|{let _=signal.send(());});
 assert!(command().status().unwrap().success());wake.recv_timeout(Duration::from_secs(6)).unwrap();
 assert!(w.is_visible().unwrap());assert!(!w.is_minimized().unwrap());
 println!("PASS original WebView restored; focused={:?}; invoking shared tray quit handler",w.is_focused());
 shell::quit(&w);
 // Keep the job and login pipes alive until Windows tears down this process.
 std::thread::park();
 });Ok(())}).run(context).unwrap();
}
