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
  /** Corpo deslocado (jogo, m) e girado no eixo vertical (rad); a raquete segue dada no jogo. */
  body?: { shift?: THREE.Vector3; yaw?: number };
  /** Ruído parecido com o de uma webcam de verdade (ver WEBCAM). */
  webcam?: WebcamState;
  /**
   * Câmera mais perto (dist, m até o quadril; padrão 2) e mais alta (up, m):
   * quem joga colado na webcam aparece só da cintura para cima. Pontos fora da
   * imagem saem como o MediaPipe faz: chutados, tremendo e com pouca visibilidade.
   */
  view?: { dist: number; up: number };
  /** Mão livre levantada (m), para o gesto do saque. */
  freeLift?: number;
}

/**
 * Ruído de uma webcam real com o MediaPipe (30 quadros/s, 640x360, jogador a
 * ~2 m): pontos do corpo tremendo na imagem, profundidade 3D do braço muito
 * pior que a de lado (ruído e deriva lenta), pontos que pulam em quadros com
 * borrão, mão que some em alguns quadros e mancha de cor que muda de tamanho
 * (dedos cobrindo, borrão) ou some.
 */
export interface WebcamNoise {
  /** Tronco na imagem (fração da largura). */
  torso: number;
  /** Braço e pontos da mão do corpo na imagem. */
  arm: number;
  /** Profundidade do braço no 3D do Pose (m): ruído por quadro e deriva lenta. */
  armZ: number;
  armZDrift: number;
  /** Chance, por quadro, de um ponto do braço pular (borrão). */
  jump: number;
  /** Mão do Hands: imagem, 3D (m) e chance de não achar a mão no quadro. */
  hand: number;
  handWorld: number;
  handMiss: number;
  /** Mancha: centro, tamanho (fração), chance de sumir e de sair cortada pelos dedos. */
  blob: number;
  blobSize: number;
  blobMiss: number;
  blobCut: number;
}

export const WEBCAM: WebcamNoise = {
  torso: 0.003,
  arm: 0.006,
  armZ: 0.05,
  armZDrift: 0.06,
  jump: 0.03,
  hand: 0.004,
  handWorld: 0.004,
  handMiss: 0.2,
  blob: 0.004,
  blobSize: 0.2,
  blobMiss: 0.2,
  blobCut: 0.25,
};

/** Estado do ruído entre quadros (deriva lenta da profundidade). */
export class WebcamState {
  drift = 0;
  private lastT = -1;
  constructor(
    readonly rng: () => number,
    readonly noise: WebcamNoise = WEBCAM,
  ) {}
  g(): number {
    return gauss(this.rng);
  }
  /** Avança a deriva (processo AR(1), ~0,4 s de memória). */
  advance(t: number): void {
    const dt = this.lastT < 0 ? 0 : Math.max(0, t - this.lastT);
    this.lastT = t;
    const k = Math.exp(-dt / 0.4);
    this.drift = this.drift * k + Math.sqrt(Math.max(0, 1 - k * k)) * this.noise.armZDrift * this.g();
  }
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
  const wc = o.webcam ?? null;
  const wn = wc?.noise;
  wc?.advance(o.t);
  const wg = () => (wc ? wc.g() : 0);
  const geo = handGeometry(p);
  const { c, pts, wrist, palmCam } = geo;
  const view = o.view;
  const toView = (q: THREE.Vector3) => (view ? new THREE.Vector3(q.x, q.y + view.up, q.z + view.dist - 2) : q);
  const img = (q0: THREE.Vector3, ref0: number, k = 1): Lm => {
    const q = toView(q0);
    const ref = view ? ref0 + view.dist - 2 : ref0;
    const pr = project(q);
    return { x: pr.x + jit(k), y: pr.y + jit(k) / ASPECT, z: (q.z - ref) / fxAt(ref) };
  };
  // Mão.
  const hands: HandResult[] = [];
  const handFound = (o.hand ?? true) && !(wn && wc!.rng() < wn.handMiss);
  if (handFound) {
    const mean = pts.reduce((s, q) => s.add(q), new THREE.Vector3()).divideScalar(pts.length);
    // Na webcam a mão inteira treme junto (recorte) e cada ponto um pouco.
    const hx = wn ? wg() * wn.hand : 0, hy = wn ? (wg() * wn.hand) / ASPECT : 0;
    hands.push({
      image: pts.map((q) => {
        const l = img(q, wrist.z);
        if (wn) {
          l.x += hx + wg() * wn.hand * 0.5;
          l.y += hy + (wg() * wn.hand * 0.5) / ASPECT;
        }
        return l;
      }),
      world: pts.map((q) => ({
        x: q.x - mean.x + (wn ? wg() * wn.handWorld : 0),
        y: q.y - mean.y + (wn ? wg() * wn.handWorld : 0),
        z: q.z - mean.z + (wn ? wg() * wn.handWorld : 0),
      })),
      label: 'Left',
      score: o.handScore ?? 0.9,
    });
  }
  // Corpo (o tronco pode andar e girar; braço e mão da raquete vêm da raquete).
  let pose: PoseResult | null = null;
  if (!o.noPose) {
    const cam: (THREE.Vector3 | null)[] = Array.from({ length: 33 }, () => null);
    const vis = new Array(33).fill(0.2);
    const shift = o.body?.shift ?? new THREE.Vector3();
    const H = HIPS_CAM.clone().add(new THREE.Vector3(-shift.x, -shift.y, shift.z));
    const yaw = o.body?.yaw ?? 0;
    const cy = Math.cos(yaw), sy = Math.sin(yaw);
    const arm = new Set([14, 16, 18, 20, 22]);
    const set = (i: number, q: THREE.Vector3, v = 0.95) => {
      cam[i] = q;
      vis[i] = v;
    };
    /** Ponto do tronco: relativo ao quadril, girado e levado para onde o corpo está. */
    const body = (x: number, y: number, z: number) => {
      const rx = x * cy - z * sy, rz = x * sy + z * cy;
      return new THREE.Vector3(H.x + rx, H.y + y, H.z + rz);
    };
    const sx = (0.16 * fxAt(2)) / 2;
    set(0, body(0, -0.62, 0));
    set(11, body(sx, -0.48, 0));
    set(12, body(-sx, -0.48, 0));
    set(13, body(sx + 0.06, -0.25, 0.02));
    set(15, body(sx + 0.08, -0.05 - (o.freeLift ?? 0), -0.02));
    set(17, body(sx + 0.09, 0.02, -0.02), 0.8);
    set(19, body(sx + 0.07, 0.03, -0.02), 0.8);
    set(21, body(sx + 0.06, 0.01, -0.03), 0.8);
    const wv = o.wristVis ?? 0.95;
    set(16, wrist.clone(), wv);
    set(14, wrist.clone().add(new THREE.Vector3(0.05, 0.22, 0.08)), Math.min(0.95, wv + 0.1));
    const hv = o.poseHandVis ?? 0.9;
    set(18, pts[17].clone(), hv);
    set(20, pts[5].clone(), hv);
    set(22, pts[2].clone(), hv);
    set(23, body(0.1, 0, 0));
    set(24, body(-0.1, 0, 0));
    set(25, body(0.11, 0.45, 0));
    set(26, body(-0.11, 0.45, 0));
    set(27, body(0.12, 0.85, 0));
    set(28, body(-0.12, 0.85, 0));
    const image: Lm[] = [], world: Lm[] = [];
    // Um quadro com borrão: todo o braço da raquete pula junto.
    const jumpArm = wn && wc!.rng() < wn.jump ? { x: wg() * 0.04, y: wg() * 0.04, z: wg() * 0.15 } : null;
    for (let i = 0; i < 33; i++) {
      const q = cam[i] ?? new THREE.Vector3(0, H.y, 2);
      const l = img(q, H.z, 2);
      const wl = { x: q.x - H.x, y: q.y - H.y, z: q.z - H.z, v: vis[i] };
      if (wn) {
        const isArm = arm.has(i);
        const s = isArm ? wn.arm : wn.torso;
        l.x += wg() * s;
        l.y += (wg() * s) / ASPECT;
        wl.x += wg() * (isArm ? 0.015 : 0.008);
        wl.y += wg() * (isArm ? 0.015 : 0.008);
        wl.z += isArm ? wg() * wn.armZ + wc!.drift : wg() * 0.02;
        if (isArm && jumpArm) {
          l.x += jumpArm.x;
          l.y += jumpArm.y / ASPECT;
          wl.z += jumpArm.z;
        }
      }
      let v = vis[i];
      if (view && (l.x < 0 || l.x > 1 || l.y < 0 || l.y > 1)) {
        // Fora da imagem: o MediaPipe chuta o ponto, que treme muito.
        v = Math.min(v, 0.15);
        l.x += gauss(rng) * 0.03;
        l.y += (gauss(rng) * 0.03) / ASPECT;
        wl.y += gauss(rng) * 0.08;
        wl.z += gauss(rng) * 0.1;
      }
      image.push({ ...l, v });
      world.push({ ...wl, v });
    }
    pose = { image, world };
  }
  // Borracha.
  const cands: { a: Blob[]; b: Blob[] } = { a: [], b: [] };
  if (o.blob && !(wn && typeof o.blob !== 'object' && wc!.rng() < wn.blobMiss)) {
    const cv = toView(c);
    const pr = project(cv);
    let major = (0.079 / fxAt(cv.z)) * 320;
    let cx = pr.x, cyy = pr.y;
    if (wn) {
      major *= Math.exp(wg() * wn.blobSize);
      if (wc!.rng() < wn.blobCut) major *= 0.6;
      cx += wg() * wn.blob;
      cyy += (wg() * wn.blob) / ASPECT;
    }
    const b = typeof o.blob === 'object' ? o.blob : makeBlob(cx, cyy, major, major * Math.max(0.05, Math.abs(palmCam.z)));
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
