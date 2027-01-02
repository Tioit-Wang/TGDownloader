import {Downloaded, coverageHint, type DownloadSpan} from './PlaybackCoverage';
import {BufferNotice} from './BufferNotice';
import {useEffect, useLayoutEffect, useRef, useState, useCallback, memo} from 'react';
import {createPortal} from 'react-dom';
import {createRoot} from 'react-dom/client';
import {PlayerHeading, PlayerButtons, PlayerList, Icon, fmtTime, MAX_ZOOM, MODES, SPEEDS,
  type ChromeState, type PlaylistEntry, type OpenMenu} from './PlayerChrome';
import './DetachedPlayer.css';

type Snapshot = ChromeState & {downloaded:DownloadSpan[]; index:number; time:number; duration:number; feedback:string; playingVideo:boolean; buffering:boolean; recovery:string};
type Update = Snapshot | {playlist:PlaylistEntry[]; revision:number} | {pinned:boolean};
type Send = (type:string, value?:number, revision?:number) => void;
declare global {interface Window {connectPlayer:(render:(s:Update)=>void)=>Send}}
const stage = document.querySelector('main')!;
const image = stage.querySelector('img')!;
const sidebar = document.getElementById('sidebar')!;
const header = document.querySelector('header')!;
const overlay = document.getElementById('overlay')!;
const seek = document.getElementById('seek') as HTMLInputElement;
const root = createRoot(document.getElementById('buttons')!);
const Sidebar = memo(PlayerList);
const togglePlayback = () => send('toggle');
const step = (dir:number) => send(dir < 0 ? 'prev' : 'next');
const toggleMute = () => send('mute');
const changeVolume = (volume:number) => send('volume',Math.max(0,Math.min(1,volume)));
const setRate = (rate:number) => send('rate',rate);
const fullscreen = () => {
  const change = document.fullscreenElement ? document.exitFullscreen() : document.documentElement.requestFullscreen();
  void change.catch(() => flash('无法切换全屏'));
};
let timer:number;
function flash(text:string) {
  const toast = document.querySelector('.fp-toast')!;
  toast.textContent = text;
  clearTimeout(timer);
  timer = window.setTimeout(() => { toast.textContent = ''; },1700);
}

function Detached({state:s, playlist, revision, pinned}:{state:Snapshot; playlist:PlaylistEntry[]; revision:number; pinned:boolean}) {
  const [listOpen,setListOpen] = useState(true);
  const [full,setFull] = useState(false);
  const [openMenu,setOpenMenu] = useState<OpenMenu>(null);
  const menuRef = useRef<HTMLDivElement>(null);
  const menuTriggerRef = useRef<HTMLElement>(null);
  const [zoom,setZoom] = useState(1);
  const resetZoom = () => setZoom(1);
  const zoomStep = (dir:number) => setZoom(z => Math.max(1,Math.min(MAX_ZOOM,z * 1.25 ** dir)));
  const toggleList = () => setListOpen(v => !v);
  const collapse = useCallback(() => setListOpen(false),[]);
  const chooseFromList = useCallback((i:number) => send('select',i,revision),[revision]);
  const isImage = s.kind === 'image';
  useLayoutEffect(() => {
    const resize = () => { document.body.dataset.narrow = String(stage.clientWidth < 560); };
    const observer = new ResizeObserver(resize);
    observer.observe(stage); resize();
    const changed = () => setFull(!!document.fullscreenElement);
    document.addEventListener('fullscreenchange',changed);
    return () => { observer.disconnect(); document.removeEventListener('fullscreenchange',changed); };
  },[]);
  useLayoutEffect(() => {
    document.body.dataset.kind = s.kind;
    document.body.dataset.paused = String(s.paused);
    document.body.dataset.list = listOpen ? 'open' : 'closed';
    seek.title = s.downloaded.length && !isImage ? coverageHint : '';
    document.getElementById('elapsed')!.textContent = isImage ? (s.paused ? '幻灯片已暂停' : '幻灯片播放中') : fmtTime(seek.matches(':active') ? seek.valueAsNumber : s.time);
    document.getElementById('duration')!.textContent = isImage ? `${s.index+1} / ${playlist.length}` : fmtTime(s.duration);
  });
  useLayoutEffect(() => { resetZoom(); setOpenMenu(null); },[s.index,s.kind]);
  useEffect(() => { if (s.feedback) flash(s.feedback); },[s.feedback]);
  useLayoutEffect(() => {
    if (s.playingVideo && !s.buffering && !openMenu) return window.tgdPlayerIdle?.(document.body,stage);
  },[s.playingVideo,s.buffering,openMenu,s.index]);
  useEffect(() => {
    if (!openMenu) return;
    menuRef.current?.focus({preventScroll:true});
    const close = (e:PointerEvent) => { if (!(e.target as Element).closest('.fp-menu-wrap')) setOpenMenu(null); };
    window.addEventListener('pointerdown',close,true);
    return () => window.removeEventListener('pointerdown',close,true);
  },[openMenu]);
  useLayoutEffect(() => {
    if (!isImage) return;
    let x=0,y=0;
    const move = (dx:number,dy:number) => {
      const limit = (v:number,extent:number) => Math.max(-extent,Math.min(extent,v));
      x=limit(x+dx,stage.clientWidth*(zoom-1)/2); y=limit(y+dy,stage.clientHeight*(zoom-1)/2);
      image.style.transform=`translate(${x}px,${y}px) scale(${zoom})`;
    };
    move(0,0);
    image.onwheel = e => { e.preventDefault(); zoomStep(e.deltaY<0?1:-1); };
    image.ondblclick = () => setZoom(zoom>1?1:2);
    image.onpointerdown = e => { if (zoom>1) image.setPointerCapture(e.pointerId); };
    image.onpointermove = e => { if (image.hasPointerCapture(e.pointerId)) move(e.movementX,e.movementY); };
    return () => { image.onwheel=image.ondblclick=image.onpointerdown=image.onpointermove=null; };
  },[zoom,isImage,s.index]);
  useEffect(() => {
    function key(e:KeyboardEvent) {
      if (e.altKey || e.isComposing || e.defaultPrevented) return;
      const k=e.key.toLowerCase(), dir=k==='arrowleft'?-1:1;
      if (e.target instanceof HTMLInputElement && k.startsWith('arrow')) return;
      if (k==='arrowleft'||k==='arrowright') {
        if (isImage || e.ctrlKey || e.metaKey || (!full && !e.shiftKey)) step(dir);
        else send('seek',s.time+dir*(e.shiftKey?30:5));
      } else if (e.ctrlKey || e.metaKey) return;
      else if (k==='escape') {
        if (openMenu) { setOpenMenu(null); menuTriggerRef.current?.focus(); }
        else if (full) fullscreen(); else send('dock');
      } else if (k===' ' && !(e.target instanceof HTMLButtonElement)) togglePlayback();
      else if (k==='e' && !e.repeat) toggleList();
      else if (k==='f' && !e.repeat) fullscreen();
      else if (k==='m') toggleMute();
      else if (k==='c' && !e.repeat) send('favorite');
      else if (k==='d' && !e.repeat) send('download');
      else if (k==='r') send('mode',(MODES.findIndex(m=>m.id===s.playMode)+1)%MODES.length);
      else if (k==='['||k===']') setRate(SPEEDS[SPEEDS.indexOf(s.speed)+(k==='['?-1:1)] ?? s.speed);
      else if (!isImage && (k==='j'||k==='l')) send('seek',s.time+(k==='j'?-10:10));
      else if (isImage && k==='0') resetZoom();
      else if (isImage && ['+','=','-','arrowup','arrowdown'].includes(k)) zoomStep(k==='-'||k==='arrowdown'?-1:1);
      else if (k==='arrowup'||k==='arrowdown') changeVolume(s.volume+(k==='arrowup'?.05:-.05));
      else return;
      e.preventDefault();
    }
    window.addEventListener('keydown',key);
    return () => window.removeEventListener('keydown',key);
  },[s,full,openMenu,isImage]);
  return <>
    {!isImage && s.downloaded.length > 0 && createPortal(
      <div className="fp-seek-track" aria-hidden="true"><Downloaded spans={s.downloaded} /></div>, seek.parentElement!)}
    {createPortal(<PlayerHeading state={s} listOpen={listOpen} toggleList={toggleList}
      toggleFavorite={()=>send('favorite')} downloadCurrent={()=>send('download')}>
      <button className="fp-btn" aria-label="置顶" title="置顶" aria-pressed={pinned} onClick={()=>send('pin')}>
        <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinejoin="round"><path d="M8 3h8l-1 9 4 4H5l4-4zM12 16v6"/></svg>
      </button>
      <button className="fp-btn" data-action="dock" title="返回主窗口" aria-label="返回主窗口" onClick={()=>send('dock')}><Icon name="mini"/></button>
      <button className="fp-btn" title={full?'退出全屏':'全屏'} aria-label={full?'退出全屏':'全屏'} onClick={fullscreen}><Icon name={full?'compress':'full'}/></button>
      <button className="fp-btn fp-btn-close" title="关闭播放器" aria-label="关闭播放器" onClick={()=>send('close')}><Icon name="close"/></button>
    </PlayerHeading>,header)}
    {createPortal(s.paused && !isImage && s.kind!=='other' ? <button className="fp-bigplay" aria-label="播放" onClick={togglePlayback}><Icon name="play" size={32}/></button> : s.buffering ? <BufferNotice recovery={s.recovery} skip={()=>send('skipBuffer')}/> : null,overlay)}
    <PlayerButtons state={s} {...{full,zoom,zoomStep,resetZoom,togglePlayback,step,toggleMute,changeVolume,flash,openMenu,setOpenMenu,menuRef,menuTriggerRef}}
      orient={action=>send(action)} setRate={setRate} chooseVariant={i=>{setOpenMenu(null); if(s.qualities.length>1) send('quality',i);}}
      setPlayMode={mode=>{setOpenMenu(null);send('mode',MODES.findIndex(m=>m.id===mode));}}/>
    {listOpen && createPortal(<Sidebar list={playlist} index={s.index} paused={s.paused} side="right" collapse={collapse} chooseFromList={chooseFromList}/>,sidebar)}
  </>;
}

let state:Snapshot|undefined, playlist:PlaylistEntry[]=[], revision=0, pinned=false;
const send = window.connectPlayer(update => {
  if ('playlist' in update) { playlist=update.playlist; revision=update.revision; }
  else if ('pinned' in update) pinned=update.pinned;
  else state=update;
  if (state) root.render(<Detached {...{state,playlist,revision,pinned}}/>);
});
