// Opt-in desktop check. Keep all user data and decoded images inside the WebView.
export default async function run({read,until,click,q,passed,check,send,limited,setStage}){
 const term=process.env.TGD_SEARCH_PROBE.trim();
 setStage('search image probe');
 await click(q('.desk-rail [aria-label="搜索"]'));
 const input=q('.search-page input[type=search]');
 await until(()=>read(`${input}?.checkVisibility()&&!!document.querySelector('.tracked-entry')`),25000);
 await click(input);await send('Input.insertText',{text:term});
 await until(()=>read(`!!document.querySelector('.ms-total')`),25000);
 if(process.argv.includes('--deep-scroll')){
  return (await import('./live-search-scroll.mjs')).default({read,until,send,limited,setStage,check,passed});
 }
 const inspect=`(()=>{const main=document.querySelector('main.desk-pane'),box=main.getBoundingClientRect(),faces=[...document.querySelectorAll('.ms-face')];
 const visible=el=>{const r=el.getBoundingClientRect();return r.bottom>box.top+8&&r.top<box.bottom-8};
 const shown=faces.filter(visible),loaded=el=>{const i=el.querySelector('img');return i?.naturalWidth>0&&!i.hasAttribute('data-embedded')&&getComputedStyle(i).visibility!=='hidden'&&i.clientHeight>0};
 const images=faces.filter(el=>el.querySelector('.ms-type')?.textContent.includes('图片'));
 return {matched:Number(document.querySelector('.ms-total')?.dataset.count),total:faces.length,mounted:faces.filter(el=>el.querySelector('img')).length,onscreen:shown.length,visibleReady:shown.filter(loaded).length,ready:faces.filter(loaded).length,embedded:shown.filter(f=>f.querySelector('img[data-embedded]')?.naturalWidth>0).length,photos:images.length,photosReady:images.filter(loaded).length,scrollable:main.scrollHeight>main.clientHeight+1,scroll:main.scrollTop>0,alert:!!document.querySelector('main [role=alert]')};})()`;
 await read('new Promise(r=>setTimeout(()=>r(true),1800))');
 const before=await read(inspect);console.log('INITIAL',JSON.stringify(before));check(before.total>0&&before.onscreen>0);
 if(process.argv.includes('--require-first-paint')){
  setStage('first screen without scrolling');
  const result=await until(async()=>{const s=await read(inspect);return s.visibleReady===s.onscreen&&s.onscreen>0&&!s.scroll?s:false},40000);
  console.log('FIRST_PAINT',JSON.stringify(result));passed('visible covers before first scroll');
 }
 if(limited())throw Error('platform wait');
 setStage('wheel over results');
 const point=await read(`(()=>{const r=document.querySelector('.ms-face').getBoundingClientRect();return {x:Math.round(r.left+20),y:Math.round(Math.min(r.top+20,innerHeight-40))}})()`);
 await send('Input.dispatchMouseEvent',{type:'mouseWheel',...point,deltaX:0,deltaY:370});
 await read('new Promise(r=>setTimeout(()=>r(true),1100))');
 const after=await until(async()=>{const s=await read(inspect);return s.ready===s.mounted||limited()?s:false},35000).catch(()=>read(inspect));
 console.log('SCROLLED',JSON.stringify(after));
 check(after.visibleReady===after.onscreen&&after.onscreen>0&&(!after.scrollable||after.scroll));
 if(after.total===after.mounted)check(after.ready===after.total);
 passed('visible covers after scroll');
 if(process.argv.includes('--verify-search-viewer')){
  if(limited())throw Error('platform wait');
  setStage('open a real photo in the search viewer');
  const photo=`Array.from(document.querySelectorAll('.ms-open[aria-label^="查看图片"]')).find(el=>el.querySelector('img')?.naturalWidth>0)`;
  check(await read(`(()=>{const el=${photo};if(!el)return false;el.scrollIntoView({block:'center'});window.photoAnchor=el;return true})()`));
  const main=q('main.desk-pane'),viewer=q('.fp-root[data-kind=image] .fp-image');
  const y=await read(`${main}.scrollTop`);
  await click(photo);
  const size=await until(()=>read(`(()=>{const el=${viewer};if(!el?.naturalWidth||!el.checkVisibility())return null;
    return {decoded:true,largerThanCard:Math.max(el.naturalWidth,el.naturalHeight)>Math.max(window.photoAnchor.clientWidth,window.photoAnchor.clientHeight)}})()`),45000);
  check(size.decoded&&size.largerThanCard);passed('real search photo decoded larger than the card');
  await click(q('.fp-btn[aria-label="放大"]'));
  await until(()=>read(`!!${q('.fp-image-area[data-zoomed=true]')}`));
  await click(q('.fp-btn-close'));await until(()=>read(`!${q('.fp-root')}`));
  check(await read(`window.photoAnchor.isConnected&&Math.abs(${main}.scrollTop-${y})<2&&${q('.desk-rail [aria-label="搜索"]')}.ariaCurrent==='page'`));
  await read('delete window.photoAnchor;true');passed('zoom and close keep the same result and scroll');
 }
}
