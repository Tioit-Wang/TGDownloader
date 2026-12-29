import {createServer} from 'node:net';
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {mkdtempSync,rmSync,existsSync} from 'node:fs';
import {tmpdir} from 'node:os';
import {join,resolve} from 'node:path';
import assert from 'node:assert/strict';
const dir=mkdtempSync(join(tmpdir(),'tgd-proxy-'));
let greetings=0;
const server=createServer(socket=>{
  socket.on('error',()=>{});
  socket.once('data',data=>{if(data[0]===5)greetings++;socket.end(Buffer.from([5,255]));});
});
server.listen(0,'127.0.0.1');await once(server,'listening');
const child=spawn(resolve('target/engine/debug/tdl-rust.exe'),['--login'],{cwd:dir,env:{...process.env,USERPROFILE:dir,HOME:dir},timeout:30000,windowsHide:true});
try {
 const done=once(child,'close');
 let text='';child.stdout.on('data',d=>text+=d);
 child.stdin.write(JSON.stringify({api_id:1,api_hash:'a'.repeat(32),method:'qr',proxy:{scheme:'socks5',hostname:'127.0.0.1',port:server.address().port}})+'\n');
 const [code]=await done;
 assert.equal(code,1);assert.ok(greetings>0);
 const lines=text.trim().split('\n').map(s=>JSON.parse(s));
 assert.equal(lines[0].event,'login');assert.equal(lines.at(-1).ok,false);
 assert.ok(!lines.some(v=>['qr','authorized','saved'].includes(v.event)));
 assert.ok(!existsSync(join(dir,'.telegram_media_downloader/default/grammers.dpapi')));
 console.log(`Rejected SOCKS5: greetings=${greetings}, exit=${code}, no QR, no authorization, no session`);
}finally{server.close();rmSync(dir,{recursive:true,force:true});}
