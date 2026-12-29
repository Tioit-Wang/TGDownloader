// node scripts/stage-demo.mjs <debug desktop exe> <trusted debug engine exe>
import assert from 'node:assert/strict';
import {spawnSync} from 'node:child_process';
import {createHash,randomBytes} from 'node:crypto';
import {copyFileSync,mkdirSync,mkdtempSync,readFileSync,rmSync,writeFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {dirname,join,resolve} from 'node:path';
const out=resolve('isolated-demo');
const desktop=join(out,'debug','tg-downloader.exe');
const engine=resolve(dirname(desktop),'../engine/debug/tdl-rust.exe');
for(const [src,dest] of [[process.argv[2],desktop],[process.argv[3],engine]]) {
  assert.equal(src && src.split(/[\\/]/).pop(),dest.split(/[\\/]/).pop());
  mkdirSync(dirname(dest),{recursive:true});
  copyFileSync(src,dest);
  console.log(createHash('sha256').update(readFileSync(dest)).digest('hex'),dest);
}
const work=mkdtempSync(join(process.env.PI_SCRATCH_DIR||tmpdir(),'demo-check-'));
try {
  const profile=join(work,'tmd-runtime-check'),root=join(work,'media');
  mkdirSync(profile); mkdirSync(root);
  for(const storage of ['created','reused']) {
    const epoch=randomBytes(16).toString('hex');
    const hello={v:2,epoch,root,max_bytes:1048576,require:JSON.parse(readFileSync(new URL('../src-tauri/src/ipc/capabilities.json',import.meta.url),'utf8'))};
    const r=spawnSync(engine,['--check-runtime'],{cwd:work,env:{SystemRoot:process.env.SystemRoot,USERPROFILE:work,TMD_PROFILE_DIR:profile,TEMP:work,TMP:work,PATH:join(process.env.SystemRoot,'System32')},timeout:20000,encoding:'utf8',input:JSON.stringify(hello)+'\n'});
    if(r.error) throw r.error;
    assert.equal(r.status,0,r.stderr);
    const reply=JSON.parse(r.stdout);
    assert.equal(reply.ok,true); assert.equal(reply.epoch,epoch);
    assert.equal(reply.engine_version,'0.7.0'); assert.equal(reply.storage,storage);
    assert.equal(reply.dispatched_bytes,0);
    console.log('PASS IPC v2',storage,reply.engine_version,'0 bytes');
  }
} finally { rmSync(work,{recursive:true,force:true}); }
writeFileSync(join(out,'start-demo.bat'),[
  '@echo off','setlocal','set "TGD_PROFILE_DIR=%LOCALAPPDATA%\\TGDownloader-IsolatedDemo"',
  'start "TG Downloader" /D "%~dp0debug" "%~dp0debug\\tg-downloader.exe"',''
].join('\r\n'));
