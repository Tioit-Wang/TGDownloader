// Actual WebView2 scrolling. No titles, identifiers, search terms, raw errors or images leave the page.
export default async function exercise({read,until,send,limited,setStage,check,passed}){
 const rounds=Number(process.env.TGD_SEARCH_ROUNDS||5);
 if(!Number.isInteger(rounds)||rounds<1||rounds>12)throw Error('invalid scroll count');
 const metrics=`(()=>{const main=document.querySelector('main.desk-pane'),b=main.getBoundingClientRect(),posts=[...main.querySelectorAll('.ms-post')];
  const faces=[...main.querySelectorAll('.ms-face')].filter(f=>/视频|图片/.test(f.querySelector('.ms-type')?.textContent));
  const visible=faces.filter(f=>{const r=f.getBoundingClientRect();return r.bottom>b.top+12&&r.top<b.bottom-12});
  const ready=f=>{const img=f.querySelector('img');return !!img&&img.naturalWidth>0&&!img.dataset.embedded&&getComputedStyle(img).visibility!=='hidden'};
  return {matched:Number(main.querySelector('.ms-total')?.dataset.count),rows:posts.length,tail:!!main.querySelector('.ms-results .search-tail'),
    remaining:Math.round(main.scrollHeight-main.scrollTop-main.clientHeight),offset:Math.round(main.scrollTop),height:main.clientHeight,
    first:posts.findIndex(p=>p.getBoundingClientRect().bottom>b.top+12),visible:visible.length,mounted:visible.filter(f=>f.querySelector('img')).length,
    decoded:visible.filter(ready).length,inline:visible.filter(f=>f.querySelector('img[data-embedded]')?.naturalWidth>0).length,
    pending:visible.filter(f=>f.querySelector('.search-cover-state[data-state=loading]')).length,
    loaded:faces.filter(ready).length,attached:faces.filter(f=>f.querySelector('img')).length,alert:!!main.querySelector('.ms-results [role=alert]')};})()`;
 const state=()=>read(metrics);
 const point=await read(`(()=>{const b=document.querySelector('main.desk-pane').getBoundingClientRect();return {x:b.left+b.width*.45,y:b.top+b.height*.58}})()`);
 const wheel=deltaY=>send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY});
 const delay=ms=>new Promise(r=>setTimeout(r,ms));
 let prev=await state();console.log('SCROLL_START',JSON.stringify(prev));
 check(prev.rows>0&&prev.matched>0);
 const steps=Number(process.env.TGD_SEARCH_STEPS||15);
 check(Number.isInteger(steps)&&steps>=1&&steps<=200);
 let stop=0,stalls=0,appends=0;
 for(let i=0;i<rounds&&!limited();i++){
  setStage('continuous scroll '+(i+1));
  const start=Date.now(),size=prev.rows;
  for(let j=0;j<steps&&!limited();j++){
   await wheel(Math.round(prev.height*.82));await delay(88);
  }
  await delay(240);
  let s=await state();
  console.log('SCROLL_STOP',JSON.stringify({round:i+1,ms:Date.now()-start,...s}));
  if(s.alert)throw Error('search alert');
  if(s.offset<=prev.offset&&prev.remaining>8)throw Error('scroll offset stuck');
  if(s.remaining<2*s.height&&s.rows<s.matched){
   setStage('automatic next page '+(i+1));const at=s.rows;
   s=await until(async()=>{const now=await state();return now.rows>at||now.alert?now:null},8000).catch(()=>null);
   if(!s||s.alert){console.log('PAGE_STALL',JSON.stringify(await state()));throw Error('local page stalled')}
  }
  if(s.rows>size)appends++;
  if(!s.visible&&s.remaining>30){await wheel(220);await delay(250);s=await state()}
  if(s.visible){
   stop++;setStage('settled visible covers '+(i+1));const at=Date.now();
   const done=()=>s.visible>0&&s.mounted===s.visible&&s.decoded===s.visible;
   for(const ms of [500,1500,2500,3500,5000,7000,9000,11000,13000,16000,20000]){
    if(done()||limited())break;
    await delay(Math.max(0,ms-(Date.now()-at)));s=await state();
    console.log('SCROLL_SETTLE',JSON.stringify({round:i+1,ms:Date.now()-at,...s}));
    if(ms>=3500&&s.decoded===0&&s.visible>0&&!limited()){
     setStage('visible slow covers provide feedback');check(s.pending>0);
    }
   }
   if(!done()){stalls++;console.log('COVER_STALL',JSON.stringify({round:i+1,limited:limited(),...s}));if(stalls>=2)break}
  }
  prev=s;
  if(!s.tail&&s.remaining<5)break;
 }
 console.log('SCROLL_RESULT',JSON.stringify({stop,appends,stalls,limited:limited()}));
 if(process.argv.includes('--require-end')){
  setStage('all search pages arrived');check(!prev.tail&&prev.rows===prev.matched&&prev.remaining<5);
  passed('actual bottom reached with every matching message');
 }
 setStage('all measured viewports decoded');check(stop>0&&stalls===0&&!limited());
 passed('continuous scrolling: local pages advance and settled visible covers decode');
}
