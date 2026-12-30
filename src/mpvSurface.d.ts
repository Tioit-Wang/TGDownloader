// Implementation is shared with the standalone player document in public/.
interface MpvSurface {
  control(action: 'pause' | 'seek' | 'mute' | 'volume' | 'speed', value: number): void;
  dispose(): void;
}
interface Window {
  tgdMpv?: {
    open(canvas: HTMLCanvasElement, options: {
      id: number; start: number; volume: number; muted: boolean; speed: number; paused: boolean;
    }, update: (frame: {
      position: number; duration: number; bufferedUntil: number; paused: boolean;
      waiting: boolean; ended: boolean; first: boolean;
    }) => void, fallback: () => void): MpvSurface;
  };
}
