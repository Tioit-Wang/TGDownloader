// Inventory for the native release. Never substitute text from a different version.
import {execFileSync} from 'node:child_process';
import {readFileSync,readdirSync,writeFileSync} from 'node:fs';
import {dirname,join,resolve} from 'node:path';
import {createHash} from 'node:crypto';
import assert from 'node:assert/strict';
const engine=resolve(process.argv[2]);
const target=execFileSync('rustc',['-vV'],{encoding:'utf8'}).match(/^host: (\S+)/m)[1];
const platform=target==='x86_64-pc-windows-msvc'?'Windows x64':target;
const read=p=>readFileSync(p,'utf8').replaceAll('\r\n','\n');
const rows=new Map(), texts=new Map();
function add(key,scope,license,dir,extra=[]){
 const names=readdirSync(dir,{withFileTypes:true}).filter(f=>f.isFile() && /^(licen[cs]e|copying|notice|copyright|third[-_]party)([._-]|$)/i.test(f.name)).map(f=>f.name);
 const refs=[];
 for(const name of new Set([...names,...extra].sort())){
  const body=read(join(dir,name));
  assert(body.trim()&&!body.includes('\u0000')&&!body.includes('\ufffd'),key+' '+name);
  const id=createHash('sha256').update(body).digest('hex').slice(0,16);
  if(texts.has(id))assert.equal(texts.get(id),body);
  texts.set(id,body);refs.push(id);
 }
 const value=`${license||'see package license file'} | ${refs.join(', ')||'REVIEW'}`;
 const prev=rows.get(key);
 if(prev)assert.equal(prev.value,value,key);
 rows.set(key,{value,scope:prev?prev.scope+' + '+scope:scope});
}
for(const [cwd,scope,features] of [['.','desktop',['--features','custom-protocol']],[engine,'engine',[]]]){
 const cargo=(sub,...args)=>execFileSync('cargo',[sub,'--locked','--offline',...features,...args],{cwd,encoding:'utf8',maxBuffer:32*1024**2});
 const packages=JSON.parse(cargo('metadata','--format-version','1','--filter-platform',target)).packages;
 const list=cargo('tree','--target',target,'-e','normal','--prefix','none','-f','{p}').trim().split(/\r?\n/).map(x=>x.split(' ').slice(0,2).join(' '));
 for(const key of new Set(list)){
  const matches=packages.filter(p=>p.name+' v'+p.version===key);
  assert.equal(matches.length,1,key);
  const [p]=matches;
  if(p.name==='tg-downloader')continue;
  if(!p.source){
   assert.equal(scope,'engine');
   const gram=p.name.startsWith('grammers-');
   add(key,scope,p.license,gram?join(engine,'third_party/grammers'):engine);
  }else add(key,scope,p.license,dirname(p.manifest_path),p.license_file?[p.license_file]:[]);
 }
}
for(const [path,p] of Object.entries(JSON.parse(read('package-lock.json')).packages)){
 if(!path||p.dev)continue;
 const pkg=JSON.parse(read(join(path,'package.json')));
 assert.equal(pkg.version,p.version);
 add('npm '+pkg.name+' v'+p.version,'frontend',p.license,path);
}
const lines=[...rows.keys()].sort().map(key=>`${key} | ${rows.get(key).scope} | ${rows.get(key).value}`);
const review=lines.filter(x=>x.endsWith('REVIEW'));
const output=[`TG Downloader — ${platform} 第三方组件与许可原文`,'范围：桌面 custom-protocol 与引擎的 Cargo normal 依赖树、前端非开发依赖。可能包含编译期宏；不代表二进制链接审计。','引擎基于 tmd-grammers v0.7.0，已修改桌面 IPC、会话、群组列表、并发和限速。','REVIEW 表示未找到独立许可文件。原生嵌套组件、安装器及再分发义务需另行复核。','组件 | 使用方 | 声明 | 原文编号（SHA-256 前 16 位，LF 换行）',...lines,...[...texts.keys()].sort().map(id=>`\n===== ${id} =====\n${texts.get(id)}`),''].join('\n');
assert(!/\\Users\\|\.pi-desktop|[A-Z]:\\Code\\/i.test(output));
const file='licenses/THIRD-PARTY.txt';
if(process.argv.includes('--check'))assert(read(file)===output,'stale notices');else writeFileSync(file,output);
console.log(`components=${rows.size} texts=${texts.size} review=${review.length}`);
console.log(review.join('\n'));
console.log(createHash('sha256').update(output).digest('hex'),file);
