import * as THREE from 'three';
import { MotionAxis } from '../../vision/MotionFilter';
import { MEAS, type PaddleState } from '../../vision/PaddleTrackingEngine';
import type { BodyState } from '../../vision/HumanTrackingEngine';

const clamp = THREE.MathUtils.clamp;

/** Largura real dos ombros (m) pela altura da pessoa (~23% da altura). */
export function shoulderMeters(heightCm = 175): number {
  return clamp(heightCm * 0.0023, 0.3, 0.46);
}

/** O que o modo 2D usa do perfil da calibração. */
export interface Pointer2DProfile {
  paddleWrist: 15 | 16;
  heightCm?: number;
  reach?: number;
  forehand?: 'red' | 'black';
}

/** Referência da centralização: o ponto da imagem que vira o meio da linha e a escala do corpo. */
export interface Ref2D {
  /** Centro da lâmina na imagem quando a raquete ficou parada (0..1). */
  cx: number;
  cy: number;
  /** Largura dos ombros na imagem (unidades da largura). */
  s: number;
  aspect: number;
  noseY: number;
}

/** Raquete parada por este tempo (s) para centralizar. */
export const HOLD_2D = 0.5;
/** "Parada" = abaixo desta velocidade (m/s). */
export const STILL_2D = 0.35;
/**
 * Janela do golpe (s): a força e o efeito vêm do pico de velocidade nela.
 * Curta para pegar a batida (a ida da raquete), não a corrida até a bola.
 */
export const SWING_WINDOW = 0.18;

/**
 * Modo 2D da câmera: a raquete segue a raquete de verdade NA IMAGEM (para os
 * lados e para cima), como um ponteiro. É o que uma webcam mede bem: a posição
 * da borracha e da mão na imagem erra poucos pixels, enquanto a profundidade e
 * a inclinação erram muito. A escala vem da largura dos ombros (visíveis mesmo
 * de perto, sem quadril na imagem) e da altura da pessoa: mover a raquete
 * 30 cm move a raquete do jogo 30 cm (vezes o alcance escolhido).
 * - Face: a cor que a câmera vê é a face virada para a mesa (a câmera fica
 *   atrás da mesa, de frente para o jogador).
 * - Giro da lâmina: a direção do punho até o centro da lâmina na imagem.
 * - Golpe: velocidade medida da raquete na imagem (pico nos últimos 0,18 s).
 */
export class Pointer2D {
  ref: Ref2D | null = null;
  private fx = new MotionAxis(0.016, 1000);
  private fy = new MotionAxis(0.016, 1000);
  /** Tempo da última amostra usada (s). */
  lastT = -1;
  /** Posição filtrada (m, jogo: x lateral, y altura). */
  readonly pos: THREE.Vector2;
  readonly vel = new THREE.Vector2();
  /** Posições filtradas recentes, para o pico de velocidade do golpe. */
  private hist: { t: number; x: number; y: number }[] = [];
  /** Face virada para a mesa (a que a câmera vê). */
  faceToTable: 'red' | 'black';
  private faceVotes = 0;
  /** Do cabo para a ponta (jogo). */
  readonly up = new THREE.Vector3(0, 1, 0.1).normalize();
  /** Meio dos ombros no jogo (x), quando há referência. */
  bodyX: number | null = null;
  /** Quanto a cabeça desceu desde a centralização (m, positivo = agachou). */
  crouch = 0;
  /** Mão livre no jogo (x, altura) e sua velocidade. */
  free: { p: THREE.Vector2; v: THREE.Vector2; t: number } | null = null;
  // Centralização.
  private hold: { since: number; xs: number[]; ys: number[]; ss: number[]; nose: number[]; aspect: number } | null = null;
  private prevImg: { x: number; y: number; t: number } | null = null;

  constructor(
    private readonly home: THREE.Vector3,
    private readonly prof: () => Pointer2DProfile,
    private readonly gain: () => number,
  ) {
    this.pos = new THREE.Vector2(home.x, home.y);
    this.faceToTable = prof().forehand ?? 'red';
  }

  /** Metros por unidade de largura da imagem, na distância do corpo. */
  metersPerUnit(): number {
    const r = this.ref;
    if (!r) return 0;
    return (shoulderMeters(this.prof().heightCm) / Math.max(0.02, r.s)) * this.gain();
  }

  /** Converte um ponto da imagem (0..1) para lado e altura no jogo. */
  map(ix: number, iy: number, out = new THREE.Vector2()): THREE.Vector2 {
    const r = this.ref;
    if (!r) return out.set(this.home.x, this.home.y);
    const k = this.metersPerUnit();
    // A imagem não é espelhada: a direita da pessoa aparece à esquerda da imagem.
    return out.set(this.home.x - (ix - r.cx) * k, this.home.y - (iy - r.cy) * r.aspect * k);
  }

  startRecenter(): void {
    this.ref = null;
    this.hold = null;
    this.fx.reset();
    this.fy.reset();
    this.hist = [];
    this.lastT = -1;
    this.bodyX = null;
    this.free = null;
  }

  /**
   * Junta a posição da raquete parada e centraliza: aquele ponto da imagem vira
   * o meio da linha. Devolve true quando centralizou.
   */
  collectRecenter(ps: PaddleState | null, body: BodyState | null, now: number, minConfidence: number): boolean {
    if (this.ref) return true;
    const img = ps?.present ? ps.img : undefined;
    if (!img || !body?.present || !ps || ps.confidence < minConfidence) {
      this.hold = null;
      this.prevImg = null;
      return false;
    }
    const aspect = body.img.aspect ?? 9 / 16;
    const sW = Math.max(0.02, body.img.shoulderW);
    let speed = 0;
    if (this.prevImg && ps.t > this.prevImg.t) {
      const d = Math.hypot(img.x - this.prevImg.x, (img.y - this.prevImg.y) * aspect);
      speed = ((d / (ps.t - this.prevImg.t)) * shoulderMeters(this.prof().heightCm)) / sW;
    }
    this.prevImg = { x: img.x, y: img.y, t: ps.t };
    if (speed >= STILL_2D) {
      this.hold = null;
      return false;
    }
    if (!this.hold) this.hold = { since: now, xs: [], ys: [], ss: [], nose: [], aspect };
    const h = this.hold;
    h.xs.push(img.x);
    h.ys.push(img.y);
    h.ss.push(sW);
    h.nose.push(body.img.noseY);
    if (now - h.since >= HOLD_2D && h.xs.length >= 3) {
      const mean = (a: number[]) => a.reduce((s, v) => s + v, 0) / a.length;
      const med = (a: number[]) => [...a].sort((p, q) => p - q)[a.length >> 1];
      this.ref = { cx: mean(h.xs), cy: mean(h.ys), s: med(h.ss), aspect: h.aspect, noseY: mean(h.nose) };
      this.hold = null;
      return true;
    }
    return false;
  }

  /** Novo quadro analisado: atualiza posição, face, giro, corpo e mão livre. */
  update(ps: PaddleState | null, body: BodyState | null, prof: Pointer2DProfile): void {
    const r = this.ref;
    if (!r || !ps?.present || !body?.present) return;
    if (ps.t <= this.lastT) return;
    const dtS = this.lastT > 0 ? ps.t - this.lastT : 0;
    this.lastT = ps.t;
    // A escala acompanha devagar quem chega mais perto ou se afasta (só com o tronco de frente).
    if (dtS > 0 && body.img.facing && Math.abs(body.img.shoulderW - r.s) < 0.25 * r.s) {
      r.s += (body.img.shoulderW - r.s) * (1 - Math.exp(-dtS / 4));
    }
    const img = ps.img ?? ps.predicted;
    if (img) {
      const m = this.map(img.x, img.y);
      const sigma = ps.source === 'perdida' ? 0.05 : MEAS[ps.source].xy;
      this.fx.update(m.x, ps.t, sigma);
      this.fy.update(m.y, ps.t, sigma);
      this.pos.set(this.fx.p, this.fy.p);
      this.vel.set(this.fx.v, this.fy.v);
      if (this.vel.length() > 20) this.vel.setLength(20);
      this.hist.push({ t: ps.t, x: this.pos.x, y: this.pos.y });
      while (this.hist.length > 2 && ps.t - this.hist[0].t > 0.6) this.hist.shift();
      // Giro da lâmina: do punho para o centro da lâmina, na imagem.
      const w = body.img.paddleWrist;
      const dx = img.x - w.x, dy = (img.y - w.y) * r.aspect;
      if (Math.hypot(dx, dy) > 0.25 * r.s) {
        const target = new THREE.Vector3(-dx, -dy, 0.1 * Math.hypot(dx, dy)).normalize();
        this.up.lerp(target, 0.5).normalize();
      }
    }
    // Face: a cor que a câmera vê está virada para a mesa (dois quadros seguidos para trocar).
    const seen = ps.visibleFace;
    if (seen && seen !== this.faceToTable) {
      if (++this.faceVotes >= 2) {
        this.faceToTable = seen;
        this.faceVotes = 0;
      }
    } else if (seen) this.faceVotes = 0;
    else if (this.bodyX !== null) {
      // Sem cor visível: pelo lado do corpo (forehand de um lado, backhand do outro).
      const fh = prof.paddleWrist === 16 ? 1 : -1;
      const side = (this.pos.x - this.bodyX) * fh;
      const fhFace = prof.forehand ?? 'red';
      if (side > 0.08) this.faceToTable = fhFace;
      else if (side < -0.08) this.faceToTable = fhFace === 'red' ? 'black' : 'red';
    }
    // Corpo: meio dos ombros (o quadril pode estar fora da imagem quando se joga perto da câmera).
    const bx = this.map(body.img.shoulderX ?? r.cx, body.img.shoulderY ?? r.cy).x;
    this.bodyX = this.bodyX === null ? bx : this.bodyX + (bx - this.bodyX) * 0.15;
    const k = this.metersPerUnit();
    this.crouch = clamp((body.img.noseY - r.noseY) * r.aspect * k, -0.3, 0.4);
    // Mão livre (saque).
    const fw = prof.paddleWrist === 16 ? body.img.wristL : body.img.wristR;
    if ((fw.v ?? 1) > 0.3) {
      const p = this.map(fw.x, fw.y);
      if (this.free && ps.t > this.free.t) {
        const v = p.clone().sub(this.free.p).divideScalar(ps.t - this.free.t);
        this.free = { p, v: this.free.v.lerp(v, 0.6), t: ps.t };
      } else this.free = { p, v: new THREE.Vector2(), t: ps.t };
    }
  }

  /** Velocidade do golpe: o pico de velocidade da raquete na janela do golpe (m/s). */
  swing(now: number): THREE.Vector2 {
    let best = this.vel.clone();
    let bestS = best.length();
    for (let i = 1; i < this.hist.length; i++) {
      const a = this.hist[i - 1], b = this.hist[i];
      if (now - b.t > SWING_WINDOW || b.t <= a.t) continue;
      const v = new THREE.Vector2(b.x - a.x, b.y - a.y).divideScalar(b.t - a.t);
      const s = v.length();
      if (s > bestS) {
        best = v;
        bestS = s;
      }
    }
    if (bestS > 20) best.setLength(20);
    return best;
  }
}
