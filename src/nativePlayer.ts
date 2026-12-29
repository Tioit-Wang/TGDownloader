import {emitTo, listen} from '@tauri-apps/api/event';

export type PlayerEvent = {type:string; gen:number; time:number; duration:number; rate:number; at:number; value:number};

// A fresh channel per mount/attempt, never shared storage or a workspace name.
export function nativePlayer(receive:(event:PlayerEvent)=>void) {
  const id = Array.from(crypto.getRandomValues(new Uint8Array(16)), x => x.toString(16).padStart(2,'0')).join('');
  const channel = new BroadcastChannel('tg-player-' + id);
  const command = (action:string) => emitTo('main','player-window',[action,id]);
  let disposed = false, ready = false, pinned = false;
  const send = (data:object) => { if (!disposed) channel.postMessage(data); };
  const finished = () => { if (!disposed) receive({type:'closed'} as PlayerEvent); };
  const timer = window.setTimeout(finished, 10000);
  channel.onmessage = ({data}) => {
    if (disposed) return;
    if (data.type === 'ready') {
      clearTimeout(timer);
      if (ready) return finished(); // reload: revoke the old lease
      ready = true;
    }
    if (data.type === 'pin') void command(pinned ? 'unpin' : 'pin').catch(finished);
    else receive(data);
  };
  const subscriptions = [
    listen<string>('player-closed', e => { if (e.payload === id) finished(); }),
    listen<[string,boolean]>('player-pinned', e => {
      if (e.payload[0] !== id) return;
      pinned = e.payload[1];
      send({pinned});
    }),
  ];
  void Promise.all(subscriptions).then(() => { if (!disposed) return command('open'); }).catch(finished);
  return {send, dispose() {
    if (disposed) return;
    send({stop:true});
    disposed = true;
    clearTimeout(timer);
    channel.close();
    for (const sub of subscriptions) void sub.then(off => off()).catch(()=>{});
    void command('destroy').catch(()=>{});
  }};
}
