/**
 * Quadros intermediários da raquete no modo 2D. A câmera dá de 15 a 30
 * posições por segundo; a tela desenha 60 ou mais. Entre duas posições
 * medidas, este módulo calcula onde desenhar a raquete a cada passo.
 *
 * A raquete é desenhada num instante um pouco atrás da última medida (o
 * atraso da câmera mais uma fração do intervalo entre quadros). Antes da
 * última medida, a posição liga as medidas por uma curva de Hermite com as
 * velocidades do filtro; depois dela (quando a fração é menor que 1), segue a
 * velocidade da última medida por no máximo um intervalo.
 *
 * Quando chega uma medida nova, a curva muda um pouco (a previsão nunca é
 * perfeita). Em vez de pular, a raquete guarda a diferença entre onde estava
 * e a curva nova e desfaz essa diferença aos poucos, em um intervalo entre
 * quadros (no mínimo 50 ms). A raquete segue a curva nova desde o primeiro
 * passo, então não sai da trajetória nem passa do ponto por causa da mistura.
 *
 * - 'interpolacao' (fração 1): só liga medidas reais; um quadro atrás.
 * - 'auto' (fração 0,5): meio quadro atrás, meio quadro de previsão.
 * - 'previsao' (fração 0): sem atraso extra; passa mais do ponto ao parar.
 * - 'degraus': como era até a 1.3.1 (vai até a última medida e espera a próxima).
 *
 * O jogo só usa medidas reais da câmera; o que muda é como o caminho entre
 * elas é desenhado. A raquete desenhada é a que bate na bola.
 */
import { OneEuro } from '../../vision/OneEuro';

export type SmoothMode = 'auto' | 'previsao' | 'interpolacao' | 'degraus';

/** Amostra do filtro: posição e velocidade (m, m/s) medidas no instante t (s, captura), recebida em `at` (s, relógio). */
export interface SmoothSample {
  t: number;
  at: number;
  x: number;
  y: number;
  vx: number;
  vy: number;
}

/** Fração do intervalo entre quadros que a raquete fica atrás da última medida, por modo. */
export const SMOOTH_DELAY: Record<Exclude<SmoothMode, 'degraus'>, number> = { interpolacao: 1, auto: 0.5, previsao: 0 };
/**
 * Filtro 1€ na saída (parada = corta o tremido; rápida = quase sem atraso).
 * Escolhido na simulação com ruído de webcam: 2,5 Hz parada, +10 Hz por m/s.
 */
export const SMOOTH_CALM = { minCutoff: 2.5, beta: 10 };
/** Tempo mínimo para desfazer a diferença quando chega uma medida (s). */
const BLEND = 0.05;
/** Constante de tempo do modo antigo (s). */
const STEP_TAU = 0.035;
/** Acima deste intervalo sem medida (s), a raquete recomeça a curva de onde está. */
const MAX_GAP = 0.25;

export class Smoother2D {
  mode: SmoothMode = 'auto';
  x = 0;
  y = 0;
  /**
   * Calma quando parada (filtro 1€ na saída): corta o tremido da raquete
   * parada e quase não atrasa quando ela anda rápido. null = desligado.
   */
  calm: { minCutoff: number; beta: number } | null = SMOOTH_CALM;
  private ox = new OneEuro(1, 0);
  private oy = new OneEuro(1, 0);
  private hist: SmoothSample[] = [];
  /** Posição na curva antes da calma, no último passo desenhado. */
  private cx = 0;
  private cy = 0;
  /** Instante (relógio) do último passo desenhado; -1 = nenhum. */
  private lastNow = -1;
  /** Diferença a desfazer desde a última medida (curva nova x onde a raquete estava). */
  private off: { at: number; x: number; y: number } | null = null;
  /** Chegou medida nova desde o último passo. */
  private fresh = false;
  /** Já tem uma posição desenhada (reset ou primeira medida). */
  private placed = false;

  /** Começa parado em (x, y) (centralização, recomeço). */
  reset(x: number, y: number): void {
    this.x = this.cx = x;
    this.y = this.cy = y;
    this.hist = [];
    this.off = null;
    this.fresh = false;
    this.lastNow = -1;
    this.placed = true;
    this.ox.reset();
    this.oy.reset();
  }

  /** Nova medida do filtro. */
  push(s: SmoothSample): void {
    const last = this.hist[this.hist.length - 1];
    if (last && s.t <= last.t) return;
    // Raquete sumiu por um tempo: a curva não liga medidas tão distantes.
    if (last && s.t - last.t > MAX_GAP) this.hist = [];
    if (!this.placed) {
      this.x = this.cx = s.x;
      this.y = this.cy = s.y;
      this.placed = true;
    }
    this.hist.push(s);
    if (this.hist.length > 6) this.hist.shift();
    this.fresh = true;
  }

  /** Intervalo típico entre medidas (s), entre 1/60 e 1/8. */
  interval(): number {
    const h = this.hist;
    if (h.length < 2) return 1 / 30;
    const d: number[] = [];
    for (let i = 1; i < h.length; i++) d.push(h[i].t - h[i - 1].t);
    d.sort((a, b) => a - b);
    return Math.min(1 / 8, Math.max(1 / 60, d[Math.floor(d.length / 2)]));
  }

  /** Posição da curva medida no instante de captura `tau` (Hermite entre medidas; depois da última, segue a velocidade dela). */
  private curve(tau: number, D: number, out: { x: number; y: number }): void {
    const h = this.hist;
    const last = h[h.length - 1];
    if (tau >= last.t) {
      const e = Math.min(tau - last.t, D);
      out.x = last.x + last.vx * e;
      out.y = last.y + last.vy * e;
      return;
    }
    let i = h.length - 1;
    while (i > 0 && h[i - 1].t > tau) i--;
    if (i === 0) {
      out.x = h[0].x;
      out.y = h[0].y;
      return;
    }
    const a = h[i - 1], b = h[i];
    const T = b.t - a.t;
    const u = Math.min(1, Math.max(0, (tau - a.t) / T));
    const u2 = u * u, u3 = u2 * u;
    const h00 = 2 * u3 - 3 * u2 + 1, h10 = u3 - 2 * u2 + u, h01 = -2 * u3 + 3 * u2, h11 = u3 - u2;
    out.x = h00 * a.x + h10 * T * a.vx + h01 * b.x + h11 * T * b.vx;
    out.y = h00 * a.y + h10 * T * a.vy + h01 * b.y + h11 * T * b.vy;
  }

  /** Onde desenhar a raquete no instante `now` (s, relógio). */
  update(now: number, dt: number): void {
    const h = this.hist;
    const prev = this.lastNow;
    this.lastNow = now;
    if (!h.length) return;
    const last = h[h.length - 1];
    if (this.mode === 'degraus') {
      const k = 1 - Math.exp(-dt / STEP_TAU);
      this.x += (last.x - this.x) * k;
      this.y += (last.y - this.y) * k;
      this.fresh = false;
      return;
    }
    const D = this.interval();
    const back = last.at - last.t + SMOOTH_DELAY[this.mode] * D;
    const q = { x: 0, y: 0 };
    if (this.fresh) {
      // Medida nova: guarda a diferença entre onde a raquete estava (no passo
      // anterior) e a curva nova naquele mesmo instante.
      const t0 = prev >= 0 ? Math.max(prev, now - dt) : now;
      this.curve(t0 - back, D, q);
      this.off = { at: t0, x: this.cx - q.x, y: this.cy - q.y };
      this.fresh = false;
    }
    this.curve(now - back, D, q);
    let x = q.x, y = q.y;
    const o = this.off;
    const span = Math.max(BLEND, D);
    if (o && now - o.at < span) {
      const k = Math.max(0, now - o.at) / span;
      const keep = 1 - k * k * (3 - 2 * k);
      x += o.x * keep;
      y += o.y * keep;
    } else this.off = null;
    this.cx = x;
    this.cy = y;
    if (this.calm) {
      this.ox.minCutoff = this.oy.minCutoff = this.calm.minCutoff;
      this.ox.beta = this.oy.beta = this.calm.beta;
      x = this.ox.filter(x, now);
      y = this.oy.filter(y, now);
    }
    this.x = x;
    this.y = y;
  }
}
