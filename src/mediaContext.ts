import {createContext,useContext} from 'react';
import type {Row} from './desktop';
import type {GroupPlayback} from './candidateModel';
export type MediaActions={
  scope:string;proxy:string;
  open:(row:Row,rows:Row[],group?:GroupPlayback)=>void;
  toggle:(row:Row)=>void; favorite:(row:Row)=>boolean;
  progress:(row:Row)=>number;position:(row:Row)=>number;
  record:(row:Row,seconds:number,duration:number)=>void;
  download:(rows:Row[],variantId?:string)=>Promise<import('./desktop').EnqueueResult>;
  local:(row:Row)=>boolean;folder:(row:Row)=>void;
  hover:(row?:Row,element?:HTMLElement,boundary?:HTMLElement)=>void;
};
export const MediaContext=createContext<MediaActions|null>(null);
export function useMedia(){const actions=useContext(MediaContext);if(!actions)throw new Error('媒体工作区未挂载');return actions}
