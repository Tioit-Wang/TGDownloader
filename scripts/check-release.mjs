import assert from 'node:assert/strict';
import {spawnSync,execFileSync} from 'node:child_process';
import {writeFileSync} from 'node:fs';
execFileSync(process.execPath,['scripts/notices.mjs',process.argv[2],'--check'],{stdio:'inherit'});
import {randomBytes,createHash} from 'node:crypto';
import {readFileSync,mkdirSync,mkdtempSync,rmSync} from 'node:fs';
import {resolve,join} from 'node:path';
import {tmpdir} from 'node:os';
const source=resolve(process.argv[2]);
const dir=resolve('target/release');
const engine=join(dir,'tdl-rust.exe');
const text=p=>readFileSync(p,'utf8').replaceAll('\r\n','\n');
const nsi=text(join(dir,'nsis/x64/installer.nsi'));
for(const name of ['tg-downloader.exe','tdl-rust.exe']){
 const buf=readFileSync(join(dir,name));
 const offset=buf.readUInt32LE(60);
 assert.equal(buf.readUInt32LE(offset),0x4550);
 assert.equal(buf.readUInt16LE(offset+4),0x8664);
 console.log('PASS AMD64',name,createHash('sha256').update(buf).digest('hex'));
}
assert.ok(readFileSync(engine).equals(readFileSync('target/engine/release/tdl-rust.exe')));
for(const file of ['LICENSE','LICENSE-MIT','LICENSE-APACHE']){
 const local=join('licenses/tmd-grammers',file);
 assert.equal(text(local),text(join(source,file==='LICENSE'?'':'third_party/grammers',file)));
 assert.equal(text(local),text(join(dir,local)));
 assert.ok(nsi.includes('/oname='+local.replaceAll('/','\\')+'"'));
}
assert.equal(text('docs/FIRST-RUN.md'),text(join(dir,'FIRST-RUN.md')));
for(const file of ['tdl-rust.exe','FIRST-RUN.md'])assert.ok(nsi.includes('/oname='+file+'"'));
console.log('PASS staged release engine, upstream licenses and guide match NSIS inputs');
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'release-test-'));
try{
 const profile=join(work,'tmd-runtime-check'),root=join(work,'media');mkdirSync(profile);mkdirSync(root);
 for(const [v,expected] of [[2,'created'],[2,'reused'],[1,'protocol_version']]){
  const epoch=randomBytes(16).toString('hex');
  const hello={v,epoch,root,max_bytes:1048576,require:JSON.parse(readFileSync(new URL('../src-tauri/src/ipc/capabilities.json',import.meta.url),'utf8'))};
  const r=spawnSync(engine,['--check-runtime'],{cwd:work,env:{SystemRoot:process.env.SystemRoot,USERPROFILE:work,TMD_PROFILE_DIR:profile,TEMP:work,TMP:work,PATH:join(process.env.SystemRoot,'System32')},timeout:20000,encoding:'utf8',input:JSON.stringify(hello)+'\n'});
  if(r.error)throw r.error;
  const result=JSON.parse(r.stdout);
  assert.equal(r.status,v===2?0:1);assert.equal(result.ok,v===2);
  if(v===2){assert.equal(result.epoch,epoch);assert.equal(result.engine_version,'0.7.0');assert.equal(result.dispatched_bytes,0)}
  assert.equal(result.storage??result.error,expected);
  console.log('PASS isolated engine, System32-only PATH, IPC',v,expected);
 }
}finally{rmSync(work,{recursive:true,force:true})}
const notice='licenses/THIRD-PARTY.txt';
assert.equal(text(notice),text(join(dir,notice)));
assert(nsi.includes('/oname=licenses\\THIRD-PARTY.txt"'));
const bundle=join(dir,'bundle/nsis');
const setup=`TG Downloader_${JSON.parse(text('package.json')).version}_x64-setup.exe`;
assert(nsi.includes('/oname=libmpv-2.dll"'));
assert.equal(createHash('sha256').update(readFileSync(join(dir,'libmpv-2.dll'))).digest('hex'),'94fb87247732c59915cd59808bc582e843a71c22214b7b6c1e5563aa8149cef4');
const files=[setup,'tg-downloader.exe','tdl-rust.exe','libmpv-2.dll','licenses/mpv/LICENSE.LGPL','FIRST-RUN.md',notice,...['LICENSE','LICENSE-MIT','LICENSE-APACHE'].map(f=>'licenses/tmd-grammers/'+f)];
const sums=files.map(f=>createHash('sha256').update(readFileSync(join(f===setup?bundle:dir,f))).digest('hex')+'  '+f+'\n').join('');
writeFileSync(join(bundle,'SHA256SUMS'),sums);
console.log('PASS staged notices and NSIS directive; SHA256SUMS generated\n'+sums);
