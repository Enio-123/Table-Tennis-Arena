import * as THREE from 'three';
import { OneEuro3 } from './OneEuro';
import type { FrameResult, Lm } from './protocol';
import type { CalibrationProfile } from './profile';
import { TABLE } from '../core/constants';

/** Índices do MediaPipe Pose. */
export const P = { nose: 0, lShoulder: 11, rShoulder: 12, lElbow: 13, rElbow: 14, lWrist: 15, rWrist: 16, lHip: 23, rHip: 24, lAnkle: 27, rAnkle: 28 } as const;

/** Posição de referência do quadril do jogador no jogo (meio metro atrás da linha de fundo). */
export const BASE_Z = TABLE.length / 2 + 0.5;

export interface BodyState {
  present: boolean;
  confidence: number;
  /** Tempo da captura (s, relógio da página). */
  t: number;
  /** Distância estimada até a câmera (m). */
  distance: number;
  hips: THREE.Vector3;
  head: THREE.Vector3;
  paddleWrist: THREE.Vector3;
  paddleElbow: THREE.Vector3;
  freeWrist: THREE.Vector3;
  freeWristVel: THREE.Vector3;
  /** Dados de imagem úteis para a calibração (frações da imagem). */
  img: { shoulderW: number; hipX: number; hipY: number; noseY: number; wristL: Lm; wristR: Lm; visible: number; inFrame: boolean };
}

/** Converte vetor do espaço da câmera do MediaPipe (x direita, y baixo, z longe) para o jogo. */
export function camToGame(x: number, y: number, z: number, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(-x, -y, z);
}

/**
 * Corpo do jogador a partir do MediaPipe Pose: posição no jogo (passos para
 * os lados e para frente/trás), cabeça (para a câmera em primeira pessoa),
 * punho da raquete e mão livre (lançamento do saque).
 */
export class HumanTrackingEngine {
  state: BodyState | null = null;
  private hipF = new OneEuro3(1.0, 0.3);
  private headF = new OneEuro3(1.2, 0.4);
  private freeF = new OneEuro3(2.5, 1.2);
  private prevFree: { p: THREE.Vector3; t: number } | null = null;
  lostFrames = 0;

  update(r: FrameResult, prof: CalibrationProfile, reachSetting = 1): BodyState | null {
    const t = r.t / 1000;
    const pose = r.pose;
    if (!pose || pose.world.length < 33) {
      this.lostFrames++;
      if (this.state) this.state = { ...this.state, present: false, confidence: 0 };
      return this.state;
    }
    this.lostFrames = 0;
    const im = pose.image, w = pose.world;
    const vis = (i: number) => im[i].v ?? 0;
    const key = [P.lShoulder, P.rShoulder, P.lHip, P.rHip, P.lWrist, P.rWrist];
    const visible = key.filter((i) => vis(i) > 0.5).length / key.length;
    const shoulderW = Math.hypot(im[P.lShoulder].x - im[P.rShoulder].x, (im[P.lShoulder].y - im[P.rShoulder].y) * (r.height / r.width));
    const hipX = (im[P.lHip].x + im[P.rHip].x) / 2;
    const hipY = (im[P.lHip].y + im[P.rHip].y) / 2;
    const inFrame = key.every((i) => im[i].x > 0.02 && im[i].x < 0.98 && im[i].y > 0.02 && im[i].y < 0.98);
    // Distância pela largura dos ombros na imagem (relativa à calibração).
    const distance = THREE.MathUtils.clamp(prof.d0 * (prof.shoulder0 / Math.max(0.02, shoulderW)), 0.6, 6);
    const reach = prof.reach * reachSetting;
    const fx = 2 * distance * Math.tan(THREE.MathUtils.degToRad(prof.hfov / 2));
    const bodyX = -(hipX - prof.x0) * fx * reach;
    const bodyZ = BASE_Z + (distance - prof.d0) * reach;
    const [hx, hy, hz] = this.hipF.filter(bodyX, prof.hipHeight, bodyZ, t);
    const hips = new THREE.Vector3(hx, hy, hz);
    const rel = (i: number) => camToGame(w[i].x, w[i].y, w[i].z).add(hips);
    const headRaw = rel(P.nose);
    const [ex, ey, ez] = this.headF.filter(headRaw.x, headRaw.y, headRaw.z, t);
    const pw = prof.paddleWrist;
    const fw = pw === 16 ? P.lWrist : P.rWrist;
    const freeRaw = rel(fw);
    const [fx2, fy2, fz2] = this.freeF.filter(freeRaw.x, freeRaw.y, freeRaw.z, t);
    const free = new THREE.Vector3(fx2, fy2, fz2);
    const freeVel = new THREE.Vector3();
    if (this.prevFree && t > this.prevFree.t) freeVel.copy(free).sub(this.prevFree.p).divideScalar(t - this.prevFree.t);
    this.prevFree = { p: free.clone(), t };
    const conf = THREE.MathUtils.clamp(visible * (inFrame ? 1 : 0.6), 0, 1);
    this.state = {
      present: true,
      confidence: conf,
      t,
      distance,
      hips,
      head: new THREE.Vector3(ex, ey, ez),
      paddleWrist: rel(pw),
      paddleElbow: rel(pw === 16 ? P.rElbow : P.lElbow),
      freeWrist: free,
      freeWristVel: freeVel,
      img: { shoulderW, hipX, hipY, noseY: im[P.nose].y, wristL: im[P.lWrist], wristR: im[P.rWrist], visible, inFrame },
    };
    return this.state;
  }

  reset(): void {
    this.state = null;
    this.hipF.reset();
    this.headF.reset();
    this.freeF.reset();
    this.prevFree = null;
  }
}
