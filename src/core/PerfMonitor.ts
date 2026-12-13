/** Mede FPS e tempo de quadro com média móvel. Não inventa valores: só o que foi medido. */
export class PerfMonitor {
  private samples: number[] = [];
  constructor(private readonly window = 60) {}

  push(frameMs: number): void {
    if (frameMs <= 0) return;
    this.samples.push(frameMs);
    if (this.samples.length > this.window) this.samples.shift();
  }

  get frameMs(): number {
    if (this.samples.length === 0) return 0;
    return this.samples.reduce((a, b) => a + b, 0) / this.samples.length;
  }

  get fps(): number {
    const ms = this.frameMs;
    return ms > 0 ? 1000 / ms : 0;
  }
}
