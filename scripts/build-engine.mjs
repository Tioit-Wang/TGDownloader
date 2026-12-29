// Build a disposable copy, leaving both pinned upstream worktrees untouched.
import {execFileSync} from 'node:child_process';
import {mkdtempSync,readFileSync,writeFileSync,copyFileSync,mkdirSync,rmSync} from 'node:fs';
import {join,resolve} from 'node:path';
import {tmpdir} from 'node:os';
import assert from 'node:assert/strict';
const work=mkdtempSync(join(tmpdir(),'tgd-engine-'));
const args=process.argv.slice(2);
const release=args.includes('--release');
const paths=args.filter(arg=>arg!=='--release');
assert(paths.length<=1 && !paths.some(p=>p.startsWith('-')), 'Usage: node scripts/build-engine.mjs [upstream] [--release]');
const source=paths.length?resolve(paths[0]):join(work,'source');
const dest=resolve(process.env.ENGINE_TARGET_DIR||'target/engine');
const run=(cwd,command,...args)=>execFileSync(command,args,{cwd,stdio:'inherit'});
function checkout(dir,commit,relative){
  const git=(...args)=>execFileSync('git',['--no-optional-locks',...args],{cwd:dir,encoding:'utf8'}).trim();
  assert.equal(git('rev-parse','HEAD'),commit);
  assert.equal(git('status','--porcelain'),'');
  const archive=join(work,'tree.tar');
  execFileSync('git',['archive','--format=tar','-o',archive,commit],{cwd:dir});
  const output=join(work,'build',relative);
  mkdirSync(output,{recursive:true});
  run(output,'tar','-xf',relative?'../../../tree.tar':'../tree.tar');
}
function modify(path,changes){
  const file=join(work,'build',path);
  let text=readFileSync(file,'utf8').replaceAll('\r\n','\n');
  for(const [anchor,replacement] of changes){
    assert.equal(text.split(anchor).length,2,anchor);
    text=text.replace(anchor,replacement);
  }
  writeFileSync(file,text);
}
try {
  if(!paths.length){
    run(work,'git','clone','--branch','v0.7.0','--depth','1','https://github.com/tangyoha/tmd-grammers.git',source);
    run(source,'git','submodule','update','--init','--depth','1');
  }
  checkout(source,'3af9f4113ddbdf36b68f7b5b08ba999a089813c5','');
  checkout(join(source,'third_party/grammers'),'52cb7034be37b3f346738eb0bba898f901372ad9','third_party/grammers');
  const build=join(work,'build');
  // Keep the checkpoint alive with the verifier's returned file. When the
  // awaiting future is cancelled, Tokio may drop the result after the closure
  // exits. Drop the file first so drain_output cannot wake a retry too early.
  modify('src/transfer.rs', [
    ['            check(digest)?;\n            Ok((file, Some(digest), start.elapsed()))',
     '            check(digest)?;\n            Ok((file, Some(digest), start.elapsed(), checkpoint_guard))'],
    ['        .map_err(|_| "read_result")??\n    } else {\n        (file, None, Duration::ZERO)',
     '        .map_err(|_| "read_result")?\n        .map(|(file, digest, elapsed, _guard)| (file, digest, elapsed))?\n    } else {\n        (file, None, Duration::ZERO)'],
  ]);
  copyFileSync(new URL('../engine/dialogs.rs',import.meta.url),join(build,'src/user/dialogs.rs'));
  copyFileSync(new URL('../engine/pace.rs',import.meta.url),join(build,'src/ipc/pace.rs'));
  copyFileSync(new URL('../engine/poster.rs',import.meta.url),join(build,'src/user/poster.rs'));
  copyFileSync(new URL('../engine/telegram_video.rs',import.meta.url),join(build,'src/telegram/video.rs'));
  copyFileSync(new URL('../engine/video_part.rs',import.meta.url),join(build,'src/ipc/video_part.rs'));
  copyFileSync(new URL('../engine/sparse.rs',import.meta.url),join(build,'src/ipc/sparse.rs'));
  copyFileSync(new URL('../engine/selection.rs',import.meta.url),join(build,'src/telegram/selection.rs'));
  copyFileSync(new URL('../engine/cover.rs',import.meta.url),join(build,'src/telegram/cover.rs'));
  copyFileSync(new URL('../engine/media_cover.rs',import.meta.url),join(build,'src/ipc/media_cover.rs'));
  modify('src/ipc/media_cover.rs', [['service.backend.admit(len).await;', 'service.backend.admit_preview(len).await;']]);
  modify('src/main.rs',[['    connections: usize,','    connections: usize,\n    bytes_per_second: usize,']]);
  modify('src/cli.rs',[
    ['let mut connections = None;', 'let mut connections = None;\n    let mut byte_rate = None;'],
    ['Some("--max-rps") if rate.is_none() => {',`Some("--bytes-per-second") if byte_rate.is_none() => {
                let value = iter.next();
                byte_rate = Some(match value.and_then(|s| s.to_str()) {
                    Some("0") => 0,
                    _ => number(value).filter(|n| (100_000..=100_000_000).contains(n)).ok_or("invalid_byte_rate")?,
                });
            }
            Some("--max-rps") if rate.is_none() => {`],
    ['desktop_rate: rate.map', 'bytes_per_second: byte_rate.unwrap_or(10_000_000),\n            desktop_rate: rate.map']]);
  modify('src/ipc/mod.rs',[['mod download;', 'mod download;\nmod pace;']]);
  modify('src/ipc/wire.rs', [['    "download",','    "byte_pacing_v1",\n    "byte_pacing_unlimited_v1",\n    "download",']]);
  modify('src/ipc/engine.rs',[
    ['struct Backend(desktop::Engine);','struct Backend(desktop::Engine, super::pace::Pace);'],
    ['pool.desktop_engine(workers, req.desktop_rate).map(Self)', 'Ok(Self(pool.desktop_engine(workers, req.desktop_rate)?, super::pace::Pace::new(req.bytes_per_second)))'],
    ['    pub fn report(&self, status: &mut Value, block: usize) {',`    pub async fn admit(&self, bytes: usize) { self.1.admit(bytes).await; }
    pub async fn admit_preview(&self, bytes: usize) { self.1.admit_preview(bytes).await; }
    pub fn report(&self, status: &mut Value, block: usize) {
        status["bytes_per_second"] = json!(self.1.bytes_per_second);`]]);
  modify('src/ipc/download.rs', [
    ['        let workers = input.workers(part_size);', `        // Only after live resolution, source identity checks and backend authorization.
        let sparse = super::sparse::Media::new(user.id, &item.peer, item.message_id, &item.media_id, item.size);
        let workers = input.workers(part_size);`],
    ['|offset, len| input.read(offset, len),',`|offset, len| {
                let reader = &input;
                async move {
                    let remote = |at, count| async move {
                        self.backend.admit(count).await;
                        reader.read(at, count).await
                    };
                    let Some(media) = sparse else { return remote(offset, len).await; };
                    let parts = media.lookup(&self.preview_dir, offset, len).await;
                    self.user.pool.check_session()?;
                    super::sparse::assemble(parts, offset, len, remote).await
                }
            },`]]);
  modify('src/ipc/download.rs', [
    ['telegram::Source::from_peer(user.client, pool, d.reference, item.message_id).await?', 'telegram::Source::for_media(user.client, pool, d.reference, item.message_id, &item.media_id, item.size).await?'],
    [`        if d.chat.id != item.peer {\n            return Err("wrong_peer");\n        }`, `        if d.chat.id != item.peer {\n            return Err("wrong_peer");\n        }\n        if d.chat.protected {\n            return Err("content_protected");\n        }`]]);
  // Decode only the inline thumbnail already returned by get_me. No extra RPC or cache.
  writeFileSync(join(build,'third_party/grammers/grammers-client/src/media/photo_sizes.rs'),`
impl PhotoSize {
    pub fn desktop_avatar(bytes: &[u8]) -> Option<Vec<u8>> {
        if !(4..=8192).contains(&bytes.len()) || bytes[0]!=1 || bytes[1]==0 || bytes[2]==0 {return None;}
        Some(StrippedSize {photo_type:"i".into(), bytes:bytes.to_vec()}.data())
    }
}
`,{flag:'a'});
  modify('src/user/mod.rs',[
    ['    pub me: Dialog,', '    pub me: Dialog,\n    pub avatar: Option<Vec<u8>>,'],
    ['        let me = Self::dialog(&Peer::User(me)).await?;', `        let avatar = me.photo().and_then(|p|p.stripped_thumb.as_deref()).and_then(grammers_client::media::PhotoSize::desktop_avatar);
        let me = Self::dialog(&Peer::User(me)).await?;`],
    ['            me,\n            id,','            me,\n            avatar,\n            id,'],
    ['mod history;', `mod dialogs;
mod history;
mod poster;`],
    ['    scan: Mutex<Option<Instant>>,','    dialogs: Mutex<dialogs::Snapshot>,\n    scan: Mutex<Option<Instant>>,'],
    ['            scan: Mutex::new(None),','            dialogs: Mutex::new(Default::default()),\n            scan: Mutex::new(None),']]);
  modify('src/login.rs',[
    ['        save_new(path, &account)','        save_new(path, &account)?;\n        Ok::<_, &\'static str>((account.user_id, crate::ipc::wire::binding(account.user_id, account.api_id)))'],
    ['Ok(json!({"ok":true,"event":"saved"}))','let (user, binding) = saved?;\n    Ok(json!({"ok":true,"event":"saved","user":user.to_string(),"binding":binding}))']]);
  modify('src/ipc/mod.rs', [['mod wire;', 'pub(crate) mod wire;']]);
  modify('src/ipc/wire.rs', [['fn binding(id:', 'pub(crate) fn binding(id:']]);
  modify('src/ipc/wire.rs',[['    "identity",','    "dialogs",\n    "identity",']]);
  modify('src/ipc/mod.rs',[
    ['enum Query {', `enum Query {
    Dialogs { cursor: Option<String>, limit: usize },
    VideoPart { peer: String, message_id: i32, media_id: String, size: u64, offset: u64 },
    MediaCover { peer: String, message_id: i32, media_id: String, size: u64 },`],
    ['Query::Identity => json!(user.me.chat),',`Query::Identity => {
                use base64::Engine;
                let mut me = json!(user.me.chat);
                me["avatar"] = json!(user.avatar.as_ref().map(|v|base64::engine::general_purpose::STANDARD.encode(v)));
                me
            },
            Query::Dialogs { cursor, limit } => user.dialogs(cursor.as_deref(), limit).await?,`]]);
  modify('src/user/dto.rs', [
    [`    pub media: Option<Media>,\n}`, `    pub media: Option<Media>,\n    #[serde(skip_serializing_if = "Option::is_none")]\n    pub poster: Option<String>,\n}`],
    [`            media: None,\n        };`, `            media: None,\n            poster: None,\n        };`],
    [`    pub title: Option<String>,\n    pub performer: Option<String>,\n}`, `    pub title: Option<String>,\n    pub performer: Option<String>,\n    #[serde(skip)]\n    pub source_kind: &'static str,\n    pub variants: Vec<crate::telegram::selection::Variant>,\n}`],
    [`                    title: None,\n                    performer: None,\n                })`, `                    title: None,\n                    performer: None,\n                    source_kind: "photo",\n                    variants: crate::telegram::selection::variants(raw),\n                })`],
    [`                    title: None,\n                    performer: None,\n                };`, `                    title: None,\n                    performer: None,\n                    source_kind: "document",\n                    variants: crate::telegram::selection::variants(raw),\n                };`],
    [`                if let Some(kind) = special {\n                    info.kind = kind;\n                }\n                Some(info)`, `                if let Some(kind) = special {\n                    info.kind = kind;\n                }\n                info.source_kind = info.kind;\n                info.kind = crate::telegram::selection::kind(info.kind, &info.mime);\n                Some(info)`],
    [`            if let Some(raw) = m.media.as_ref() {\n                result.media = Media::from_tl(raw);\n                result.unsupported = result\n                    .media\n                    .as_ref()\n                    .is_none_or(|m| matches!(m.kind, "animation" | "sticker"))\n                    && !matches!(raw, e::MessageMedia::Empty | e::MessageMedia::WebPage(_));\n            }`, `            if let Some(raw) = m.media.as_ref() {\n                result.media = Media::from_tl(raw);\n                result.unsupported = (result.media.is_none()\n                    || crate::telegram::selection::unsupported(raw))\n                    && !matches!(raw, e::MessageMedia::Empty | e::MessageMedia::WebPage(_));\n            }\n            if !result.protected && m.ttl_period.is_none() {\n                result.poster = super::poster::poster(m.media.as_ref());\n            }`],
  ]);
  modify('src/user/delivery.rs', [
    ['if !dest.permissions.media.contains(&meta.kind) {', 'if !dest.permissions.media.contains(&meta.source_kind) {'],
    ['let kind = album_kind(info.as_ref().ok_or("invalid_album")?.kind)?;', 'let kind = album_kind(info.as_ref().ok_or("invalid_album")?.source_kind)?;']]);
  modify('src/user/delivery/upload.rs', [['force_file: media.kind == "document",', 'force_file: media.source_kind == "document",']]);
  modify('src/telegram.rs', [
    ['mod desktop;', `mod desktop;\npub mod cover;\npub mod selection;\npub mod video;`],
    [`use grammers_client::{\n    Client, InvocationError,\n    media::{Downloadable, Media},\n    tl,\n};`, `use grammers_client::{Client, InvocationError, tl};`],
    [`async fn resolve(\n    client: &Client,\n    pool: &FilePool,\n    peer: PeerRef,\n    message_id: i32,\n) -> Result<(String, u64, Reference)> {`, `async fn resolve(\n    client: &Client,\n    pool: &FilePool,\n    peer: PeerRef,\n    message_id: i32,\n    want: Option<(&str, u64)>,\n) -> Result<(String, u64, Reference)> {`],
    [`    let media = message.media().ok_or("no_media")?;\n    let size = media.size().filter(|n| *n > 0).ok_or("unknown_size")? as u64;\n    let id = match &media {\n        Media::Photo(p) => format!("photo:{}", p.id()),\n        Media::Document(d) => format!("document:{}", d.id()),\n        Media::Sticker(s) => format!("document:{}", s.document.id()),\n        _ => return Err("unsupported_media"),\n    };\n    Ok((\n        id,\n        size,\n        Reference {\n            location: media.to_raw_input_location().ok_or("no_location")?,\n            dc: media.dc_id().ok_or("no_dc")?,\n            revision: 0,\n        },\n    ))`, `    let tl::enums::Message::Message(raw) = &message.raw else {\n        return Err("unsupported_media");\n    };\n    if raw.noforwards || raw.ttl_period.is_some() {\n        return Err("content_protected");\n    }\n    let media = raw.media.as_ref().ok_or("no_media")?;\n    let selected = selection::resolve(media, want)?;\n    Ok((\n        selected.identity,\n        selected.size,\n        Reference {\n            location: selected.location,\n            dc: selected.dc,\n            revision: 0,\n        },\n    ))`],
    [`    pub async fn from_peer(\n        client: &'a Client,\n        pool: &'a FilePool,\n        peer: PeerRef,\n        message_id: i32,\n    ) -> Result<Self> {\n        let resolved = pool\n            .control_timeout(\n                Duration::from_secs(60),\n                resolve(client, pool, peer, message_id),\n            )\n            .await\n            .map_err(|e| e.stage("resolve_timeout"))??;\n        Ok(Self::build(client, pool, peer, message_id, resolved))\n    }`, `    pub async fn from_peer(\n        client: &'a Client,\n        pool: &'a FilePool,\n        peer: PeerRef,\n        message_id: i32,\n    ) -> Result<Self> {\n        Self::lookup(client, pool, peer, message_id, None).await\n    }\n\n    pub async fn for_media(\n        client: &'a Client,\n        pool: &'a FilePool,\n        peer: PeerRef,\n        message_id: i32,\n        media_id: &str,\n        size: u64,\n    ) -> Result<Self> {\n        Self::lookup(client, pool, peer, message_id, Some((media_id, size))).await\n    }\n\n    async fn lookup(\n        client: &'a Client,\n        pool: &'a FilePool,\n        peer: PeerRef,\n        message_id: i32,\n        want: Option<(&str, u64)>,\n    ) -> Result<Self> {\n        let resolved = pool\n            .control_timeout(\n                Duration::from_secs(60),\n                resolve(client, pool, peer, message_id, want),\n            )\n            .await\n            .map_err(|e| e.stage("resolve_timeout"))??;\n        Ok(Self::build(client, pool, peer, message_id, resolved))\n    }`],
    [`    async fn refresh(&self, generation: u32) -> Result<()> {\n        self.refresh_with(\n            generation,\n            resolve(self.client, self.pool, self.peer, self.message_id),\n        )\n        .await\n    }`, `    async fn refresh(&self, generation: u32) -> Result<()> {\n        let want = (self.identity.clone(), self.size);\n        self.refresh_with(\n            generation,\n            resolve(\n                self.client,\n                self.pool,\n                self.peer,\n                self.message_id,\n                Some((&want.0, want.1)),\n            ),\n        )\n        .await\n    }`],
  ]);
  modify('src/ipc/mod.rs', [
    ['mod download;', 'mod download;\nmod sparse;'],
    ['    root: paths::Root,', '    root: paths::Root,\n    preview_dir: std::path::PathBuf,'],
    ['        root: setup.root,', '        root: setup.root,\n        preview_dir: req.workdir.clone(),'],
    ['    cleanup_pending: std::cell::Cell<u64>,', `    cleanup_pending: std::cell::Cell<u64>,\n    video: tokio::sync::Mutex<Option<video_part::Cached<'a>>>,`],
    ['        cleanup_pending: Default::default(),', `        cleanup_pending: Default::default(),\n        video: Default::default(),`],
    ['mod engine;', `mod engine;\nmod media_cover;\nmod video_part;`]]);
  modify('src/ipc/mod.rs', [
    ['async fn read(&self, query: Query) -> Result<Value> {', 'async fn read(&self, id: u64, query: Query) -> Result<Value> {'],
    ['result=self.read(q)=>result,', 'result=self.read(id, q)=>result,'],
    [`            Query::Dialogs { cursor, limit } => user.dialogs(cursor.as_deref(), limit).await?,`, `            Query::Dialogs { cursor, limit } => user.dialogs(cursor.as_deref(), limit).await?,\n            Query::VideoPart { peer, message_id, media_id, size, offset } => {\n                video_part::read(self, id, &peer, message_id, &media_id, size, offset).await?\n            }\n            Query::MediaCover { peer, message_id, media_id, size } => {\n                media_cover::read(self, id, &peer, message_id, &media_id, size).await?\n            }`],
  ]);
  modify('src/ipc/wire.rs', [['    "cleanup",', `    "cleanup",\n    "video_part",\n    "media_cover",`]]);
  writeFileSync(join(build,'src/ipc/mod.rs'),`\n#[test]
fn preview_and_metadata_fit_alongside_four_downloads() {
    let mut activity = Activity { schedule: crate::cli::Schedule::Priority, workers: Some(4), ..Default::default() };
    let download: Command = serde_json::from_value(json!({"op":"download","args":{"peer":"-1","message_id":1,"media_id":"photo:1","size":12,"path":"1.jpg"}})).unwrap();
    let mut pending = Vec::new();
    for id in 1..=4 { pending.push(activity.admit(id, &download).unwrap()); }
    assert!(activity.admit(5, &download).is_none());
    let video = Command::Read(Query::VideoPart {peer:"-1".into(), message_id:1, media_id:"document:7".into(), size:12, offset:0});
    pending.push(activity.admit(6, &video).unwrap());
    pending.push(activity.admit(7, &Command::Read(Query::Identity)).unwrap());
    assert_eq!(activity.status()["active_downloads"], 4);
}\n`,{flag:'a'});
  writeFileSync(join(build,'src/ipc/mod.rs'),`\n#[test]
fn desktop_command_contract() {
    use grammers_client::media::PhotoSize;
    assert!(wire::CAPS.contains(&"byte_pacing_v1"));
    assert!(wire::CAPS.contains(&"byte_pacing_unlimited_v1"));
    for bad in [&[][..], &[1,0,1,0], &[2,8,8,1], &[1;8193]] {assert!(PhotoSize::desktop_avatar(bad).is_none());}
    let jpeg = PhotoSize::desktop_avatar(&[1,8,8,1]).unwrap();
    assert!(jpeg.starts_with(&[255,216]) && jpeg.ends_with(&[255,217]));
    for value in [json!({"op":"status"}), json!({"op":"cancel","args":{"target":1}}),
        json!({"op":"read","args":{"method":"dialogs","cursor":null,"limit":50}}),
        json!({"op":"read","args":{"method":"video_part","peer":"-1","message_id":1,"media_id":"document:7","size":12,"offset":0}}),
        json!({"op":"read","args":{"method":"media_cover","peer":"-1","message_id":1,"media_id":"photo:7","size":12}}),
        json!({"op":"download","args":{"peer":"-1","message_id":1,"media_id":"photo:1","size":12,"path":"1.jpg"}})] {
        serde_json::from_value::<Command>(value).unwrap();
    }
    let doc = |id: i64, size: i64, w: i32, h: i32| grammers_client::tl::types::Document {
        id, access_hash: 1, file_reference: vec![1], date: 1_700_000_000,
        mime_type: "video/mp4".into(), size, thumbs: None, video_thumbs: None, dc_id: 2,
        attributes: vec![grammers_client::tl::enums::DocumentAttribute::Video(grammers_client::tl::types::DocumentAttributeVideo {
            round_message: false, supports_streaming: true, nosound: false, duration: 12.0, w, h,
            preload_prefix_size: None, video_start_ts: None, video_codec: Some("h264".into()),
        })],
    };
    let raw = |nopremium: bool| grammers_client::tl::enums::MessageMedia::Document(grammers_client::tl::types::MessageMediaDocument {
        nopremium, spoiler: false, video: true, round: false, voice: false,
        document: Some(grammers_client::tl::enums::Document::Document(doc(10, 900, 1920, 1080))),
        alt_documents: Some(vec![grammers_client::tl::enums::Document::Document(doc(11, 500, 1280, 720))]),
        video_cover: None, video_timestamp: None, ttl_seconds: None,
    });
    let media = tdl_rust::user::Media::from_tl(&raw(false)).unwrap();
    let v = serde_json::to_value(&media).unwrap();
    assert_eq!(v["kind"], "video");
    assert_eq!(v["date"], 1_700_000_000);
    assert_eq!(v["duration"], 12);
    assert_eq!(v["width"], 1920);
    assert_eq!(v["height"], 1080);
    assert_eq!(v["variants"][0]["media_id"], "document:10");
    assert_eq!(v["variants"][0]["codec"], "h264");
    assert_eq!(v["variants"][1]["media_id"], "document:11");
    assert_eq!(v["variants"][1]["size"], 500);
    assert_eq!(v["variants"][1]["width"], 1280);
    assert_eq!(v["variants"][1]["height"], 720);
    assert_eq!(v["variants"][1]["mime"], "video/mp4");
    assert!(v.get("source_kind").is_none());
    let off = tdl_rust::user::Media::from_tl(&raw(true)).unwrap();
    assert_eq!(serde_json::to_value(&off).unwrap()["variants"].as_array().unwrap().len(), 1);
    assert!(serde_json::from_value::<Command>(json!({"method":"status"})).is_err());
}\n`,{flag:'a'});
  mkdirSync(dest,{recursive:true});
  process.env.CARGO_TARGET_DIR=dest;
  run(build,'cargo','test','--locked');
  run(build,'cargo','build','--locked',...(release?['--release']:[]));
  const binary=join(dest,release?'release':'debug',process.platform==='win32'?'tdl-rust.exe':'tdl-rust');
  if(release && process.platform!=='win32'){
    // Tauri strips the host triple when it installs an externalBin sidecar.
    const host=execFileSync('rustc',['-vV'],{encoding:'utf8'}).match(/^host: (\S+)/m)[1];
    copyFileSync(binary,`${binary}-${host}`);
  }
  console.log(binary);
} finally {rmSync(work,{recursive:true,force:true});}
