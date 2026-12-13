/**
 * Filtro de Kalman de aceleração constante, um por eixo. Acompanha golpes que
 * aceleram de 0 a vários m/s em 0,2 s (o One Euro atrasava ~20 cm nesse caso)
 * e estima velocidade e aceleração para prever onde a raquete está "agora",
 * compensando o atraso da câmera e da análise.
 *
 * Estado: posição, velocidade e aceleração. O ruído do processo é um "tranco"
 * (jerk) branco; quando a medida foge muito da previsão (início de golpe), o
 * filtro aumenta o tranco por alguns quadros para alcançar a raquete.
 */
export class MotionAxis {
  p = 0;
  v = 0;
  a = 0;
  // Covariância (simétrica 3x3).
  private P = [1, 0, 0, 0, 1, 0, 0, 0, 1];
  private t = -1;
  private boost = 0;
  ready = false;

  constructor(
    /** Desvio da medida de posição (m). */
    public sigma: number,
    /** Densidade do tranco (m²/s⁵). */
    public jerk: number,
    /** Medida fora do previsto (em desvios²) que indica começo de golpe. */
    public boostAt = 9,
    /** Quanto o tranco aumenta nesse caso. */
    public boostGain = 30,
  ) {}

  reset(): void {
    this.ready = false;
    this.t = -1;
    this.p = this.v = this.a = 0;
    this.boost = 0;
  }

  private predict(dt: number, q: number): void {
    const [p00, p01, p02, , p11, p12, , , p22] = this.P;
    const dt2 = dt * dt, dt3 = dt2 * dt, dt4 = dt3 * dt, dt5 = dt4 * dt;
    // x = F x
    this.p += this.v * dt + 0.5 * this.a * dt2;
    this.v += this.a * dt;
    // P = F P F' + Q
    const h = 0.5 * dt2;
    const a00 = p00 + 2 * dt * p01 + 2 * h * p02 + dt2 * p11 + 2 * dt * h * p12 + h * h * p22;
    const a01 = p01 + dt * p02 + dt * p11 + (dt2 + h) * p12 + dt * h * p22;
    const a02 = p02 + dt * p12 + h * p22;
    const a11 = p11 + 2 * dt * p12 + dt2 * p22;
    const a12 = p12 + dt * p22;
    const a22 = p22;
    const n00 = a00 + (q * dt5) / 20, n01 = a01 + (q * dt4) / 8, n02 = a02 + (q * dt3) / 6;
    const n11 = a11 + (q * dt3) / 3, n12 = a12 + (q * dt2) / 2, n22 = a22 + q * dt;
    this.P = [n00, n01, n02, n01, n11, n12, n02, n12, n22];
  }

  update(z: number, t: number, sigma = this.sigma): number {
    if (!this.ready) {
      this.p = z;
      this.v = 0;
      this.a = 0;
      const s2 = sigma * sigma;
      this.P = [s2, 0, 0, 0, 4, 0, 0, 0, 400];
      this.t = t;
      this.ready = true;
      return this.p;
    }
    const dt = Math.min(0.25, Math.max(1e-3, t - this.t));
    this.t = t;
    const q = this.jerk * (1 + this.boostGain * this.boost);
    this.predict(dt, q);
    const r = sigma * sigma;
    const [p00, p01, p02] = this.P;
    const s = p00 + r;
    const innov = z - this.p;
    // Medida muito fora do previsto: começou ou mudou um golpe. Solta o filtro por uns quadros.
    const nis = (innov * innov) / s;
    this.boost = nis > this.boostAt ? 1 : this.boost * 0.5;
    const k0 = p00 / s, k1 = p01 / s, k2 = p02 / s;
    this.p += k0 * innov;
    this.v += k1 * innov;
    this.a += k2 * innov;
    const P = this.P;
    // P = (I - K H) P
    const q00 = P[0] - k0 * P[0], q01 = P[1] - k0 * P[1], q02 = P[2] - k0 * P[2];
    const q11 = P[4] - k1 * P[1], q12 = P[5] - k1 * P[2];
    const q22 = P[8] - k2 * P[2];
    this.P = [q00, q01, q02, q01, q11, q12, q02, q12, q22];
    if (this.a > 300) this.a = 300;
    if (this.a < -300) this.a = -300;
    return this.p;
  }

  /** Posição prevista `dt` segundos depois da última medida (aceleração limitada na extrapolação). */
  at(dt: number): number {
    const a = Math.max(-120, Math.min(120, this.a));
    return this.p + this.v * dt + 0.5 * a * dt * dt;
  }

  velAt(dt: number): number {
    const a = Math.max(-120, Math.min(120, this.a));
    return this.v + a * dt;
  }
}

export class MotionFilter3 {
  readonly x: MotionAxis;
  readonly y: MotionAxis;
  readonly z: MotionAxis;
  constructor(sigmaXY: number, sigmaZ: number, jerk: number) {
    this.x = new MotionAxis(sigmaXY, jerk);
    this.y = new MotionAxis(sigmaXY, jerk);
    this.z = new MotionAxis(sigmaZ, jerk);
  }
  update(x: number, y: number, z: number, t: number, sxy?: number, sz?: number): [number, number, number] {
    return [this.x.update(x, t, sxy), this.y.update(y, t, sxy), this.z.update(z, t, sz)];
  }
  reset(): void {
    this.x.reset();
    this.y.reset();
    this.z.reset();
  }
}
