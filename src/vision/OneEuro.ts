/**
 * Filtro One Euro (Casiez, Roussel e Vogel, CHI 2012): suaviza o tremido
 * quando a mão está parada e quase não atrasa quando ela se move rápido.
 */
export class OneEuro {
  private x: number | null = null;
  private dx = 0;
  private tPrev = 0;

  constructor(
    public minCutoff = 1.2,
    public beta = 0.6,
    public dCutoff = 1.0,
  ) {}

  private static alpha(cutoff: number, dt: number): number {
    const tau = 1 / (2 * Math.PI * cutoff);
    return 1 / (1 + tau / dt);
  }

  reset(): void {
    this.x = null;
    this.dx = 0;
  }

  /** `t` em segundos. */
  filter(value: number, t: number): number {
    if (this.x === null) {
      this.x = value;
      this.tPrev = t;
      return value;
    }
    const dt = Math.max(1e-4, t - this.tPrev);
    this.tPrev = t;
    const rawDx = (value - this.x) / dt;
    this.dx += OneEuro.alpha(this.dCutoff, dt) * (rawDx - this.dx);
    const cutoff = this.minCutoff + this.beta * Math.abs(this.dx);
    this.x += OneEuro.alpha(cutoff, dt) * (value - this.x);
    return this.x;
  }

  get velocity(): number {
    return this.dx;
  }
}

export class OneEuro3 {
  readonly fx: OneEuro;
  readonly fy: OneEuro;
  readonly fz: OneEuro;
  constructor(minCutoff = 1.2, beta = 0.6) {
    this.fx = new OneEuro(minCutoff, beta);
    this.fy = new OneEuro(minCutoff, beta);
    this.fz = new OneEuro(minCutoff, beta);
  }
  filter(x: number, y: number, z: number, t: number): [number, number, number] {
    return [this.fx.filter(x, t), this.fy.filter(y, t), this.fz.filter(z, t)];
  }
  reset(): void {
    this.fx.reset();
    this.fy.reset();
    this.fz.reset();
  }
}
