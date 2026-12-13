import * as THREE from 'three';
import type { Lm } from './protocol';

/**
 * Pegada da raquete em relação à mão. Com três pontos da mão (punho, base do
 * indicador e base do mindinho) monta um referencial: `u` vai do punho para o
 * indicador, `v` vai para o lado do polegar e `n` é a normal da palma. O
 * centro da lâmina fica em punho + (a·u + b·v) x comprimento da mão. Os
 * números (a, b) são aprendidos na calibração para a pegada de cada jogador.
 */
export interface Grip {
  a: number;
  b: number;
}

/** Pegada clássica (shakehand): lâmina ~14 cm à frente do punho, um pouco para o lado do polegar. */
export const DEFAULT_GRIP: Grip = { a: 1.45, b: 0.45 };

/** Raio da lâmina (7,9 cm) dividido pelo comprimento punho -> base do indicador (~9,5 cm). */
export const BLADE_PER_HAND = 0.83;

export interface HandFrame {
  origin: THREE.Vector3;
  u: THREE.Vector3;
  v: THREE.Vector3;
  n: THREE.Vector3;
  len: number;
}

/** Referencial da mão a partir de punho, base do indicador e base do mindinho. */
export function handFrame(wrist: THREE.Vector3, index: THREE.Vector3, pinky: THREE.Vector3): HandFrame | null {
  const u = index.clone().sub(wrist);
  const len = u.length();
  if (len < 1e-5) return null;
  u.divideScalar(len);
  const s = index.clone().sub(pinky);
  s.addScaledVector(u, -s.dot(u));
  const sl = s.length();
  if (sl < 1e-6) return null;
  const v = s.divideScalar(sl);
  const n = new THREE.Vector3().crossVectors(u, v).normalize();
  return { origin: wrist.clone(), u, v, n, len };
}

/** Ponto da imagem em unidades da largura (y corrigido pelo formato da imagem; z do MediaPipe já vem nessa escala). */
export function imgPoint(p: Lm, aspect: number): THREE.Vector3 {
  return new THREE.Vector3(p.x, p.y * aspect, p.z);
}

export function gripOffset(f: HandFrame, g: Grip): THREE.Vector3 {
  return f.u.clone().multiplyScalar(g.a * f.len).addScaledVector(f.v, g.b * f.len);
}

/** Centro previsto da lâmina na imagem (0..1) a partir do referencial da mão na imagem. */
export function predictImage(f: HandFrame, g: Grip, aspect: number): { x: number; y: number } {
  const p = f.origin.clone().add(gripOffset(f, g));
  return { x: p.x, y: p.y / aspect };
}

/**
 * Uma observação da pegada: resolve (a, b) para que o centro previsto caia no
 * centro da mancha da borracha. Usa só x e y da imagem (a profundidade da
 * mancha é a parte menos precisa). Mão de lado para a câmera deixa o sistema
 * mal condicionado e a amostra é descartada.
 */
export function solveGrip(f: HandFrame, target: { x: number; y: number }, aspect: number): Grip | null {
  const ux = f.u.x * f.len, uy = f.u.y * f.len;
  const vx = f.v.x * f.len, vy = f.v.y * f.len;
  const det = ux * vy - vx * uy;
  if (Math.abs(det) / (f.len * f.len) < 0.35) return null;
  const dx = target.x - f.origin.x;
  const dy = target.y * aspect - f.origin.y;
  const a = (dx * vy - vx * dy) / det;
  const b = (ux * dy - dx * uy) / det;
  if (!Number.isFinite(a) || !Number.isFinite(b)) return null;
  return { a, b };
}

function median(a: number[]): number {
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

/** Junta observações e devolve a pegada mediana quando elas concordam entre si. */
export class GripLearner {
  private as: number[] = [];
  private bs: number[] = [];

  push(g: Grip | null): void {
    // Fora disso não é uma pegada de raquete (mancha errada ou mão mal lida). Largo de propósito:
    // clássica, caneta e punho dobrado mudam bastante onde a lâmina fica em relação à mão.
    if (!g || g.a < 0.3 || g.a > 2.8 || Math.abs(g.b) > 1.8) return;
    this.as.push(g.a);
    this.bs.push(g.b);
    if (this.as.length > 400) {
      this.as.shift();
      this.bs.shift();
    }
  }

  get count(): number {
    return this.as.length;
  }

  result(min = 8): { grip: Grip; spread: number } | null {
    if (this.as.length < min) return null;
    const a = median(this.as), b = median(this.bs);
    const spread = median(this.as.map((x, i) => Math.hypot(x - a, this.bs[i] - b)));
    if (spread > 0.45) return null;
    return { grip: { a, b }, spread };
  }
}

/**
 * Mão do MediaPipe Hands mais perto do punho da raquete (a etiqueta
 * Left/Right do MediaPipe não é confiável sem espelho).
 */
export function pickHand<H extends { image: Lm[] }>(hands: H[], wrist: { x: number; y: number } | undefined, maxDist = 0.14): H | null {
  if (!wrist || !hands.length) return null;
  let best: H | null = null;
  let bd = maxDist;
  for (const h of hands) {
    if (!h.image.length) continue;
    const d = Math.hypot(h.image[0].x - wrist.x, h.image[0].y - wrist.y);
    if (d < bd) {
      bd = d;
      best = h;
    }
  }
  return best;
}
