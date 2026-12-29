// Count only continuous, advancing playback, in wall seconds (not media seconds).
export class WatchClock {
  private key = '';
  private seconds = 0;
  private last?: {at:number; position:number};
  break() { this.last = undefined; }
  sample(key:string, position:number, rate:number, at = performance.now()) {
    if (this.key !== key) {
      this.key = key;
      this.seconds = 0;
      this.break();
    }
    const prev = this.last;
    this.last = {at, position};
    if (!prev || !(rate > 0)) return;
    const elapsed = (at - prev.at) / 1000;
    const advanced = (position - prev.position) / rate;
    if (elapsed > 0 && elapsed <= 2 && advanced > 0 && advanced <= elapsed + 0.12)
      this.seconds += Math.min(elapsed, advanced);
  }
  eligible(key:string) { return key === this.key && this.seconds >= 10; }
}
