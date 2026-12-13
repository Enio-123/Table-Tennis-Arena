import * as THREE from 'three';
import { OneEuro3 } from './OneEuro';
import type { Blob } from './ColorSegmenter';
import type { FrameResult, HandResult, Lm } from './protocol';
import type { CalibrationProfile } from './profile';
import { camToGame, type BodyState } from './HumanTrackingEngine';
import type { PaddlePose } from '../ai/StrokeAnimator';

/** De onde veio a posição: cor da borracha, mão (21 pontos) ou só o antebraço (cotovelo -> punho). */
export type PaddleSource = 'cor+mão' | 'cor+braço' | 'mão' | 'braço' | 'cor' | 'perdida';

export interface PaddleState {
  present: boolean;
  confidence: number;
  source: PaddleSource;
  /** Tempo da captura (s). */
  t: number;
  center: THREE.Vector3;
  /** Normal da face vermelha (jogo). */
  normal: THREE.Vector3;
  up: THREE.Vector3;
  velocity: THREE.Vector3;
  visibleFace: 'red' | 'black' | null;
  /** Mancha de cor usada (para desenhar na prévia). */
  blob: Blob | null;
}

/** Distância do punho ao centro da lâmina na pegada clássica (m). */
const WRIST_TO_BLADE = 0.14;
const MAX_EXTRAPOLATION = 0.1;

function sub(a: Lm, b: Lm): THREE.Vector3 {
  return new THREE.Vector3(a.x - b.x, a.y - b.y, a.z - b.z);
}

/**
 * Raquete REAL a partir da câmera: junta a mão (MediaPipe Hands: punho,
 * direção dos dedos e normal da palma) com a cor da borracha (mancha
 * vermelha ou preta: posição precisa na imagem, profundidade pelo tamanho,
 * qual face está virada para a câmera e inclinação pela elipse). Filtra com
 * One Euro, estima a velocidade e compensa o atraso da câmera.
 */
export class PaddleTrackingEngine {
  state: PaddleState | null = null;
  private centerF = new OneEuro3(1.6, 2.2);
  private normalF = new OneEuro3(2.0, 0.8);
  private upF = new OneEuro3(2.0, 0.8);
  private lastSeen = -1;

  /** Mão mais próxima do punho da raquete do Pose (a etiqueta Left/Right do MediaPipe não é confiável sem espelho). */
  static pickHand(r: FrameResult, wrist: Lm | undefined): HandResult | null {
    if (!wrist || !r.hands.length) return null;
    let best: HandResult | null = null;
    let bd = 0.14;
    for (const h of r.hands) {
      const d = Math.hypot(h.image[0].x - wrist.x, h.image[0].y - wrist.y);
      if (d < bd) {
        bd = d;
        best = h;
      }
    }
    return best;
  }

  update(r: FrameResult, body: BodyState | null, prof: CalibrationProfile): PaddleState | null {
    const t = r.t / 1000;
    const pose = r.pose;
    if (!pose || !body || !body.present) return this.lose(t);
    const pw = prof.paddleWrist;
    const wristImg = pose.image[pw];
    const hand = PaddleTrackingEngine.pickHand(r, wristImg);
    const wristVis = wristImg?.v ?? 0;
    const fxAt = (d: number) => 2 * d * Math.tan(THREE.MathUtils.degToRad(prof.hfov / 2));
    const aspect = r.height / r.width;

    // 1) Estimativa pela mão.
    let handCenter: THREE.Vector3 | null = null;
    let fhNormal: THREE.Vector3 | null = null;
    let up: THREE.Vector3 | null = null;
    if (hand && hand.world.length >= 21) {
      const w = hand.world;
      const toIndex = sub(w[5], w[0]).normalize();
      const thumbSide = sub(w[5], w[17]).normalize();
      const palm = new THREE.Vector3().crossVectors(sub(w[5], w[0]), sub(w[17], w[0])).normalize();
      if (pw === 15) palm.negate();
      palm.multiplyScalar(prof.palmSign);
      const upCam = toIndex.clone().addScaledVector(thumbSide, 0.3).normalize();
      const wristW = pose.world[pw];
      const centerCam = new THREE.Vector3(wristW.x, wristW.y, wristW.z).addScaledVector(upCam, WRIST_TO_BLADE);
      handCenter = camToGame(centerCam.x, centerCam.y, centerCam.z).add(body.hips);
      fhNormal = camToGame(palm.x, palm.y, palm.z);
      up = camToGame(upCam.x, upCam.y, upCam.z);
    } else if (wristVis > 0.5) {
      // Sem a mão: usa o antebraço (cotovelo -> punho) como direção do cabo.
      const dir = body.paddleWrist.clone().sub(body.paddleElbow).normalize();
      handCenter = body.paddleWrist.clone().addScaledVector(dir, WRIST_TO_BLADE);
      up = dir;
    }

    // 2) Estimativa pela cor (mancha perto do punho).
    const near = (b: Blob | null) => (b && wristImg && Math.hypot(b.cx - wristImg.x, b.cy - wristImg.y) < 0.2 && b.fill > 0.35 ? b : null);
    const red = near(r.blobs.a);
    const black = near(r.blobs.b);
    let blob: Blob | null = null;
    let visibleFace: 'red' | 'black' | null = null;
    if (red && (!black || red.area >= black.area)) {
      blob = red;
      visibleFace = 'red';
    } else if (black) {
      blob = black;
      visibleFace = 'black';
    }
    let colorCenter: THREE.Vector3 | null = null;
    if (blob) {
      const dp = THREE.MathUtils.clamp(prof.d0 * (prof.bladeMajor0 / Math.max(4, blob.major)), 0.5, 6);
      const db = body.distance;
      const px = (blob.cx - 0.5) * fxAt(dp) - (body.img.hipX - 0.5) * fxAt(db);
      const py = (blob.cy - 0.5) * fxAt(dp) * aspect - (body.img.hipY - 0.5) * fxAt(db) * aspect;
      colorCenter = camToGame(px, py, dp - db).add(body.hips);
    }

    // 3) Fusão.
    let center: THREE.Vector3;
    let conf: number;
    let source: PaddleSource;
    if (handCenter && colorCenter) {
      const agree = handCenter.distanceTo(colorCenter);
      center = new THREE.Vector3(
        colorCenter.x * 0.65 + handCenter.x * 0.35,
        colorCenter.y * 0.65 + handCenter.y * 0.35,
        handCenter.z * 0.6 + colorCenter.z * 0.4,
      );
      conf = THREE.MathUtils.clamp(0.95 - Math.max(0, agree - 0.08) * 2.5, 0.45, 0.95) * (hand ? Math.max(0.6, hand.score) : 0.8);
      source = hand ? 'cor+mão' : 'cor+braço';
    } else if (handCenter) {
      center = handCenter;
      conf = hand ? 0.55 * Math.max(0.6, hand.score) : 0.38 * wristVis;
      source = hand ? 'mão' : 'braço';
    } else if (colorCenter) {
      center = colorCenter;
      conf = 0.42;
      source = 'cor';
    } else return this.lose(t);
    center.y += prof.yOffset;

    // 4) Orientação: palma dá a direção; a cor visível decide para onde a face aponta.
    const prev = this.state;
    let n = fhNormal ?? (prev ? (prof.forehand === 'red' ? prev.normal.clone() : prev.normal.clone().negate()) : new THREE.Vector3(0, 0, -1));
    if (visibleFace && blob) {
      const fhVisible = visibleFace === prof.forehand;
      const wantSign = fhVisible ? -1 : 1; // forehand para a câmera => normal para -Z (mesa)
      const ratio = THREE.MathUtils.clamp(blob.minor / Math.max(1e-3, blob.major), 0.05, 1);
      const xy = new THREE.Vector2(n.x, n.y);
      const len = xy.length();
      const k = len > 1e-4 ? Math.sqrt(1 - ratio * ratio) / len : 0;
      n = new THREE.Vector3(xy.x * k, xy.y * k, wantSign * ratio).normalize();
    }
    const redN = prof.forehand === 'red' ? n : n.clone().negate();
    const upV = up ?? prev?.up.clone() ?? new THREE.Vector3(0, 1, 0);
    const [cx, cy, cz] = this.centerF.filter(center.x, center.y, center.z, t);
    const [nx, ny, nz] = this.normalF.filter(redN.x, redN.y, redN.z, t);
    const [ux, uy, uz] = this.upF.filter(upV.x, upV.y, upV.z, t);
    const normal = new THREE.Vector3(nx, ny, nz).normalize();
    const upOut = new THREE.Vector3(ux, uy, uz);
    upOut.addScaledVector(normal, -upOut.dot(normal)).normalize();
    const vel = new THREE.Vector3(this.centerF.fx.velocity, this.centerF.fy.velocity, this.centerF.fz.velocity);
    if (vel.length() > 25) vel.setLength(25);
    this.lastSeen = t;
    this.state = { present: true, confidence: conf, source, t, center: new THREE.Vector3(cx, cy, cz), normal, up: upOut, velocity: vel, visibleFace, blob };
    return this.state;
  }

  private lose(t: number): PaddleState | null {
    if (this.state) {
      this.state = { ...this.state, present: t - this.lastSeen < 0.25 && this.state.present, confidence: 0, source: 'perdida' };
      if (t - this.lastSeen > 0.25) {
        this.centerF.reset();
        this.normalF.reset();
        this.upF.reset();
      }
    }
    return this.state;
  }

  /** Pose extrapolada para o instante `now` (s): compensa o atraso câmera + processamento. */
  poseAt(now: number): PaddlePose | null {
    const s = this.state;
    if (!s) return null;
    const dt = THREE.MathUtils.clamp(now - s.t, 0, MAX_EXTRAPOLATION);
    return { center: s.center.clone().addScaledVector(s.velocity, s.present ? dt : 0), normal: s.normal.clone(), up: s.up.clone() };
  }

  reset(): void {
    this.state = null;
    this.centerF.reset();
    this.normalF.reset();
    this.upF.reset();
  }
}
