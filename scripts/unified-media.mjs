// Deterministic scene, based on the VP8 fixture in check-video.mjs. No ffmpeg or dev server.
import {spawn} from 'node:child_process';
import {once} from 'node:events';
import {existsSync} from 'node:fs';
import {mkdtemp,rm} from 'node:fs/promises';
import {createServer} from 'node:http';
import {tmpdir} from 'node:os';
import {join} from 'node:path';
import {randomUUID} from 'node:crypto';
import {setTimeout as sleep} from 'node:timers/promises';

async function encode() {
  const canvas=document.createElement('canvas'),ctx=canvas.getContext('2d');
  const element=(id,...parts)=>{
    const bytes=parts.flatMap(p=>Array.from(p)),n=bytes.length;
    if(n>=0x1fffff)throw Error();
    return [...id,0x20|(n>>16),(n>>8)&255,n&255,...bytes];
  };
  const text=s=>new TextEncoder().encode(s);
  const header=element([26,69,223,163],element([66,130],text('webm')),element([66,135],[2]),element([66,133],[2]));
  const blocks=[];
  const encoder=new VideoEncoder({output:chunk=>{
    const frame=new Uint8Array(chunk.byteLength);chunk.copyTo(frame);
    const t=chunk.timestamp/1000;
    blocks.push(element([163],[129,t>>8,t&255,128],frame));
  },error:()=>{throw Error()}});
  encoder.configure({codec:'vp8',width:300,height:150,framerate:10,bitrate:120000,hardwareAcceleration:'prefer-software'});
  for(let i=0;i<300;i++){
    ctx.fillStyle=i%10<5?'teal':'orange';ctx.fillRect(0,0,300,150);
    const frame=new VideoFrame(canvas,{timestamp:i*100000});encoder.encode(frame,{keyFrame:true});frame.close();
  }
  await encoder.flush();encoder.close();if(blocks.length!==300)throw Error();
  const duration=new DataView(new ArrayBuffer(4));duration.setFloat32(0,30000);
  const info=element([21,73,169,102],element([42,215,177],[15,66,64]),element([68,137],new Uint8Array(duration.buffer)),element([77,128],text('test')),element([87,65],text('test')));
  const tracks=element([22,84,174,107],element([174],element([215],[1]),element([115,197],[1]),element([131],[1]),element([134],text('V_VP8')),element([224],element([176],[1,44]),element([186],[150]))));
  const cluster=element([31,67,182,117],element([231],[0]),...blocks);
  const blob=new Blob([new Uint8Array([...header,...element([24,83,128,103],info,tracks,cluster)])],{type:'video/webm'});
  // Validate duration, seekability and decoded color change before returning any bytes.
  const video=document.createElement('video');
  const event=name=>new Promise((ok,fail)=>{video['on'+name]=ok;video.onerror=fail});
  video.src=URL.createObjectURL(blob);await event('loadeddata');
  if(Math.abs(video.duration-30)>.1)throw Error();
  for(const t of [21.2,21.7]){
    video.currentTime=t;await event('seeked');ctx.drawImage(video,0,0);
    const r=ctx.getImageData(100,75,1,1).data[0];if(t<21.5?r>30:r<220)throw Error();
  }
  return blob;
}

export async function synthetic(){
  const exe=['C:/Program Files/Google/Chrome/Application/chrome.exe','C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe','C:/Program Files/Microsoft/Edge/Application/msedge.exe'].find(existsSync);
  if(!exe)throw Error('Chrome or Edge required');
  const profile=await mkdtemp(join(process.env.PI_SCRATCH_DIR||tmpdir(),'unified-media-'));
  const route='/'+randomUUID();
  const server=createServer();let browser;
  try{
    server.listen(0,'127.0.0.1');await once(server,'listening');
    return await new Promise((ok,fail)=>{
      const timer=setTimeout(fail,30000);server.once('close',()=>clearTimeout(timer));
      server.on('request',(req,res)=>{
        if(req.url!==route){res.writeHead(404).end();return}
        if(req.method==='GET'){
          res.setHeader('Content-Type','text/html');
          res.end(`<script>(${encode})().catch(()=>null).then(body=>fetch(location.href,{method:'POST',body}))</script>`);return;
        }
        const parts=[];req.on('data',part=>parts.push(part));req.on('end',()=>{
          res.end();const bytes=Buffer.concat(parts);
          if(bytes.length>4&&bytes.readUInt32BE()===0x1a45dfa3)ok(bytes);else fail(Error('VP8 validation'));
        });
      });
      browser=spawn(exe,['--headless=new','--disable-background-networking','--no-first-run','--disable-extensions','--disable-sync','--no-proxy-server',`--user-data-dir=${profile}`,`http://127.0.0.1:${server.address().port}${route}`],{stdio:'ignore'});
      browser.once('error',fail);browser.once('exit',fail);
    });
  }finally{
    server.close();server.closeAllConnections();
    if(browser?.pid&&browser.exitCode===null){browser.kill();await Promise.race([once(browser,'exit'),sleep(2500,null,{ref:false})])}
    await rm(profile,{recursive:true,force:true,maxRetries:10,retryDelay:120});
  }
}
