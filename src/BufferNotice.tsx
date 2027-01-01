// Only offer a bypass while the native player is building an extra reserve.
export function BufferNotice({recovery, note, skip}:{recovery:string; note?:string; skip:()=>void}) {
  return <div className="fp-buffering" role="status">
    <span className="fp-spinner fp-spinner-sm" aria-hidden="true"/>
    {recovery || note}
    {recovery && <button type="button" onPointerDown={e=>e.stopPropagation()} onClick={e=>{e.stopPropagation();skip();}}>立即播放</button>}
  </div>;
}
