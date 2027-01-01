import {useLayoutEffect, useRef, type CSSProperties, type ReactNode, type RefObject} from 'react';
import './FloatingPlayer.css';

export type MediaKind = 'video' | 'image' | 'audio' | 'other';
export type PlayMode = 'single' | 'order' | 'repeat-one' | 'loop' | 'shuffle';
export type OpenMenu = 'quality' | 'speed' | 'mode' | null;
export const SPEEDS = [0.5, 0.75, 1, 1.25, 1.5, 2];
export const MAX_ZOOM = 8;
export const MODES: {id: PlayMode; label: string; hint: string}[] = [
  {id: 'single', label: '单播', hint: '只播放当前项，结束后停止'},
  {id: 'order', label: '顺序', hint: '依次播放，到末尾停止'},
  {id: 'repeat-one', label: '单循环', hint: '当前项循环播放'},
  {id: 'loop', label: '列表循环', hint: '依次播放，到末尾后从头继续'},
  {id: 'shuffle', label: '随机', hint: '随机切换到列表中的其它项'},
];
export const MODE_LABEL: Record<PlayMode, string> = {single: '单播', order: '顺序', 'repeat-one': '单循环', loop: '列表循环', shuffle: '随机'};
export function fmtTime(seconds: number) {
  if (!Number.isFinite(seconds) || seconds < 0) return '0:00';
  const total = Math.floor(seconds);
  const h = Math.floor(total / 3600);
  const m = Math.floor((total % 3600) / 60);
  const s = total % 60;
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${String(s).padStart(2, '0')}` : `${m}:${String(s).padStart(2, '0')}`;
}
export function Icon({name, size = 18}: {name: string; size?: number}) {
  let body: ReactNode;
  switch (name) {
    case 'play':
      body = <path d="M8 5.2v13.6L19 12z" fill="currentColor" stroke="none" />;
      break;
    case 'pause':
      body = (
        <>
          <rect x="6.6" y="5" width="3.8" height="14" rx="1.3" fill="currentColor" stroke="none" />
          <rect x="13.6" y="5" width="3.8" height="14" rx="1.3" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'prev':
      body = (
        <>
          <path d="M19 6.2v11.6L10 12z" fill="currentColor" stroke="none" />
          <path d="M6.2 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'next':
      body = (
        <>
          <path d="M5 6.2v11.6L14 12z" fill="currentColor" stroke="none" />
          <path d="M17.8 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'vol':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.4 9.2a4 4 0 0 1 0 5.6" />
          <path d="M17.9 6.8a7.4 7.4 0 0 1 0 10.4" />
        </>
      );
      break;
    case 'vol-low':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.4 9.2a4 4 0 0 1 0 5.6" />
        </>
      );
      break;
    case 'mute':
      body = (
        <>
          <path d="M4 9.5v5h3.2L12 18.5v-13L7.2 9.5z" />
          <path d="M15.5 9.5l5 5M20.5 9.5l-5 5" />
        </>
      );
      break;
    case 'star':
      body = <path d="M12 3.8l2.55 5.2 5.7.8-4.15 4.05.98 5.7L12 16.85 6.92 19.55l.98-5.7L3.75 9.8l5.7-.8z" />;
      break;
    case 'star-on':
      body = <path d="M12 3.8l2.55 5.2 5.7.8-4.15 4.05.98 5.7L12 16.85 6.92 19.55l.98-5.7L3.75 9.8l5.7-.8z" fill="currentColor" />;
      break;
    case 'download':
      body = (
        <>
          <path d="M12 4v10.5" />
          <path d="M7.6 10.6L12 15l4.4-4.4" />
          <path d="M5 19.5h14" />
        </>
      );
      break;
    case 'list':
      body = (
        <>
          <path d="M8.5 6.5h11M8.5 12h11M8.5 17.5h11" />
          <circle cx="4.6" cy="6.5" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="4.6" cy="12" r="1.1" fill="currentColor" stroke="none" />
          <circle cx="4.6" cy="17.5" r="1.1" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'mini':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <rect x="12" y="11" width="6.5" height="5" rx="1.3" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'expand':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <path d="M9 15l6-6M10.2 9H15v4.8" />
        </>
      );
      break;
    case 'full':
      body = <path d="M4.5 9.5V4.5h5M19.5 9.5V4.5h-5M4.5 14.5v5h5M19.5 14.5v5h-5" />;
      break;
    case 'compress':
      body = <path d="M9.5 4.5v5h-5M14.5 4.5v5h5M9.5 19.5v-5h-5M14.5 19.5v-5h5" />;
      break;
    case 'close':
      body = <path d="M6.2 6.2l11.6 11.6M17.8 6.2L6.2 17.8" />;
      break;
    case 'chevron':
      body = <path d="M6.5 9.2l5.5 5.6 5.5-5.6" />;
      break;
    case 'check':
      body = <path d="M5 12.6l4.4 4.4L19 7.4" />;
      break;
    case 'zoom-in':
      body = (
        <>
          <circle cx="10.6" cy="10.6" r="6.4" />
          <path d="M10.6 7.8v5.6M7.8 10.6h5.6" />
          <path d="M15.4 15.4L20 20" />
        </>
      );
      break;
    case 'zoom-out':
      body = (
        <>
          <circle cx="10.6" cy="10.6" r="6.4" />
          <path d="M7.8 10.6h5.6" />
          <path d="M15.4 15.4L20 20" />
        </>
      );
      break;
    case 'fit':
      body = (
        <>
          <path d="M4.5 9V4.5h5M19.5 9V4.5h-5M4.5 15v4.5h5M19.5 15v4.5h-5" />
          <rect x="8.6" y="8.6" width="6.8" height="6.8" rx="1.2" />
        </>
      );
      break;
    case 'mode-single':
      body = (
        <>
          <path d="M7 5.5v13l9-6.5z" fill="currentColor" stroke="none" />
          <path d="M18.6 6v12" strokeWidth="2.2" />
        </>
      );
      break;
    case 'mode-order':
      body = <path d="M4 12h15M13.6 6.5L19.2 12l-5.6 5.5" />;
      break;
    case 'mode-repeat-one':
      body = (
        <>
          <path d="M17 3.6L20 6.6l-3 3" />
          <path d="M4 11V9.6a3 3 0 0 1 3-3h13" />
          <path d="M7 20.4l-3-3 3-3" />
          <path d="M20 13v1.4a3 3 0 0 1-3 3H4" />
          <path d="M12 9.6l1.6-1v6.2" strokeWidth="1.9" />
        </>
      );
      break;
    case 'mode-loop':
      body = (
        <>
          <path d="M17 3.6L20 6.6l-3 3" />
          <path d="M4 11V9.6a3 3 0 0 1 3-3h13" />
          <path d="M7 20.4l-3-3 3-3" />
          <path d="M20 13v1.4a3 3 0 0 1-3 3H4" />
        </>
      );
      break;
    case 'mode-shuffle':
      body = (
        <>
          <path d="M4 7h3.2c2 0 3.3 1 4.3 2.6" />
          <path d="M12.8 14.4c1 1.6 2.3 2.6 4.3 2.6H20" />
          <path d="M17 14l3 3-3 3" />
          <path d="M4 17h3.2c1 0 1.9-.3 2.6-.8" />
          <path d="M12.2 7.8c1-.5 1.9-.8 2.9-.8H20" />
          <path d="M17 4l3 3-3 3" />
        </>
      );
      break;
    case 'video':
      body = (
        <>
          <rect x="3" y="4.8" width="18" height="14.4" rx="3" />
          <path d="M10.2 9.2l4.8 2.8-4.8 2.8z" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'image':
      body = (
        <>
          <rect x="3" y="4.5" width="18" height="15" rx="3" />
          <circle cx="8.6" cy="9.6" r="1.5" />
          <path d="M4 17l4.8-4 3.4 2.6L15.6 12l4.4 4.4" />
        </>
      );
      break;
    case 'audio':
      body = (
        <>
          <path d="M9 17.6V6l10-2v11.6" />
          <circle cx="6.4" cy="17.6" r="2.6" />
          <circle cx="16.4" cy="15.6" r="2.6" />
        </>
      );
      break;
    case 'file':
      body = (
        <>
          <path d="M6 3.8h7.4L18 8.4v11.8H6z" />
          <path d="M13.2 3.8v4.8H18" />
        </>
      );
      break;
    case 'alert':
      body = (
        <>
          <path d="M12 4.2L2.9 19.4h18.2z" />
          <path d="M12 10v4.6" />
          <circle cx="12" cy="17" r="0.95" fill="currentColor" stroke="none" />
        </>
      );
      break;
    case 'refresh':
      body = (
        <>
          <path d="M19.5 12a7.5 7.5 0 1 1-2.2-5.3" />
          <path d="M19.6 4.6v4.2h-4.2" />
        </>
      );
      break;
    default:
      body = <circle cx="12" cy="12" r="8" />;
  }
  return (
    <svg className="fp-icon" viewBox="0 0 24 24" width={size} height={size} fill="none" stroke="currentColor" strokeWidth="1.8" strokeLinecap="round" strokeLinejoin="round" aria-hidden="true" focusable="false">
      {body}
    </svg>
  );
}
export function kindIcon(kind: MediaKind) {
  return kind === 'video' ? 'video' : kind === 'image' ? 'image' : kind === 'audio' ? 'audio' : 'file';
}

export type PlaylistEntry = {title:string; kind:MediaKind; meta:string; poster?:string};
export type ChromeState = {
  title:string; meta:string; kind:MediaKind; paused:boolean; isFav:boolean; downloadBusy:boolean;
  canPrev:boolean; canNext:boolean; muted:boolean; volume:number; mirror:boolean;
  speed:number; playMode:PlayMode; qualityIndex:number; qualities:{label:string; detail:string}[];
  currentQuality:string; qualityMode:string;
};
export function PlayerHeading({state, listOpen, toggleList, toggleFavorite, downloadCurrent, children}: {
  state:ChromeState; listOpen:boolean; toggleList:()=>void; toggleFavorite:()=>void; downloadCurrent:()=>void; children:ReactNode;
}) {
  const {title,meta,isFav,downloadBusy} = state;
  return <>
    <div className="fp-titles">
      <h2 className="fp-title" title={title}>
        {title}
      </h2>
      <p className="fp-meta">{meta}</p>
    </div>
    <div className="fp-actions">
      <button
        className="fp-btn fp-hide-mini"
        type="button"
        data-act="fav"
        aria-pressed={isFav}
        aria-label={isFav ? '取消收藏' : '收藏'}
        title={`${isFav ? '取消收藏' : '收藏'}（C）`}
        data-on={isFav ? 'true' : undefined}
        onClick={toggleFavorite}
      >
        <Icon name={isFav ? 'star-on' : 'star'} />
      </button>
      <button
        className="fp-btn fp-hide-mini"
        type="button"
        disabled={downloadBusy}
        aria-label="下载当前项"
        title="下载当前项（D）"
        onClick={downloadCurrent}
      >
        {downloadBusy ? <span className="fp-spinner fp-spinner-sm" aria-hidden="true" /> : <Icon name="download" />}
      </button>
      <button
        className="fp-btn fp-hide-mini"
        type="button"
        aria-pressed={listOpen}
        aria-label={listOpen ? '收起列表' : '展开列表'}
        title={`${listOpen ? '收起列表' : '展开列表'}（E）`}
        onClick={() => toggleList()}
      >
        <Icon name="list" />
      </button>
      {children}
    </div>
  </>;
}

export function PlayerButtons({state, full, zoom, zoomStep, resetZoom, togglePlayback, step, toggleMute, changeVolume,
  orient, chooseVariant, setRate, setPlayMode, flash, openMenu, setOpenMenu, menuRef, menuTriggerRef}: {
  state:ChromeState; full:boolean; zoom:number; zoomStep:(dir:-1|1)=>void; resetZoom:()=>void;
  togglePlayback:()=>void; step:(dir:-1|1)=>void; toggleMute:()=>void; changeVolume:(v:number)=>void;
  orient:(action:'left'|'right'|'mirror')=>void; chooseVariant:(index:number)=>void;
  setRate:(v:number)=>void; setPlayMode:(v:PlayMode)=>void; flash:(msg:string)=>void;
  openMenu:OpenMenu; setOpenMenu:(v:OpenMenu)=>void; menuRef:RefObject<HTMLDivElement|null>; menuTriggerRef:RefObject<HTMLElement|null>;
}) {
  const {kind,paused,canPrev,canNext,muted,volume,mirror,speed,playMode,qualityIndex,qualities,currentQuality,qualityMode} = state;
  const multiple = qualities.length > 1, manual = qualityIndex !== -1;
  const isTimeMedia = kind === 'video' || kind === 'audio';
  const stepHint = kind === 'image' || !full ? '← / →' : 'Ctrl+← / Ctrl+→';
  const modeMenuLabel = MODE_LABEL[playMode];
  const transportTitle = (() => {
    if (kind === 'image') return paused ? '播放幻灯片（Space）' : '暂停幻灯片（Space）';
    return paused ? '播放（Space）' : '暂停（Space）';
  })();
  return (
    <div className="fp-buttons">
      <div className="fp-group fp-transport">
        <button
          className="fp-btn fp-btn-primary"
          type="button"
          disabled={kind === 'other'}
          aria-label={transportTitle.replace(/（.*）/, '')}
          aria-pressed={paused}
          title={transportTitle}
          onClick={togglePlayback}
        >
          <Icon name={paused ? 'play' : 'pause'} />
        </button>
        <button
          className="fp-btn"
          type="button"
          disabled={!canPrev}
          aria-label="上一项"
          title={canPrev ? `上一项（${stepHint}）` : '已在列表开头'}
          onClick={() => step(-1)}
        >
          <Icon name="prev" />
        </button>
        <button
          className="fp-btn"
          type="button"
          disabled={!canNext}
          aria-label="下一项"
          title={canNext ? `下一项（${stepHint}）` : '已在列表末尾'}
          onClick={() => step(1)}
        >
          <Icon name="next" />
        </button>
      </div>

      {isTimeMedia ? (
        <div className="fp-group fp-volume">
          <button
            className="fp-btn"
            type="button"
            aria-label={muted || volume <= 0 ? '取消静音' : '静音'}
            aria-pressed={muted || volume <= 0}
            title={`${muted || volume <= 0 ? '取消静音' : '静音'}（M）`}
            onClick={toggleMute}
          >
            <Icon name={muted || volume <= 0 ? 'mute' : volume < 0.5 ? 'vol-low' : 'vol'} />
          </button>
          <input
            className="fp-vol"
            type="range"
            min={0}
            max={1}
            step={0.05}
            value={muted ? 0 : volume}
            aria-label="音量"
            aria-valuetext={`${Math.round((muted ? 0 : volume) * 100)}%`}
            style={{'--fp-played': `${Math.round((muted ? 0 : volume) * 100)}%`} as CSSProperties}
            onChange={e => changeVolume(Number(e.currentTarget.value))}
          />
        </div>
      ) : null}

      {kind === 'image' ? (
        <div className="fp-group fp-zoom">
          <button className="fp-btn" type="button" aria-label="缩小" title="缩小（-）" disabled={zoom <= 1.0001} onClick={() => zoomStep(-1)}>
            <Icon name="zoom-out" />
          </button>
          <span className="fp-zoom-val" aria-label={`缩放 ${Math.round(zoom * 100)}%`}>
            {Math.round(zoom * 100)}%
          </span>
          <button className="fp-btn" type="button" aria-label="放大" title="放大（+）" disabled={zoom >= MAX_ZOOM - 0.0001} onClick={() => zoomStep(1)}>
            <Icon name="zoom-in" />
          </button>
          <button className="fp-btn" type="button" aria-label="适应窗口" title="适应窗口（0）" disabled={zoom <= 1.0001} onClick={resetZoom}>
            <Icon name="fit" />
          </button>
        </div>
      ) : null}

      <div className="fp-spacer" />

      {kind === 'video' && (
        <div className="fp-group fp-orientation" role="group" aria-label="画面方向">
          <button className="fp-btn" type="button" aria-label="向左旋转" title="向左旋转 90°" onClick={() => orient('left')}>↶</button>
          <button className="fp-btn" type="button" aria-label="向右旋转" title="向右旋转 90°" onClick={() => orient('right')}>↷</button>
          <button className="fp-btn" type="button" aria-label="水平镜像" aria-pressed={mirror} title={mirror ? '取消水平镜像' : '水平镜像'} onClick={() => orient('mirror')}>
            <svg width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="currentColor" strokeWidth="1.7" strokeLinejoin="round" aria-hidden="true">
              <path d="M9 5 2 19h7zM15 5l7 14h-7z"/><path d="M12 2v20" strokeDasharray="3 2"/>
            </svg>
          </button>
        </div>
      )}

      {kind === 'video' && (
        <div className="fp-menu-wrap">
          <button type="button" className="fp-chip" aria-haspopup="menu" aria-expanded={openMenu === 'quality'}
            aria-label={`播放版本：${qualityMode} ${currentQuality}`} title="选择播放画质"
            onClick={e => {
              menuTriggerRef.current = openMenu === 'quality' ? null : e.currentTarget;
              setOpenMenu(openMenu === 'quality' ? null : 'quality');
            }}>
            <span className="fp-chip-kind">{qualityMode}</span>
            <span className="fp-chip-value">{currentQuality}</span>
            <Icon name="chevron" size={13} />
          </button>
          {openMenu === 'quality' && (
            <div className="fp-menu fp-menu-quality" role="menu" aria-label="播放画质" tabIndex={-1} ref={menuRef}>
              <p className="fp-menu-title">播放画质</p>
              {multiple && (
                <button type="button" role="menuitemradio" aria-checked={!manual} className="fp-menu-item" onClick={() => chooseVariant(-1)}>
                  <span className="fp-menu-main"><b>自动选源</b><small>按设置与可用版本自动挑选{!manual ? ` · 当前 ${currentQuality}` : ''}</small></span>
                  <span className="fp-menu-check">{!manual && <Icon name="check" size={15} />}</span>
                </button>
              )}
              {qualities.map((item, i) => (
                <button key={i} type="button" role="menuitemradio" aria-checked={qualityIndex === i}
                  className="fp-menu-item" onClick={() => chooseVariant(i)}>
                  <span className="fp-menu-main">
                    <b>{item.label}{multiple && i === 0 && <em className="fp-tag">主源</em>}</b>
                    <small>{item.detail}</small>
                  </span>
                  <span className="fp-menu-check">{qualityIndex === i && <Icon name="check" size={15} />}</span>
                </button>
              ))}
              {multiple && <p className="fp-menu-note">手选跨视频保留到本次运行结束；“下载”在手动选源时锁定该版本。</p>}
            </div>
          )}
        </div>
      )}

      {isTimeMedia ? (
        <div className="fp-menu-wrap">
          <button
            className="fp-btn fp-btn-text fp-speed-btn"
            type="button"
            aria-haspopup="menu"
            aria-expanded={openMenu === 'speed'}
            aria-label={`播放速度 ${speed} 倍`}
            title="播放速度（[ 减速 · ] 加速）"
            onClick={() => {
              menuTriggerRef.current = openMenu === 'speed' ? null : (document.activeElement as HTMLElement | null);
              setOpenMenu(openMenu === 'speed' ? null : 'speed');
            }}
          >
            {speed}×
          </button>
          {openMenu === 'speed' ? (
            <div className="fp-menu fp-menu-speed" role="menu" aria-label="播放速度" tabIndex={-1} ref={menuRef}>
              <p className="fp-menu-title">播放速度</p>
              {SPEEDS.map(item => {
                const checked = Math.abs(speed - item) < 0.001;
                return (
                  <button
                    key={item}
                    type="button"
                    role="menuitemradio"
                    aria-checked={checked}
                    className="fp-menu-item fp-menu-item-row"
                    onClick={() => {
                      setRate(item);
                      setOpenMenu(null);
                      flash(`倍速 ${item}×`);
                    }}
                  >
                    <span className="fp-menu-main">
                      <b>{item}×</b>
                    </span>
                    <span className="fp-menu-check">{checked ? <Icon name="check" size={15} /> : null}</span>
                  </button>
                );
              })}
              <p className="fp-menu-note">快捷键 [ 减速 · ] 加速</p>
            </div>
          ) : null}
        </div>
      ) : null}

      <div className="fp-menu-wrap">
        <button
          className="fp-btn fp-btn-text fp-mode-btn"
          type="button"
          aria-haspopup="menu"
          aria-expanded={openMenu === 'mode'}
          aria-label={`播放模式：${modeMenuLabel}`}
          title={`播放模式：${modeMenuLabel}（R 切换）`}
          onClick={() => {
            menuTriggerRef.current = openMenu === 'mode' ? null : (document.activeElement as HTMLElement | null);
            setOpenMenu(openMenu === 'mode' ? null : 'mode');
          }}
        >
          <Icon name={`mode-${playMode}`} size={16} />
          <span className="fp-btn-label">{modeMenuLabel}</span>
        </button>
        {openMenu === 'mode' ? (
          <div className="fp-menu fp-menu-mode" role="menu" aria-label="播放模式" tabIndex={-1} ref={menuRef}>
            <p className="fp-menu-title">播放模式</p>
            {MODES.map(item => {
              const checked = playMode === item.id;
              return (
                <button
                  key={item.id}
                  type="button"
                  role="menuitemradio"
                  aria-checked={checked}
                  className="fp-menu-item"
                  onClick={() => setPlayMode(item.id)}
                >
                  <span className="fp-menu-icon">
                    <Icon name={`mode-${item.id}`} size={16} />
                  </span>
                  <span className="fp-menu-main">
                    <b>{item.label}</b>
                    <small>{item.hint}</small>
                  </span>
                  <span className="fp-menu-check">{checked ? <Icon name="check" size={15} /> : null}</span>
                </button>
              );
            })}
            <p className="fp-menu-note">快捷键 R 依次切换</p>
          </div>
        ) : null}
      </div>
    </div>
  );
}

export function PlayerList({list,index,paused,collapse,chooseFromList,side,style}: {
  list:PlaylistEntry[]; index:number; paused:boolean; collapse:()=>void; chooseFromList:(i:number)=>void; side:string; style?:CSSProperties;
}) {
  const itemsRef = useRef<HTMLOListElement>(null);
  const activeItemRef = useRef<HTMLButtonElement>(null);
  const total = Math.max(1,list.length);
  useLayoutEffect(() => {
    const box = itemsRef.current;
    const item = activeItemRef.current;
    if (!box || !item) return;
    const br = box.getBoundingClientRect();
    const er = item.getBoundingClientRect();
    if (er.top < br.top) box.scrollTop -= br.top - er.top + 8;
    else if (er.bottom > br.bottom) box.scrollTop += er.bottom - br.bottom + 8;
  }, [index, list.length]);
  return (
    <aside className="fp-list" aria-label="播放列表" data-float-side={side} style={style}>
      <div className="fp-list-head">
        <b>播放列表</b>
        <span className="fp-list-count">
          {index >= 0 ? index + 1 : 1} / {total}
        </span>
        <button className="fp-btn fp-btn-sm" type="button" aria-label="收起列表" title="收起列表（E）" onClick={collapse}>
          <Icon name="close" size={14} />
        </button>
      </div>
      {list.length === 0 ? (
        <p className="fp-list-empty">暂无可播放的项目。</p>
      ) : (
        <ol className="fp-items" ref={itemsRef}>
          {list.map((item, i) => {
            const active = i === index;
            const {title:itemTitle,poster,meta} = item;
            return (
              <li key={`${itemTitle}:${i}`} style={{'--fp-i': Math.min(i, 12)} as CSSProperties}>
                <button
                  ref={active ? activeItemRef : undefined}
                  type="button"
                  className="fp-item"
                  aria-current={active ? 'true' : undefined}
                  data-active={active ? 'true' : undefined}
                  title={itemTitle}
                  onClick={() => chooseFromList(i)}
                >
                  <span className="fp-item-no" aria-hidden="true">
                    {i + 1}
                  </span>
                  <span className="fp-item-thumb" data-kind={item.kind} aria-hidden="true">
                    {poster ? <img src={poster} alt="" loading="lazy" draggable={false} /> : <Icon name={kindIcon(item.kind)} size={16} />}
                  </span>
                  <span className="fp-item-text">
                    <b>{itemTitle}</b>
                    <small>{meta || '—'}</small>
                  </span>
                  {active ? (
                    <span className="fp-item-state" aria-hidden="true">
                      {paused ? (
                        <Icon name="pause" size={12} />
                      ) : (
                        <span className="fp-eq">
                          <i />
                          <i />
                          <i />
                        </span>
                      )}
                    </span>
                  ) : null}
                </button>
              </li>
            );
          })}
        </ol>
      )}
    </aside>
  );
}
