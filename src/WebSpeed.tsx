import {useEffect, useRef, useState} from 'react';
import {
  WEB_EXPIRED_MESSAGE,
  WebRequestError,
  formatSpeed,
  getSpeed,
  isAbortError,
  webErrorMessage,
} from './web';

const POLL_MS = 2000;
const HISTORY_SIZE = 30;
const SPARK_W = 148;
const SPARK_H = 44;
const SPARK_PAD = 4;

type Phase = 'loading' | 'live' | 'retrying';

function timeLabel(at: number) {
  return new Date(at).toLocaleTimeString('zh-CN', {hour: '2-digit', minute: '2-digit', second: '2-digit'});
}

function Sparkline({samples}: {samples: number[]}) {
  const max = Math.max(1, ...samples);
  const count = samples.length;
  const points = samples.map((value, index) => {
    const x = count <= 1 ? SPARK_W - SPARK_PAD : SPARK_PAD + (index * (SPARK_W - SPARK_PAD * 2)) / (count - 1);
    const y = SPARK_H - SPARK_PAD - Math.min(1, value / max) * (SPARK_H - SPARK_PAD * 2);
    return `${x.toFixed(1)},${y.toFixed(1)}`;
  });
  const last = count > 0 ? points[count - 1] : null;
  const lastX = last ? last.split(',')[0] : '';
  const lastY = last ? last.split(',')[1] : '';
  const baseY = SPARK_H - SPARK_PAD;
  return <div className="web-spark" aria-hidden="true">
    <svg viewBox={`0 0 ${SPARK_W} ${SPARK_H}`} focusable="false">
      <line x1={SPARK_PAD} y1={baseY} x2={SPARK_W - SPARK_PAD} y2={baseY} className="web-spark-base"/>
      {count > 1 && <polygon points={`${SPARK_PAD},${baseY} ${points.join(' ')} ${lastX},${baseY}`} className="web-spark-area"/>}
      {count > 1 && <polyline points={points.join(' ')} className="web-spark-line"/>}
      {last && <circle cx={lastX} cy={lastY} r="2.6" className="web-spark-dot"/>}
    </svg>
  </div>;
}

/** 实时速度卡片：配对期间每 2 秒以 Bearer 读取一次 /api/speed；401 交由父级回到配对页。 */
export default function WebSpeed({token, paused, onExpire}: {token: string; paused: boolean; onExpire: (message: string) => void}) {
  const [phase, setPhase] = useState<Phase>('loading');
  const [speed, setSpeed] = useState<number | null>(null);
  const [history, setHistory] = useState<number[]>([]);
  const [error, setError] = useState('');
  const [updatedAt, setUpdatedAt] = useState(0);
  const expireRef = useRef(onExpire);
  expireRef.current = onExpire;

  useEffect(() => {
    if (paused) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout> | null = null;
    let controller: AbortController | null = null;
    setPhase('loading');
    setSpeed(null);
    setHistory([]);
    setError('');
    setUpdatedAt(0);

    const tick = async () => {
      if (stopped) return;
      const current = new AbortController();
      controller = current;
      try {
        const value = await getSpeed(token, current.signal);
        if (stopped) return;
        setSpeed(value);
        setHistory(previous => [...previous, value].slice(-HISTORY_SIZE));
        setUpdatedAt(Date.now());
        setError('');
        setPhase('live');
      } catch (caught) {
        if (stopped || isAbortError(caught)) return;
        if (caught instanceof WebRequestError && caught.status === 401) {
          stopped = true;
          expireRef.current(WEB_EXPIRED_MESSAGE);
          return;
        }
        setError(webErrorMessage(caught));
        setPhase('retrying');
      } finally {
        if (controller === current) controller = null;
        if (!stopped) {
          timer = setTimeout(() => {
            timer = null;
            void tick();
          }, POLL_MS);
        }
      }
    };
    void tick();
    return () => {
      stopped = true;
      controller?.abort();
      if (timer !== null) {
        clearTimeout(timer);
        timer = null;
      }
    };
  }, [token, paused]);

  const formatted = speed === null ? null : formatSpeed(speed);
  const stale = phase === 'retrying' && speed !== null;
  const phaseLabel = phase === 'live' ? '实时' : phase === 'loading' ? '连接中…' : '连接中断 · 重试中';

  return <section className="web-block web-speed" aria-labelledby="web-speed-title">
    <div className="web-speed-head">
      <div className="web-speed-title">
        <span className="web-icon-badge" aria-hidden="true">
          <svg viewBox="0 0 24 24" width="19" height="19" fill="none" stroke="currentColor" strokeWidth="2" strokeLinecap="round" strokeLinejoin="round" focusable="false">
            <path d="M12 4v11"/><path d="M7 10.5l5 5 5-5"/><path d="M5 20h14"/>
          </svg>
        </span>
        <div className="web-speed-title-text">
          <h2 id="web-speed-title">实时下载速度</h2>
          <p>桌面端下载引擎当前速度 · 每 2 秒自动刷新</p>
        </div>
      </div>
      <div className="web-speed-status">
        <span className={`web-live web-live-${phase}`} role="status">{phaseLabel}</span>
        {updatedAt > 0 && <span className="web-updated">更新于 {timeLabel(updatedAt)}</span>}
      </div>
    </div>
    <div className="web-speed-body">
      <div
        className="web-speed-readout"
        data-stale={stale ? 'true' : 'false'}
        aria-label={formatted ? `当前下载速度 ${formatted.value} ${formatted.unit}` : phase === 'loading' ? '正在读取当前下载速度' : '暂无下载速度数据'}
      >
        {formatted
          ? <><span className="web-speed-value">{formatted.value}</span><span className="web-speed-unit">{formatted.unit}</span></>
          : <span className="web-speed-placeholder" aria-hidden="true">—</span>}
      </div>
      <Sparkline samples={history}/>
    </div>
    {error && <p role="alert" className="web-alert web-speed-alert">{error} 将每 2 秒自动重试。</p>}
  </section>;
}
