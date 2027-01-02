// Browser-side probes: never return filenames, paths, URLs or card text.
function partial(card) {
  const p=card?.querySelector('.qc-progress progress[value]');
  return card?.dataset.state==='downloading' && p?.value>0 && p.value<p.max ? p.value/p.max : 0;
}

function choose(progress) {
  const cards=[...document.querySelectorAll('.qc-card[data-id]')].filter(c=>
    c.checkVisibility() && /\.mp4$/i.test(c.querySelector('.qc-name')?.textContent.trim()));
  const active=cards.filter(progress).sort((a,b)=>Math.abs(progress(a)-.31)-Math.abs(progress(b)-.31));
  const paused=cards.filter(c=>c.dataset.state==='paused' && c.querySelector('.qc-quick-resume:enabled'));
  const started=paused.filter(c=>c.querySelector('[data-started="true"]'));
  const card=active[0]??started[0]??paused[0];
  if(card)return {id:card.dataset.id,counts:{active:active.length,started:started.length,paused:paused.length}};
}

function sample() {
  const root=document.querySelector('.fp-root'),v=document.querySelector('video.fp-video');
  if(!root||!v)return null;
  const canvas=document.querySelector('.fp-mpv[data-active="true"]');
  const time=document.querySelector('.fp-time')?.textContent?.trim()||'';
  const [now,end]=time.split('/').map(s=>{const p=s.split(':').map(Number);return p.reduce((a,n)=>a*60+n,0)});
  const duration=Number.isFinite(v.duration)&&v.duration>0?v.duration:end;
  const t=Number.isFinite(v.currentTime)&&v.currentTime>0?v.currentTime:now;
  const b=v.buffered;let ahead=0;
  for(let i=0;i<b.length;i++)if(b.start(i)<=t && t<b.end(i))ahead=b.end(i)-t;
  const track=document.querySelector('.fp-seek-track'),box=track?.getBoundingClientRect();
  if(canvas&&track&&box?.width){const fill=track.querySelector('.fp-seek-loaded');if(fill){const r=fill.getBoundingClientRect();ahead=Math.max(ahead,(r.right-box.left)/box.width*duration-t)}}
  return {t,duration,playing:!v.error&&!v.paused&&!v.ended&&(canvas||v.readyState>=2),
    ahead,buffers:b.length,seeked:v.dataset.probeSeeked==='true',error:!!v.error,mpv:!!canvas};
}

function intervals() {
  const track=document.querySelector('.fp-seek-track');
  if(!track)return null;
  const box=track.getBoundingClientRect();
  const spans=[...track.querySelectorAll('.fp-seek-downloaded')];
  const valid=spans.filter(s=>{
    const r=s.getBoundingClientRect();
    return s.checkVisibility({visibilityProperty:true}) && r.width>0 && r.height>0 && box.width>0 &&
      r.left>=box.left-1 && r.right<=box.right+1 && r.bottom>box.top && r.top<box.bottom &&
      (!s.hasAttribute('data-start') || (+s.dataset.start>=0 && +s.dataset.end>+s.dataset.start));
  });
  return {downloaded:spans.length,valid:valid.length,loaded:track.querySelectorAll('.fp-seek-loaded').length};
}

function seek() {
  const v=document.querySelector('video.fp-video'),input=document.querySelector('input.fp-seek:enabled');
  if(!input || !v || !Number.isFinite(v.duration))return;
  const target=Math.round(v.duration*(v.currentTime<v.duration*.5 ? .7 : .2)*10)/10;
  if(Math.abs(target-v.currentTime)<1)return;
  v.addEventListener('seeked',()=>{v.dataset.probeSeeked='true'},{once:true});
  Object.getOwnPropertyDescriptor(HTMLInputElement.prototype,'value').set.call(input,String(target));
  input.dispatchEvent(new Event('input',{bubbles:true}));
  return target;
}

export default async function queuePlayback({read,until,click,q,passed,check,baseline,playbackTrace,playbackEvents,safePlayerState,setStage}) {
  let stage;
  const begin=name=>{stage=name;setStage(name);console.log('STAGE',name)};
  const probe=fn=>read(`(${fn})()`);
  begin('queue MP4 candidates');
  const scan=()=>read(`(${choose})(${partial})`);
  let choice=await until(scan,25000);
  // Allow the first live progress refresh before resuming anything.
  if(!choice.counts.active){
    const deadline=Date.now()+3000;
    choice=await until(async()=>{const c=await scan();return c&&(c.counts.active||Date.now()>=deadline)?c:null});
  }
  console.log('CANDIDATES',choice.counts);
  check(/^\d+$/.test(choice.id) && !await read(`!!${q('.fp-root')}`));
  const card=q(`.qc-card[data-id="${choice.id}"]`);
  const action=selector=>`${card}?.querySelector(${JSON.stringify(selector)})`;
  const progress=`(${partial})(${card})`;
  const play=action('.qc-media-play[title="边下边播"]');
  let restore=false,opened=false;
  passed(stage);
  async function playing(predicate,ms=45000){
    return until(async()=>{
      const s=await probe(sample);
      check(!s?.error);
      return s?.playing && s.ahead>0 && predicate(s)?s:null;
    },ms);
  }
  try{
    if(!choice.counts.active){
      begin(choice.counts.started?'resume one started MP4':'resume one idle MP4');
      restore=true;
      await click(`${card}?.dataset.state==='paused' && ${action('.qc-quick-resume')}`);
      passed(stage);
    }
    begin('same card incomplete transfer and live play control');
    const fraction=await until(()=>read(`${play} && ${progress}`),90000);
    console.log('TRANSFER',{percent:Math.round(fraction*100)});passed(stage);
    begin('open live player');
    opened=true;
    await click(`${progress}>0 && ${play}`);
    await until(()=>read(`!!${q('video.fp-video')}`),20000);passed(stage);
    begin('buffered playback and advancing clock');
    const first=await playing(s=>s.duration>0).catch(async()=>{
      const s=await probe(sample);
      const ui=await read(`(${safePlayerState})()`);
      const counts=Object.fromEntries([...new Set(playbackEvents.map(e=>e[0]))].map(k=>[k,playbackEvents.filter(e=>e[0]===k).length]));
      console.log('PLAYBACK_DIAGNOSTIC',{mpv:s?.mpv??false,playing:s?.playing??false,timeMs:Math.round((s?.t||0)*1000),
        durationKnown:Number.isFinite(s?.duration)&&s.duration>0,aheadMs:Math.max(0,Math.round((s?.ahead||0)*1000)),
        buffered:s?.buffers??0,videoError:s?.error??false,ui,eventCounts:counts});throw Error(stage);
    });
    const running=await playing(s=>s.t>first.t+.4);
    console.log('START',{buffers:running.buffers,aheadMs:Math.ceil(running.ahead*1000),mpv:running.mpv});passed(stage);
    begin('downloaded interval geometry');
    const deadline=Date.now()+(baseline?3000:15000);
    const ranges=await until(async()=>{
      const r=await probe(intervals);
      return r && (r.valid || Date.now()>=deadline)?r:null;
    },18000);
    console.log('RANGES',ranges);
    if(baseline && !ranges.downloaded)console.log('BASELINE missing downloaded intervals');
    else {check(ranges.valid>0 && ranges.valid===ranges.downloaded);passed(stage)}
    begin('seek via player range and confirm seeked');
    const target=await until(()=>probe(seek));
    const spans=await read(`(()=>{const r=document.querySelector('.fp-seek-track').getBoundingClientRect();return [...document.querySelectorAll('.fp-seek-downloaded')].map(s=>{const b=s.getBoundingClientRect();return [Math.max(0,Math.min(1,(b.left-r.left)/r.width)),Math.max(0,Math.min(1,(b.right-r.left)/r.width))]})})()`);
    const targetFraction=target/(await read(`document.querySelector('video.fp-video').duration`));
    const seeks=await read(`(()=>{const v=document.querySelector('video.fp-video');return {current:v.currentTime,duration:v.duration}})()`);
    const startFraction=seeks.current/seeks.duration;
    console.log('SEEK_RANGE',{approxStart:startFraction,inDownloaded:spans.some(([a,b])=>startFraction>=a&&startFraction<=b),ranges:spans.length});
    const landed=await playing(s=>s.seeked && Math.abs(s.t-target)<1.5,60000);passed(stage);
    await until(()=>Object.values(playbackTrace).some(x=>x['part-elapsed']!==undefined),10000).catch(()=>{});
    const trace=Object.values(playbackTrace);
    const hits=trace.filter(x=>x['checkpoint-hit']!==undefined);
    const local=hits.filter(x=>x['range-fetched']===0);
    console.log('CHECKPOINT_TRACE',{events:trace.length,hits:hits.length,localZeroNetwork:local.length,
      misses:trace.filter(x=>x['checkpoint-miss']!==undefined).length,networkReads:trace.filter(x=>x['network-read']!==undefined).length});
    if(!baseline)check(hits.length>0 && local.length===hits.length && spans.length>0);
    begin('post-seek buffer covers advancing playhead');
    const after=await playing(s=>s.t>landed.t+.5 && s.t<landed.t+5);
    console.log('AFTER',{buffers:after.buffers,aheadMs:Math.ceil(after.ahead*1000)});passed(stage);
  }finally{
    const previous=stage;
    try{
      if(opened && await read(`!!${q('.fp-root')}`)){
        begin('close player');
        await read(`${q('.fp-btn-close')}?.click()`);
        await until(()=>read(`!${q('.fp-root')}`));passed(stage);
      }
    }finally{
      if(restore){
        const prior=stage;
        begin('restore same card to paused');
        const paused=`${card}?.dataset.state==='paused'`;
        if(!await read(paused))await click(action('.qc-quick-pause'));
        await until(()=>read(paused),20000);passed(stage);setStage(prior);
      }
    }
    setStage(previous);
  }
}
