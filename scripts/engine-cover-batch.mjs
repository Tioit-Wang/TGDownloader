// These edits apply only to build-engine's disposable, revision-checked tree.
import {copyFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';

export default function injectCoverBatch(modify, build) {
  // The single-thread Tokio engine decodes nested Telegram AppConfig TL
  // objects on the main thread. MSVC's 1 MiB default overflows in debug builds.
  // Reserve address space for this binary only; Windows commits pages on use.
  writeFileSync(join(build,'build.rs'),`fn main() {
    if std::env::var("CARGO_CFG_TARGET_OS").as_deref() == Ok("windows") {
        if std::env::var("CARGO_CFG_TARGET_ENV").as_deref() == Ok("msvc") {
            println!("cargo:rustc-link-arg-bin=tdl-rust=/STACK:8388608");
        } else {
            println!("cargo:rustc-link-arg-bin=tdl-rust=-Wl,--stack,8388608");
        }
    }
}\n`,{flag:'wx'});
  for (const [dir, name] of [['user', 'cover_batch'], ['telegram', 'cover_gate']]) {
    copyFileSync(new URL(`../engine/${name}.rs`, import.meta.url), join(build, `src/${dir}/${name}.rs`));
  }
  modify('src/ipc/wire.rs', [['    "media_cover",', '    "media_cover",\n    "cover_batch_v1",']]);
  modify('src/ipc/mod.rs', [
    ['    CoverBatch { peer: String, ids: Vec<i32> },', '    CoverDialog { peer: String },\n    CoverBatch { peer: String, ids: Vec<i32> },'],
    ['            Query::CoverBatch { peer, ids } =>', '            Query::CoverDialog { peer } => user.cover_dialog(&peer).await?,\n            Query::CoverBatch { peer, ids } =>'],
    ['if let Err(reason)=self.user.pool.check_session() {\n                                    self.out.finish(id,Err(reason)).await?;', `if let Err(reason)=self.user.pool.check_session() {
                                    // Read-only local diagnostics must remain available on a
                                    // terminal flood. Do not turn other session failures into OK.
                                    self.out.finish(id,media_cover::stopped_status(reason, self.user.pool.report())).await?;`],
    ['enum Kind {\n    Read,', 'enum Kind {\n    Read,\n    BatchCover,'],
    ['            Command::Read(_) => (Kind::Read, 4),', `            Command::Read(Query::MediaCover { batch: Some(_), .. }) => (Kind::BatchCover, 8),
            Command::Read(_) => (Kind::Read, 4),`],
    ['Query::History { .. } | Query::Dialogs { .. }', 'Query::History { .. } | Query::Dialogs { .. } | Query::CoverBatch { .. }'],
    ['_=idle.tick()=>{', '_=idle.tick()=>{\n                        self.user.expire_cover_batches();'],
  ]);
  modify('src/user/mod.rs', [
    ['mod dto;', 'mod dto;\nmod cover_batch;'],
    ['    pub me: Dialog,', '    pub me: Dialog,\n    covers: RefCell<cover_batch::Batches>,'],
    ['            me,\n            avatar,', '            me,\n            covers: Default::default(),\n            avatar,'],
  ]);
  modify('src/telegram.rs', [
    ['pub mod cover;', 'pub mod cover;\npub(crate) mod cover_gate;'],
    // A failed thumbnail reference must never re-resolve to a file body or
    // trigger one control RPC for every stale batch slot.
    ['    async fn refresh(&self, generation: u32) -> Result<()> {', `    async fn refresh(&self, generation: u32) -> Result<()> {
        if self.identity.ends_with("#cover") { return Err("file_reference"); }`],
  ]);
  modify('src/connections.rs', [
    ['pub struct FilePool {', 'pub struct FilePool {\n    pub(crate) covers: crate::telegram::cover_gate::Gate,'],
    ['            desktop: desktop::AccessState::default(),', '            covers: Default::default(),\n            desktop: desktop::AccessState::default(),'],
    ['        let mut report = serde_json::json!(s.stats);', '        let mut report = serde_json::json!(s.stats);\n        self.covers.report(&mut report);'],
  ]);
  // Acquire before taking a transport lease. Re-evaluate the actual destination
  // on each attempt, including FILE_MIGRATE and CDN redirects. Other jobs have
  // no claim on these permits and keep the upstream transport limits.
  modify('crates/desktop-download/src/file.rs', [
    ['pub trait Host {', `pub trait Host {
    async fn cover_permit(&self, _dc: i32) -> Result<Option<tokio::sync::OwnedSemaphorePermit>> { Ok(None) }`],
    ['                let mut lease = hub', `                let route = v.cdn.as_ref().map_or(&v.source, |c| &c.plan);
                let _cover = self.host.cover_permit(route.route.zone.id()).await?;
                let mut lease = hub`],
  ]);
  modify('src/telegram/desktop.rs', [
    ["impl desktop::Host for Source<'_> {", `impl desktop::Host for Source<'_> {
    async fn cover_permit(&self, dc: i32) -> desktop::Result<Option<tokio::sync::OwnedSemaphorePermit>> {
        if !self.identity.ends_with("#cover") { return Ok(None); }
        self.pool.covers.acquire(self.client, self.pool, dc).await.map(Some).map_err(desktop::Error::Host)
    }`],
  ]);
}
