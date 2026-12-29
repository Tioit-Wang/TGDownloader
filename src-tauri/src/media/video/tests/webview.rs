use super::*;
use std::sync::{
    Arc,
    atomic::{AtomicBool, Ordering},
};
use tauri::Manager;

#[tauri::command]
fn seed(app: tauri::AppHandle, bytes: Vec<u8>) {
    assert!((128..32768).contains(&bytes.len()));
    let (db, root) = app.state::<(Store, String)>().inner();
    let file = Path::new(root).join("clip.webm");
    std::fs::write(&file, &bytes).unwrap();
    db.enqueue(1,root.clone(),vec![json!({"peer":"-7","message_id":1,"media_id":"video:4","size":bytes.len(),"path":"clip.webm"})]).unwrap();
    let job = db.claim_next(1, root.clone()).unwrap().unwrap();
    assert!(db.complete_job(job,json!({"file":file.canonicalize().unwrap(),"bytes":bytes.len(),"sha256":Sha256::digest(&bytes).iter().map(|b|format!("{b:02x}")).collect::<String>(),"reused":0,"ms":1})).unwrap());
    println!(
        "WebView2 generated VP8 WebM {} bytes; temporary receipt committed",
        bytes.len()
    );
}
#[tauri::command]
fn report(app: tauri::AppHandle, result: String) {
    println!("WebView2: {result}");
    app.state::<Arc<AtomicBool>>()
        .store(result.starts_with("PASS "), Ordering::SeqCst);
    app.exit(0);
}
#[test]
#[ignore = "requires built frontend and Windows WebView2; run separately"]
fn playback() {
    let temp = tempfile::tempdir().unwrap();
    let root = temp.path().to_str().unwrap().to_owned();
    let db = Store::open(&temp.path().join("db")).unwrap();
    db.register(1, "a".repeat(64)).unwrap();
    let mut context = tauri::generate_context!();
    context.config_mut().identifier = "app.tgdownloader.videotest".into();
    context.config_mut().app.windows[0].visible = true;
    let passed = Arc::new(AtomicBool::new(false));
    let fixture = include_str!("../../../../../scripts/check-video.mjs");
    let script = format!(
        "(async()=>{{ {} {}",
        &fixture[fixture.find("const canvas=document").unwrap()
            ..fixture.find("const urls=[null").unwrap()],
        r#"
      const invoke=window.__TAURI_INTERNALS__.invoke;
      await invoke('seed',{bytes:Array.from(new Uint8Array(await chunks[0].arrayBuffer()))});
      const v=document.createElement('video');v.crossOrigin='anonymous';v.muted=true;
      document.body.append(v);
      const event=name=>new Promise((resolve,reject)=>{
        v.addEventListener(name,resolve,{once:true});v.onerror=()=>reject(Error('media '+v.error?.code));
      });
      const first=new Promise(resolve=>v.requestVideoFrameCallback((_,meta)=>resolve(meta.mediaTime)));
      const loaded=event('loadeddata');v.src=window.__TAURI_INTERNALS__.convertFileSrc('1','tgdvideo');await loaded;
      const time=await first;
      const cover=document.createElement('canvas'), out=cover.getContext('2d');
      out.drawImage(v,0,0);const pixel=out.getImageData(20,20,1,1).data;
      if(time!==0||v.videoWidth!==300||v.videoHeight!==150||pixel[0]<200||pixel[2]>50||!cover.toDataURL('image/jpeg').startsWith('data:image/jpeg'))throw Error('cover '+time+' '+pixel);
      const sought=event('seeked');v.currentTime=0.5;await sought;
      const ended=event('ended');await v.play();await ended;
      if(v.currentTime<0.9)throw Error('ended early');
      await invoke('report',{result:'PASS 300x150 JPEG cover pixel '+pixel+', seek 0.5, ended '+v.currentTime});
    })().catch(e=>window.__TAURI_INTERNALS__.invoke('report',{result:String(e)}));"#
    );
    tauri::Builder::default()
        .any_thread()
        .manage((db, root))
        .manage(passed.clone())
        .invoke_handler(tauri::generate_handler![seed, report])
        .register_uri_scheme_protocol("tgdvideo", |ctx, req| {
            let Some((id, origin)) = access(&req, ctx.webview_label() == "main") else {
                println!("access rejected");
                return reject(403);
            };
            let (db, root) = ctx.app_handle().state::<(Store, String)>().inner();
            let reply =
                stream(db, 1, root.clone(), id, origin, &req).unwrap_or_else(|| reject(404));
            println!("tgdvideo {} {}", req.method(), reply.status());
            reply
        })
        .setup(|app| {
            let handle = app.handle().clone();
            std::thread::spawn(move || {
                std::thread::sleep(std::time::Duration::from_secs(20));
                handle.exit(1);
            });
            Ok(())
        })
        .on_page_load(move |w, p| {
            if matches!(p.event(), tauri::webview::PageLoadEvent::Finished) {
                w.eval(&script).unwrap();
            }
        })
        .build(context)
        .unwrap()
        .run_return(|_, _| {});
    assert!(passed.load(Ordering::SeqCst));
}
