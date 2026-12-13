import * as THREE from 'three';
import type { Blob } from '../../src/vision/ColorSegmenter';
import type { FrameResult, HandResult, Lm, PoseResult } from '../../src/vision/protocol';
import { DEFAULT_PROFILE, expectedBladeMajor, type CalibrationProfile } from '../../src/vision/profile';
import { BASE_Z } from '../../src/vision/HumanTrackingEngine';
import { DEFAULT_GRIP, type Grip } from '../../src/vision/GripModel';

/**
 * Câmera sintética: um jogador de frente para uma webcam de 62° a 2 m, com
 * pose (33 pontos), mão (21 pontos) e mancha da borracha geradas a partir de
 * uma raquete colocada no espaço do jogo. Serve para testar o rastreamento
 * inteiro com números conhecidos (a webcam real não roda no contêiner).
 */
export const IMG_W = 640;
export const IMG_H = 360;
export const ASPECT = IMG_H / IMG_W;
export const HFOV = 62;
const TAN = Math.tan((HFOV * Math.PI) / 360);
export const fxAt = (d: number) => 2 * d * TAN;
/** Quadril na câmera: imagem (0,5; 0,62) a 2 m. */
export const HIPS_CAM = new THREE.Vector3(0, 0.12 * fxAt(2) * ASPECT, 2);
export const HIPS_GAME = new THREE.Vector3(0, 0.93, BASE_Z);
export const HAND_LEN = 0.095;

export function synthProfile(over: Partial<CalibrationProfile> = {}): CalibrationProfile {
  return {
    ...DEFAULT_PROFILE,
    d0: 2,
    shoulder0: 0.16,
    x0: 0.5,
    hfov: HFOV,
    hipHeight: 0.93,
    paddleWrist: 16,
    forehand: 'red',
    palmSign: 1,
    bladeMajor0: expectedBladeMajor(2, HFOV),
    yOffset: 0,
    reach: 1,
    steps: {},
    ...over,
  };
}

/** Ponto do jogo -> câmera (x direita, y para baixo, z para longe). */
export function gameToCam(g: THREE.Vector3): THREE.Vector3 {
  return new THREE.Vector3(-(g.x - HIPS_GAME.x), -(g.y - HIPS_GAME.y), g.z - HIPS_GAME.z).add(HIPS_CAM);
}
const dirToCam = (d: THREE.Vector3) => new THREE.Vector3(-d.x, -d.y, d.z);

export function project(p: THREE.Vector3): { x: number; y: number } {
  const f = fxAt(p.z);
  return { x: 0.5 + p.x / f, y: 0.5 + p.y / (f * ASPECT) };
}

export interface SynthPaddle {
  /** Centro da lâmina (jogo). */
  center: THREE.Vector3;
  /** Normal da face vermelha = forehand (jogo). */
  normal: THREE.Vector3;
  /** Direção da mão (punho -> dedos) no jogo; padrão: para cima. */
  up?: THREE.Vector3;
  grip?: Grip;
}

export interface SynthOpts {
  t: number;
  /** O MediaPipe Hands achou a mão (padrão: sim). */
  hand?: boolean;
  handScore?: number;
  /** Visibilidade dos pontos da mão no Pose (18/20/22 ou 17/19/21). */
  poseHandVis?: number;
  wristVis?: number;
  /** Mancha da borracha: true = a face virada para a câmera; ou uma mancha pronta. */
  blob?: boolean | Blob;
  /** Manchas falsas (roupa, parede). */
  distractors?: { face: 'red' | 'black'; blob: Blob }[];
  /** Ruído dos pontos na imagem (fração da largura). */
  noise?: number;
  rng?: () => number;
  /** Sem pose (corpo não detectado neste quadro). */
  noPose?: boolean;
}

function gauss(rng: () => number): number {
  const u = Math.max(1e-9, rng()), v = rng();
  return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
}

export function makeBlob(cx: number, cy: number, major: number, minor: number, extra: Partial<Blob> = {}): Blob {
  return {
    cx,
    cy,
    area: Math.PI * major * minor,
    major,
    minor,
    angle: 0,
    fill: 0.78,
    solidity: 0.95,
    bbox: [cx - major / 320, cy - minor / 180, cx + major / 320, cy + minor / 180],
    ...extra,
  };
}

/** Pontos da raquete e da mão na câmera para uma raquete no jogo. */
export function handGeometry(p: SynthPaddle) {
  const g = p.grip ?? DEFAULT_GRIP;
  const c = gameToCam(p.center);
  const palmCam = dirToCam(p.normal).normalize();
  const nf = palmCam.clone().negate(); // u x v (mão direita, palmSign 1)
  const upCam = dirToCam(p.up ?? new THREE.Vector3(0, 1, 0));
  const u = upCam.clone().addScaledVector(nf, -upCam.dot(nf)).normalize();
  const v = new THREE.Vector3().crossVectors(nf, u).normalize();
  const L = HAND_LEN;
  const wrist = c.clone().addScaledVector(u, -g.a * L).addScaledVector(v, -g.b * L);
  const at = (a: number, b: number) => wrist.clone().addScaledVector(u, a * L).addScaledVector(v, b * L);
  const pts: THREE.Vector3[] = [
    wrist,
    at(0.25, 0.45), at(0.45, 0.75), at(0.6, 0.95), at(0.75, 1.1), // polegar
    at(1, 0), at(1.35, 0), at(1.6, 0), at(1.8, 0), // indicador
    at(0.97, -0.25), at(1.35, -0.25), at(1.62, -0.25), at(1.85, -0.25), // médio
    at(0.9, -0.48), at(1.25, -0.48), at(1.5, -0.48), at(1.7, -0.48), // anelar
    at(0.8, -0.7), at(1.05, -0.7), at(1.25, -0.7), at(1.4, -0.7), // mindinho
  ];
  return { c, u, v, nf, palmCam, wrist, pts };
}

export function synthFrame(p: SynthPaddle, o: SynthOpts): FrameResult {
  const rng = o.rng ?? Math.random;
  const noise = o.noise ?? 0;
  const jit = (k = 1) => (noise ? gauss(rng) * noise * k : 0);
  const geo = handGeometry(p);
  const { c, pts, wrist, palmCam } = geo;
  const img = (q: THREE.Vector3, ref: number, k = 1): Lm => {
    const pr = project(q);
    return { x: pr.x + jit(k), y: pr.y + jit(k) / ASPECT, z: (q.z - ref) / fxAt(ref) };
  };
  // Mão.
  const hands: HandResult[] = [];
  if (o.hand ?? true) {
    const mean = pts.reduce((s, q) => s.add(q), new THREE.Vector3()).divideScalar(pts.length);
    hands.push({
      image: pts.map((q) => img(q, wrist.z)),
      world: pts.map((q) => ({ x: q.x - mean.x, y: q.y - mean.y, z: q.z - mean.z })),
      label: 'Left',
      score: o.handScore ?? 0.9,
    });
  }
  // Corpo.
  let pose: PoseResult | null = null;
  if (!o.noPose) {
    const cam: (THREE.Vector3 | null)[] = Array.from({ length: 33 }, () => null);
    const vis = new Array(33).fill(0.2);
    const H = HIPS_CAM;
    const set = (i: number, q: THREE.Vector3, v = 0.95) => {
      cam[i] = q;
      vis[i] = v;
    };
    const sx = 0.16 * fxAt(2) / 2;
    set(0, new THREE.Vector3(0, H.y - 0.62, 2));
    set(11, new THREE.Vector3(sx, H.y - 0.48, 2));
    set(12, new THREE.Vector3(-sx, H.y - 0.48, 2));
    set(13, new THREE.Vector3(sx + 0.06, H.y - 0.25, 2.02));
    set(15, new THREE.Vector3(sx + 0.08, H.y - 0.05, 1.98));
    set(17, new THREE.Vector3(sx + 0.09, H.y + 0.02, 1.98), 0.8);
    set(19, new THREE.Vector3(sx + 0.07, H.y + 0.03, 1.98), 0.8);
    set(21, new THREE.Vector3(sx + 0.06, H.y + 0.01, 1.97), 0.8);
    const wv = o.wristVis ?? 0.95;
    set(16, wrist.clone(), wv);
    set(14, wrist.clone().add(new THREE.Vector3(0.05, 0.22, 0.08)), Math.min(0.95, wv + 0.1));
    const hv = o.poseHandVis ?? 0.9;
    set(18, pts[17].clone(), hv);
    set(20, pts[5].clone(), hv);
    set(22, pts[2].clone(), hv);
    set(23, new THREE.Vector3(0.1, H.y, 2));
    set(24, new THREE.Vector3(-0.1, H.y, 2));
    set(25, new THREE.Vector3(0.11, H.y + 0.45, 2));
    set(26, new THREE.Vector3(-0.11, H.y + 0.45, 2));
    set(27, new THREE.Vector3(0.12, H.y + 0.85, 2));
    set(28, new THREE.Vector3(-0.12, H.y + 0.85, 2));
    const image: Lm[] = [], world: Lm[] = [];
    for (let i = 0; i < 33; i++) {
      const q = cam[i] ?? new THREE.Vector3(0, H.y, 2);
      const l = img(q, H.z, 2);
      image.push({ ...l, v: vis[i] });
      world.push({ x: q.x - H.x, y: q.y - H.y, z: q.z - H.z, v: vis[i] });
    }
    pose = { image, world };
  }
  // Borracha.
  const cands: { a: Blob[]; b: Blob[] } = { a: [], b: [] };
  if (o.blob) {
    const pr = project(c);
    const major = (0.079 / fxAt(c.z)) * 320;
    const b = typeof o.blob === 'object' ? o.blob : makeBlob(pr.x, pr.y, major, major * Math.max(0.05, Math.abs(palmCam.z)));
    // Normal da palma para a câmera (-z) = forehand (vermelha) visível.
    (palmCam.z < 0 ? cands.a : cands.b).push(b);
  }
  for (const d of o.distractors ?? []) (d.face === 'red' ? cands.a : cands.b).push(d.blob);
  return {
    type: 'result',
    id: 1,
    t: o.t * 1000,
    width: IMG_W,
    height: IMG_H,
    pose,
    hands,
    blobs: { a: cands.a[0] ?? null, b: cands.b[0] ?? null },
    cands,
    handCrop: true,
    ms: { pose: 12, hand: 8, seg: 2, total: 22 },
  };
}

/** Gerador fixo (os testes dão sempre o mesmo resultado). */
export function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
