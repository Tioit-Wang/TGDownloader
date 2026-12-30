// Offline contract fixture. Read the pinned checkout, write only to scratch.
import {execFileSync} from 'node:child_process';
import {cpSync,mkdirSync,readFileSync,writeFileSync} from 'node:fs';
import {join} from 'node:path';
import assert from 'node:assert/strict';
import injectPlayback from './engine-playback.mjs';
const scratch=process.env.PI_SCRATCH_DIR;
const upstream=process.argv[2]??join(scratch,'t3f-source');
const dir=join(scratch,'t3c-transfer-fixture');
const src=join(dir,'src');
const read=file=>readFileSync(file,'utf8').replaceAll('\r\n','\n');
const put=(file,data)=>writeFileSync(join(dir,file),data);
mkdirSync(src,{recursive:true});
const files=new Map();
function modify(path,changes){
  let text=files.get(path)??read(join(upstream,path));
  for(const [anchor,replacement] of changes){
    assert.equal(text.split(anchor).length,2,anchor);
    text=text.replace(anchor,replacement);
  }
  files.set(path,text);
}
// Reproduce only the prerequisite Pace anchors, not the network build.
modify('src/ipc/wire.rs',[['    "download",','    "byte_pacing_v1",\n    "download",']]);
modify('src/ipc/engine.rs',[['    pub fn report(', '    pub async fn admit(&self, bytes: usize) { self.1.admit(bytes).await; }\n    pub fn report(']]);
injectPlayback(modify);
const mod=files.get('src/ipc/mod.rs');
const wire=files.get('src/ipc/wire.rs');
assert.ok(mod.includes('self.backend.set_playback_cap(bytes_per_second);'));
assert.ok(files.get('src/ipc/engine.rs').includes('self.1.set_playback_cap(cap);'));
const command=mod.slice(mod.indexOf('#[derive(Deserialize)]\n#[serde(\n    tag = "op"'),mod.indexOf('    Read(Query),'));
const contract=mod.slice(mod.indexOf('#[test]\nfn playback_cap_wire_contract'),mod.indexOf("impl Service<'_>"));
assert.ok(contract && command);
put('Cargo.toml',`[package]
name="transfer-fixture"
version="0.0.1"
edition="2024"
[dependencies]
serde={version="1",features=["derive"]}
serde_json="1"
getrandom="0.4"
tempfile="3"
libc="0.2"
tokio={version="=1.55.0",features=["macros","sync","time","test-util","rt"]}
${read('src-tauri/Cargo.toml').match(/^windows-sys = .*$/m)[0]}
`);
for(const path of ['ipc.rs','ipc','links/download/multiplex.rs'])cpSync('src-tauri/src/'+path,join(src,path),{recursive:true});
const pace=read('engine/pace.rs').split('    #[test]\n    fn pace_cli_bounds')[0];
put('src/pace.rs',pace+'}\n');
put('src/lib.rs',`#![allow(dead_code,unused_imports)]
mod ipc;
mod pace;
use serde::Deserialize;
use serde_json::{Value,json};
use ipc::{Kind,Worker};
use std::time::{Instant,Duration};
mod wire { ${wire.match(/pub const CAPS:[\s\S]*?\n\];/)[0]} }
${command}}
${contract}
#[tokio::test(start_paused=true)]
async fn playback_never_raises_user_limit(){
 let p=pace::Pace::new(100_000);
 for cap in [131072,1048576,0] {
  p.set_playback_cap(cap);
  let now=tokio::time::Instant::now();
  p.admit(100_000).await;
  assert_eq!(now.elapsed(),Duration::from_secs(1));
  assert_eq!(p.bytes_per_second,100_000);
 }
}
// No desktop, account or database in this fixture. Unused entry points panic.
mod profile {
 pub struct Profile;
 impl Profile {
  pub fn worker(&self,_:&std::path::Path,_:std::net::SocketAddr)->std::io::Result<std::process::Child>{panic!()}
  pub fn acquire(_:&std::path::Path,_:std::num::NonZeroU64)->Result<Self,()>{panic!()}
 }
}
mod workspace {
 pub const EXPIRED:&str="expired";
 pub fn expired(code:&str)->bool{code=="unauthorized"}
 pub fn groups(_:&mut super::Worker)->Result<Vec<super::Value>,()>{panic!()}
}
mod storage {
 pub mod speed {pub const MAX_FILES:usize=4;}
 pub mod volume {pub const LOW:&str="low";pub const UNKNOWN:&str="unknown";}
 pub mod playback {pub fn download_cap()->usize{0}}
}
mod disk {pub fn pause(e:&str)->bool{matches!(e,"low"|"unknown")}}
type Result<T>=std::result::Result<T,&'static str>;
const NETWORK:&str="network";
const PLATFORM_WAIT:&str="wait";
fn transient(_: &str)->bool{false}
fn ipc_failure(_:ipc::Failure)->&'static str{NETWORK}
fn query(w:&mut Worker,req:Value)->Result<Value>{
 let id=w.send(req,Duration::from_secs(5)).map_err(ipc_failure)?;
 let e=w.receive().map_err(ipc_failure)?;
 assert_eq!(id,e.id);
 if e.kind==Kind::Result {Ok(e.data)} else {Err(workspace::EXPIRED)}
}
#[path="links/download/multiplex.rs"] mod multiplex;
`);
execFileSync('cargo',['test','--offline','--lib','--','--nocapture','--skip','group_pages_validate_snapshot','--skip','multiplex_reversed_terminals_and_progress'],{cwd:dir,stdio:'inherit',env:{...process.env,CARGO_TARGET_DIR:join(dir,'target'),TEMP:dir,TMP:dir}});
