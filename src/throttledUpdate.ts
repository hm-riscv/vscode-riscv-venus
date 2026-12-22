/** Coalesces frequent update requests into at most one send per interval. */
export class ThrottledUpdate {
  private timer: NodeJS.Timeout | undefined;
  private dirty = false;
  private disposed = false;

  constructor(private readonly send: () => void, private readonly intervalMs = 16) {}

  schedule(): void {
    if (this.disposed) { return; }
    this.dirty = true;
    if (!this.timer) {
      this.timer = setTimeout(() => { this.timer = undefined; this.flush(); }, this.intervalMs);
    }
  }

  flush(): void {
    if (this.disposed) { return; }
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
    if (this.dirty) { this.dirty = false; this.send(); }
  }

  dispose(): void {
    this.disposed = true;
    this.dirty = false;
    if (this.timer) { clearTimeout(this.timer); this.timer = undefined; }
  }
}
