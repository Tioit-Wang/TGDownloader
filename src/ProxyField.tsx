import {useState} from 'react';
import {desktop} from './desktop';

export const DEFAULT_PROXY='127.0.0.1:7890';

export default function ProxyField({value,onChange,disabled=false,onTested}:{value:string;onChange:(s:string)=>void;disabled?:boolean;onTested?:(address?:string)=>void}) {
  const [testing,setTesting]=useState(false);
  const [result,setResult]=useState('');
  async function check() {
    setTesting(true);
    onTested?.();
    setResult('正在通过代理请求连接…');
    try {
      const ms=await desktop.testProxy(value.trim());
      onTested?.(value.trim());
      setResult(`代理已接受连接请求（${ms} ms）。尚未验证账号或下载线路。`);
    } catch (e) {setResult(String(e))}
    finally {setTesting(false)}
  }
  return <div>
    <label>本机免认证 SOCKS5 代理（IP:端口）
      <input required autoComplete="off" placeholder={DEFAULT_PROXY} disabled={disabled||testing} value={value} onBlur={()=>{if(!value.trim())onChange(DEFAULT_PROXY)}} onChange={e=>{setResult('');onTested?.();onChange(e.target.value)}}/>
    </label>
    <button type="button" className="cancel" disabled={disabled||testing||!value.trim()||!desktop.available()} onClick={check}>{testing?'测试中…':'测试代理连接'}</button>
    {result&&<div role="status">{result}</div>}
  </div>;
}
