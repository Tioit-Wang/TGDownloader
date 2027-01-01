interface BufferStatus {
  level:number; target:number; ahead:number; enhanced:boolean; reserve:number;
}
interface MpvSurface {
  control(action: 'pause' | 'seek' | 'mute' | 'volume' | 'speed' | 'skipBuffer', value: number): void;
  measure(bytesPerSecond:number):void;
  dispose(): void;
}
interface Window {
  tgdPlayerIdle?: (root: HTMLElement, stage: HTMLElement) => () => void;
  tgdMpv?: {
    open(canvas: HTMLCanvasElement, options: {
      id: number; start: number; volume: number; muted: boolean; speed: number; paused: boolean;
      remote?:boolean; bytes?:number; bitrate?:number; level?:number; throughput?:number;
    }, update: (frame: {
      position: number; duration: number; bufferedUntil: number; paused: boolean;
      waiting: boolean; ended: boolean; first: boolean; adaptive?:BufferStatus;
    }) => void, fallback: () => void): MpvSurface;
  };
}
