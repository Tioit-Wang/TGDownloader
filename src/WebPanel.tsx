import {useEffect, useRef, useState} from 'react';
import {desktop} from './desktop';
import './Web.css';

type WebAction = 'start' | 'stop' | 'status';
type WebInfo = {running: boolean; url?: string; code?: string};
const CODE_TTL = 5 * 60 * 1000;

function parsePort(raw: string) {
  const text = raw.trim();
  if (text === '') return null;
  const value = Number(text);
  if (!Number.isSafeInteger(value) || value < 0 || value > 65535) return null;
  return value;
}

/** 桌面群组页的 Web 访问面板：只管理本机回环服务，一次性配对码只留在组件内存中。 */
export default function WebPanel() {
  const [port, setPort] = useState('0');
  const [info, setInfo] = useState<WebInfo>({running: false});
  const [loading, setLoading] = useState(true);
  const [busy, setBusy] = useState<'start' | 'stop' | null>(null);
  const [error, setError] = useState('');
  const [code, setCode] = useState<{value: string} | null>(null);
  const [codeExpired, setCodeExpired] = useState(false);
  const [revealed, setRevealed] = useState(false);
  const seq = useRef(0);
  const mounted = useRef(true);
  const codeTimer = useRef<ReturnType<typeof setTimeout> | null>(null);

  function clearCode() {
    if (codeTimer.current !== null) {
      clearTimeout(codeTimer.current);
      codeTimer.current = null;
    }
    setCode(null);
    setRevealed(false);
    setCodeExpired(false);
  }

  function showCode(value: string) {
    if (codeTimer.current !== null) clearTimeout(codeTimer.current);
    setCode({value});
    setRevealed(false);
    setCodeExpired(false);
    codeTimer.current = setTimeout(() => {
      codeTimer.current = null;
      if (!mounted.current) return;
      setCode(null);
      setRevealed(false);
      setCodeExpired(true);
    }, CODE_TTL);
  }

  async function act(action: WebAction) {
    const parsed = parsePort(port);
    if (action === 'start' && parsed === null) {
      setError('端口需为 0–65535 的整数；0 表示自动选择。');
      return;
    }
    const id = ++seq.current;
    if (action !== 'status') {
      setBusy(action);
      setError('');
    }
    try {
      const result = await desktop.web(action, action === 'start' && parsed !== null ? parsed : 0, action==='start' && lan ? ip.trim() : undefined);
      if (!mounted.current || id !== seq.current) return;
      setInfo({running: result.running, url: result.url});
      if(action==='stop')setLan(false);
      if (action === 'start') {
        if (result.running && result.code) {
          showCode(result.code);
        } else if (result.running) {
          clearCode();
          setError('服务已启动，但未返回一次性配对码。请关闭后重新启动以获取新的配对码。');
        } else {
          clearCode();
        }
      } else if (!result.running) {
        clearCode();
      }
    } catch (e) {
      if (mounted.current && id === seq.current) setError(String(e));
    } finally {
      if (mounted.current && id === seq.current) {
        if (action === 'status') setLoading(false);
        else setBusy(null);
      }
    }
  }

  useEffect(() => {
    mounted.current = true;
    void act('status');
    return () => {
      mounted.current = false;
      seq.current++;
      if (codeTimer.current !== null) {
        clearTimeout(codeTimer.current);
        codeTimer.current = null;
      }
    };
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  useEffect(() => {
    if (!info.running || busy || loading) return;
    const timer = setTimeout(() => void act('status'), 5000);
    return () => clearTimeout(timer);
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [info, busy, loading]);

  const [lan,setLan]=useState(false);
  const [ip,setIp]=useState('');
  return <details className="web-panel">
    <summary>Web 访问 · {loading ? '读取中…' : info.running ? '运行中' : '关闭'}</summary>
    <div className="web-panel-body">
      {error && <p role="alert">{error}</p>}
      {info.running ? <>
        <p role="status">{info.url?.startsWith('https:')?'局域网 HTTPS · 仅向可信设备提供配对码':'仅本机回环访问'}。关闭服务不会停止下载。</p>
        {info.url && <p className="web-url">{info.url}</p>}
        {code ? <div className="web-code" role="group" aria-label="一次性配对码">
          <p className="web-code-title">一次性配对码 <strong>5 分钟内有效</strong></p>
          <code className="web-code-value" aria-label={revealed ? '配对码' : '配对码已隐藏'}>{revealed ? code.value : '••••••••'}</code>
          <button type="button" onClick={() => setRevealed(value => !value)} aria-pressed={revealed}>{revealed ? '隐藏配对码' : '显示配对码'}</button>
          <p className="web-code-hint">只在本页面内存中显示这一次，不保存、不写入日志；5 分钟后自动清除。请在浏览器打开上面的地址并输入配对码。</p>
        </div> : codeExpired ? <p className="web-code-hint">配对码已超过 5 分钟并从本页清除。如需配对，请关闭后重新启动服务以生成新的配对码。</p> : <p className="web-code-hint">配对码仅在启动时返回一次，本页已不再保留。如需新的配对码，请关闭后重新启动服务。</p>}
        <button type="button" disabled={busy !== null} onClick={() => void act('stop')}>{busy === 'stop' ? '正在关闭…' : '关闭 Web 访问'}</button>
      </> : <>
        <p>配对后可查看下载速度、浏览启动时所选目录的媒体库。默认仅本机访问，不能控制下载任务。</p>
        <label>访问范围<select disabled={busy!==null} value={lan?'lan':'local'} onChange={e=>setLan(e.target.value==='lan')}><option value="local">仅本机</option><option value="lan">局域网 HTTPS</option></select></label>
        {lan&&<><label>本机私有 IPv4<input value={ip} disabled={busy!==null} onChange={e=>setIp(e.target.value)} placeholder="例如 192.168.1.10"/></label><p>仅在可信网络使用。启动时依次选择 PEM 证书链和匹配的私钥。证书必须包含该 IP 且受访问设备信任，遇到证书警告请停止配对。</p></>}
        <label>端口（0 为自动）
          <input type="number" min="0" max="65535" step="1" inputMode="numeric" value={port} disabled={busy !== null} onChange={e => setPort(e.target.value)}/>
        </label>
        <button type="button" disabled={busy !== null || loading || (lan&&!ip.trim())} onClick={() => void act('start')}>{busy === 'start' ? '正在启动…' : loading ? '读取中…' : lan?'选择证书并开启局域网 HTTPS':'启动 Web 访问'}</button>
      </>}
    </div>
  </details>;
}
