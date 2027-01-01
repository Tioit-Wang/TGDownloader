// Never retain exception text, media identifiers, paths or image data.
export const labels={
 offline:'当前仅可读取缓存',workspace:'工作区不可用',blocked:'不允许下载',metadata:'媒体信息不完整或已失效',
 busy:'正在播放或页面不可见',empty:'未返回可用封面',network:'网络或引擎连接中断',denied:'无访问权限或禁止保存',
 cooldown:'平台要求等待',invalid:'预览数据无效',request:'封面请求失败',read:'远端读取失败',
 verify:'群组核验暂不可用，请稍后重试',scope:'群组访问范围已改变，请重新打开群组',
 frameSize:'视频大小不符合受限取帧条件',
 frameBusy:'首帧读取忙',frameStale:'首帧预览不可用或已失效',frameOpen:'无法打开首帧预览',frameDecode:'首帧解码失败',
 timeout:'读取超时',unsupported:'格式或编码不支持',small:'封面尺寸不足',decode:'封面解码失败',fingerprint:'无法分析封面',
};
export type Failure=keyof typeof labels;
export type Event=Failure|'batches'|'platformWait'|'wait5'|'wait10'|'cacheHit'|'cacheMiss'|'cacheError'|'cacheWriteError'|'inline'|'remote'|'temporary'|'frame'|'saved'|'ready'|'flat';
export type RecordEvent=(event:Event)=>void;
export function classify(error:unknown,fallback:Failure):Failure{
 const text=error instanceof Error?error.message:String(error);
 if(text.startsWith('群组核验暂缓')||text==='权限核验已过期或暂不可用')return 'verify';
 if(text==='已离开群组或访问范围已改变'||text==='跟踪状态已变更')return 'scope';
 if(text==='no_usable_cover')return 'empty';
 if(text==='视频大小不符合受限取帧条件')return 'frameSize';
 if(text==='封面取帧忙')return 'frameBusy';
 if(text==='封面取帧已失效')return 'frameStale';
 if(/禁止保存|权限|访问许可|受保护/.test(text))return 'denied';
 if(/平台等待|冷却/.test(text))return 'cooldown';
 if(/网络或引擎连接中断/.test(text))return 'network';
 if(/超时/.test(text))return 'timeout';
 if(/格式或编码不支持/.test(text))return 'unsupported';
 if(/预览数据无效|预览参数无效/.test(text))return 'invalid';
 if(text==='读取失败，请稍后重试')return 'read';
 return fallback;
}
