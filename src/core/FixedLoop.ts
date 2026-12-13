/**
 * Laço com passo fixo e interpolação (padrão "Fix Your Timestep", G. Fiedler).
 * A simulação avança sempre em `dt` constante; a renderização recebe `alpha`
 * (0..1) para interpolar entre o estado anterior e o atual.
 */
export interface FixedLoopOptions {
  dt: number;
  /** Limite de passos por quadro para evitar a "espiral da morte". */
  maxStepsPerFrame?: number;
  step: (dt: number, tick: number) => void;
  render: (alpha: number, frameMs: number, steps: number) => void;
}

export class FixedLoop {
  private accumulator = 0;
  private last = 0;
  private tick = 0;
  private running = false;
  private rafId = 0;
  private readonly maxSteps: number;

  constructor(private readonly opts: FixedLoopOptions) {
    this.maxSteps = opts.maxStepsPerFrame ?? 12;
  }

  /** Avança o laço manualmente (usado nos testes e pelo requestAnimationFrame). */
  advance(nowMs: number): number {
    if (this.last === 0) this.last = nowMs;
    let frameMs = nowMs - this.last;
    this.last = nowMs;
    if (frameMs > 250) frameMs = 250; // aba em segundo plano
    this.accumulator += frameMs / 1000;
    let steps = 0;
    while (this.accumulator >= this.opts.dt && steps < this.maxSteps) {
      this.opts.step(this.opts.dt, this.tick++);
      this.accumulator -= this.opts.dt;
      steps++;
    }
    if (steps === this.maxSteps) this.accumulator = 0;
    this.opts.render(this.accumulator / this.opts.dt, frameMs, steps);
    return steps;
  }

  start(): void {
    if (this.running) return;
    this.running = true;
    this.last = 0;
    const frame = (t: number) => {
      if (!this.running) return;
      this.advance(t);
      this.rafId = requestAnimationFrame(frame);
    };
    this.rafId = requestAnimationFrame(frame);
  }

  stop(): void {
    this.running = false;
    cancelAnimationFrame(this.rafId);
  }

  get ticks(): number {
    return this.tick;
  }
}
