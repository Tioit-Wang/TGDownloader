// Run with Node 22+ on Windows. The source checkout is disposable, not an account profile.
import {spawnSync} from 'node:child_process';
import {randomBytes} from 'node:crypto';
import {mkdirSync, mkdtempSync, rmSync, readFileSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join, resolve} from 'node:path';
import assert from 'node:assert/strict';

const work = mkdtempSync(join(tmpdir(), 'tgd-check-'));
const source = process.argv[2] ? resolve(process.argv[2]) : join(work,'upstream');
function run(cmd,args,cwd=source) {
  const r=spawnSync(cmd,args,{cwd,encoding:'utf8',stdio:['ignore','pipe','inherit']});
  if(r.error) throw r.error;
  assert.equal(r.status,0,`${cmd} ${args.join(' ')}`);
  return r.stdout.trim();
}
try {
  if (!process.argv[2]) {
    run('git',['clone','--branch','v0.7.0','--depth','1','https://github.com/tangyoha/tmd-grammers.git',source],work);
  }
  assert.equal(run('git',['rev-parse','HEAD']),'3af9f4113ddbdf36b68f7b5b08ba999a089813c5');
  if (!process.argv[2]) run('git',['submodule','update','--init','--depth','1']);
  const grammers=join(source,'third_party','grammers');
  assert.equal(run('git',['rev-parse','HEAD'],grammers),'52cb7034be37b3f346738eb0bba898f901372ad9');
  for(const path of [source,grammers]) assert.equal(run('git',['status','--porcelain'],path),'');
  for(const name of ['LICENSE','LICENSE-MIT','LICENSE-APACHE']) {
    const text=path=>readFileSync(path,'utf8').replaceAll('\r\n','\n');
    assert.equal(text(join(name==='LICENSE'?source:grammers,name)),text(new URL('../licenses/tmd-grammers/'+name,import.meta.url)));
  }
  console.log(run('cargo',['test','--locked']));
  run('cargo',['build','--locked']);
  const profile=join(work,'tmd-runtime-check'), root=join(work,'media');
  mkdirSync(profile); mkdirSync(root);
  for(const [v,expected] of [[2,'created'],[2,'reused'],[1,'protocol_version']]) {
    const epoch=randomBytes(16).toString('hex');
    const hello={v,epoch,root,max_bytes:1048576,require:['history','messages','album','download','cancel','status']};
    const r=spawnSync(join(source,'target','debug','tdl-rust.exe'),['--check-runtime'],{
      cwd:work,env:{...process.env,TMD_PROFILE_DIR:profile},timeout:20000,encoding:'utf8',input:JSON.stringify(hello)+'\n'
    });
    if(r.error) throw r.error;
    const result=JSON.parse(r.stdout);
    assert.equal(r.status,v===2?0:1);
    assert.equal(result.ok,v===2);
    if(v===2) {
      assert.equal(result.epoch,epoch); assert.equal(result.v,2);
      assert.equal(result.engine_version,'0.7.0'); assert.equal(result.dispatched_bytes,0);
    }
    assert.equal(result.storage??result.error,expected);
    console.log(`IPC v${v}: ${expected}, exit=${r.status}`);
  }
} finally {rmSync(work,{recursive:true,force:true});}
