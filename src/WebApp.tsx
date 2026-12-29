import {useCallback, useEffect, useRef, useState, type FormEvent} from 'react';
import ThemeSwitch from './ThemeSwitch';
import WebSpeed from './WebSpeed';
import WebLibrary from './WebLibrary';
import {
  WebRequestError,
  disconnectWeb,
  isAbortError,
  pairWeb,
  webErrorMessage,
} from './web';
import './Web.css';

const PAIR_COOLDOWN_FALLBACK = 15000;

type PairNotice = {text: string; tone: 'alert' | 'status'};

function PairView({notice, onPaired}: {notice: PairNotice | null; onPaired: (token: string) => void}) {
  const [code, setCode] = useState('');
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState(notice?.tone === 'alert' ? notice.text : '');
  const [info, setInfo] = useState(notice?.tone === 'status' ? notice.text : '');
  const [cooldownUntil, setCooldownUntil] = useState(0);
  const [now, setNow] = useState(() => Date.now());
  const mounted = useRef(true);
  const pending = useRef<AbortController | null>(null);

  useEffect(() => {
    mounted.current = true;
    return () => {
      mounted.current = false;
      pending.current?.abort();
    };
  }, []);

  useEffect(() => {
    if (!cooldownUntil) return;
    const timer = setInterval(() => {
      const current = Date.now();
      setNow(current);
      if (current >= cooldownUntil) clearInterval(timer);
    }, 250);
    return () => clearInterval(timer);
  }, [cooldownUntil]);

  const remaining = cooldownUntil > now ? Math.ceil((cooldownUntil - now) / 1000) : 0;

  async function submit(event: FormEvent<HTMLFormElement>) {
    event.preventDefault();
    const value = code.trim();
    if (!value) {
      setError('请输入桌面端显示的一次性配对码。');
      return;
    }
    if (busy || remaining > 0) return;
    setBusy(true);
    setInfo('');
    setError('');
    const controller = new AbortController();
    pending.current?.abort();
    pending.current = controller;
    try {
      const token = await pairWeb(value, controller.signal);
      if (mounted.current) onPaired(token);
    } catch (err) {
      if (!mounted.current) return;
      if (isAbortError(err)) return;
      if (err instanceof WebRequestError && err.status === 429) {
        setCooldownUntil(Date.now() + (err.retryAfterMs ?? PAIR_COOLDOWN_FALLBACK));
        setNow(Date.now());
      }
      setError(webErrorMessage(err));
    } finally {
      if (mounted.current) setBusy(false);
      if (pending.current === controller) pending.current = null;
    }
  }

  return <section className="web-card web-pair">
    <aside>
      <span className="tag">Web · 配对</span>
      <h1>配对浏览器</h1>
      <p>在桌面端「设置 → 扩展」中展开「Web 访问」并启动服务，再用本页输入一次性配对码。浏览器端只查看实时下载速度与已下载媒体库，不能控制队列、选择目录或修改设置。</p>
      <p className="note">配对码 5 分钟内有效<br/>会话 30 分钟后过期，仅保存在当前页面内存中</p>
    </aside>
    <article aria-live="polite">
      <form onSubmit={submit} autoComplete="off" noValidate>
        <label>一次性配对码
          <input name="code" type="text" value={code} onChange={event => setCode(event.target.value)} autoComplete="off" autoCapitalize="none" spellCheck={false} maxLength={128} required autoFocus disabled={busy} aria-describedby="web-pair-hint" enterKeyHint="go"/>
        </label>
        <button type="submit" disabled={busy || remaining > 0}>{busy ? '正在配对…' : remaining > 0 ? `请等待 ${remaining} 秒` : '配对并查看'}</button>
      </form>
      <p id="web-pair-hint" className="web-hint">请核对桌面端显示的地址。配对码仅能使用一次，刷新后需在桌面关闭并重新开启服务获取新码。</p>
      {info && <p role="status" className="web-hint">{info}</p>}
      {error && <p role="alert" className="web-alert">{error}</p>}
      {remaining > 0 && <p role="status" className="web-hint">配对尝试过于频繁，请在 {remaining} 秒后重试。</p>}
    </article>
  </section>;
}

function Monitor({token, leaving, onDisconnect, onExpire}: {
  token: string;
  leaving: boolean;
  onDisconnect: () => void;
  onExpire: (message: string) => void;
}) {
  return <div className="web-monitor">
    <div className="web-topbar">
      <div className="web-topbar-text">
        <span className="web-kicker">Web · 已配对</span>
        <h1>实时查看</h1>
        <p>仅查看桌面端的实时下载速度与已下载媒体库；队列控制、下载与设置仍只能在桌面端操作。</p>
      </div>
      <button type="button" className="web-leave" disabled={leaving} onClick={onDisconnect}>{leaving ? '正在断开…' : '断开配对'}</button>
    </div>
    <WebSpeed token={token} paused={leaving} onExpire={onExpire}/>
    <WebLibrary token={token} onExpire={onExpire}/>
  </div>;
}

/** 浏览器入口：与桌面共用同一份 Vite 构建，只保留配对、实时速度与媒体库查看，不调用任何原生命令。 */
export default function WebApp() {
  const [token, setToken] = useState<string | null>(null);
  const [notice, setNotice] = useState<PairNotice | null>(null);
  const [leaving, setLeaving] = useState(false);
  const leavingRef = useRef(false);

  const expire = useCallback((message: string) => {
    if (leavingRef.current) return;
    setToken(null);
    setNotice({text: message, tone: 'alert'});
  }, []);

  async function disconnect() {
    if (!token || leavingRef.current) return;
    leavingRef.current = true;
    setLeaving(true);
    const controller = new AbortController();
    const timeout = setTimeout(() => controller.abort(), 4000);
    let next: PairNotice;
    try {
      await disconnectWeb(token, controller.signal);
      next = {text: '已断开本浏览器的配对；桌面端下载不受影响。', tone: 'status'};
    } catch (err) {
      if (err instanceof WebRequestError && err.status === 401) {
        next = {text: '会话已失效，已清除本页配对。', tone: 'status'};
      } else if (isAbortError(err)) {
        next = {text: '桌面端未及时响应断开请求，已清除本页配对。可在桌面端关闭 Web 访问。', tone: 'alert'};
      } else {
        next = {text: `已清除本页配对，但桌面端未确认注销（${webErrorMessage(err)}）。可在桌面端关闭 Web 访问。`, tone: 'alert'};
      }
    } finally {
      clearTimeout(timeout);
      leavingRef.current = false;
    }
    setLeaving(false);
    setToken(null);
    setNotice(next);
  }

  return <main className="web-app">
    <header>
      <span className="mark" aria-hidden="true">↓</span>
      <span className="brand-name">TG Downloader</span>
      <small>{location.protocol === 'https:' ? '局域网 HTTPS · 仅查看' : '本机 Web · 仅回环地址'}</small>
      <ThemeSwitch/>
    </header>
    {token
      ? <Monitor token={token} leaving={leaving} onDisconnect={() => void disconnect()} onExpire={expire}/>
      : <PairView notice={notice} onPaired={value => { setNotice(null); setToken(value); }}/>}
  </main>;
}
