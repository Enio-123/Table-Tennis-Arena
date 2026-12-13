import * as THREE from 'three';
import { OneEuro3 } from './OneEuro';
import { MotionFilter3 } from './MotionFilter';
import type { Blob } from './ColorSegmenter';
import type { FrameResult, Lm } from './protocol';
import type { CalibrationProfile } from './profile';
import { camToGame, type BodyState } from './HumanTrackingEngine';
import { BLADE_PER_HAND, DEFAULT_GRIP, gripOffset, handFrame, imgPoint, pickHand, predictImage, solveGrip, type Grip, type HandFrame } from './GripModel';
import type { PaddlePose } from '../ai/StrokeAnimator';

/**
 * De onde veio a posição: cor da borracha junto com uma pista do corpo, ou
 * só a pista do corpo. "mão" = 21 pontos do MediaPipe Hands; "punho" = pontos
 * da mão do MediaPipe Pose (punho, indicador e mindinho); "braço" = só o
 * antebraço (cotovelo -> punho).
 */
export type PaddleSource = 'cor+mão' | 'cor+punho' | 'cor+braço' | 'mão' | 'punho' | 'braço' | 'cor' | 'perdida';

type Cue = 'mão' | 'punho' | 'braço';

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
  /** Aceleração estimada (m/s²), usada para prever a posição durante o atraso da câmera. */
  accel?: THREE.Vector3;
  visibleFace: 'red' | 'black' | null;
  /** Mancha de cor usada (para desenhar na prévia). */
  blob: Blob | null;
  /** Normal da face do forehand dada só pela palma (a calibração confere o sinal). */
  palmNormal?: THREE.Vector3 | null;
  /** Centro da lâmina previsto pela mão/punho/braço na imagem (0..1). */
  predicted?: { x: number; y: number } | null;
  /** Centro da lâmina na imagem depois de juntar as pistas (0..1), para desenhar na prévia. */
  img?: { x: number; y: number };
  /** Observações da pegada neste quadro (a calibração junta e aprende a mediana). */
  gripObs?: { hand?: Grip; pose?: Grip };
}

/** Até onde a lâmina pode estar do quadril na profundidade (m): à frente (-) e atrás (+). */
export const REL_Z_MIN = -0.95;
export const REL_Z_MAX = 0.35;

/** Pontos da mão no MediaPipe Pose: punho, base do indicador e base do mindinho. */
export const POSE_HAND: Record<15 | 16, [number, number, number]> = { 15: [15, 19, 17], 16: [16, 20, 18] };
const ELBOW: Record<15 | 16, number> = { 15: 13, 16: 14 };

/** Incerteza típica de cada pista de lado/altura (m), para juntar as pistas e dar a confiança. */
export const SIGMA = {
  cor: { xy: 0.02 },
  mão: { xy: 0.035 },
  punho: { xy: 0.055 },
  braço: { xy: 0.09 },
} as const;

/**
 * Ruído de medida de cada fonte no filtro (m), medido com ruído de webcam:
 * de lado/altura e profundidade. A profundidade vem do 3D do corpo e da mão
 * (uma câmera só mede mal a distância); o tamanho da mancha de cor não entra
 * mais nela (dedos cobrindo e borrão mudam o tamanho a cada quadro).
 */
export const MEAS: Record<Exclude<PaddleSource, 'perdida'>, { xy: number; z: number }> = {
  'cor+mão': { xy: 0.01, z: 0.08 },
  'cor+punho': { xy: 0.012, z: 0.1 },
  'cor+braço': { xy: 0.016, z: 0.12 },
  mão: { xy: 0.016, z: 0.08 },
  punho: { xy: 0.026, z: 0.1 },
  braço: { xy: 0.05, z: 0.12 },
  cor: { xy: 0.014, z: 0.15 },
};

/** Previsão do centro da lâmina por uma pista do corpo. */
interface Prediction {
  cue: Cue;
  /** Centro previsto na imagem (0..1). */
  img: { x: number; y: number };
  /** Distância até a câmera (m). */
  depth: number;
  /** Comprimento da mão na imagem (unidades da largura). */
  L: number;
  /** Qualidade da pista (0..1). */
  q: number;
  palm: THREE.Vector3 | null;
  up: THREE.Vector3 | null;
}

interface Candidate {
  b: Blob;
  face: 'red' | 'black';
}

const v3 = (p: Lm) => new THREE.Vector3(p.x, p.y, p.z);
const clamp = THREE.MathUtils.clamp;

/**
 * Raquete REAL a partir da câmera, juntando várias pistas:
 *  - a mão (MediaPipe Hands, procurada num recorte ampliado em volta do punho)
 *    e a pegada aprendida na calibração dizem onde a lâmina deve estar;
 *  - sem a mão, os pontos da mão do corpo (Pose) fazem o mesmo, com menos precisão;
 *  - sem eles, o antebraço dá a direção do cabo;
 *  - a cor da borracha (detector treinado com o seu ambiente) refina a posição,
 *    mede a profundidade pelo tamanho e diz qual face está virada para a câmera.
 * Uma mancha de cor só é aceita se estiver onde a mão diz que a lâmina está e
 * tiver o tamanho certo para ela: roupa, parede ou objeto da mesma cor ficam de fora.
 * As pistas são somadas pelo peso da incerteza de cada uma; a confiança cai
 * quando só sobram pistas fracas (o contato com a bola exige confiança mínima).
 */
export class PaddleTrackingEngine {
  state: PaddleState | null = null;
  /** Posição, velocidade e aceleração do centro (Kalman de aceleração constante, acompanha golpes rápidos). */
  private centerF = new MotionFilter3(0.016, 0.08, 1000, 400);
  private normalF = new OneEuro3(2.0, 0.8);
  private upF = new OneEuro3(2.0, 0.8);
  private lastSeen = -1;
  /**
   * Diferença aprendida entre as pistas (imagem e profundidade): quando a mão
   * some e sobra só o punho ou o braço, a posição continua de onde estava, sem
   * pular para o lugar um pouco diferente que a pista mais fraca daria.
   */
  private bias: Record<Cue, { x: number; y: number; z: number }> = { mão: { x: 0, y: 0, z: 0 }, punho: { x: 0, y: 0, z: 0 }, braço: { x: 0, y: 0, z: 0 } };
  /** Profundidade da lâmina em relação ao corpo no último quadro (m), para quando só a cor aparece. */
  private lastRelZ: number | null = null;

  update(r: FrameResult, body: BodyState | null, prof: CalibrationProfile): PaddleState | null {
    const t = r.t / 1000;
    const pose = r.pose;
    if (!pose || pose.image.length < 33 || pose.world.length < 33 || !body || !body.present) return this.lose(t);
    const pw = prof.paddleWrist;
    const im = pose.image, wd = pose.world;
    const aspect = r.height / r.width;
    const tanH = Math.tan(THREE.MathUtils.degToRad(prof.hfov / 2));
    const fx = (d: number) => 2 * d * tanH;
    const db = body.distance;
    const wristImg = body.img.paddleWrist ?? im[pw];
    const dW = clamp(db + wd[pw].z, 0.4, 6);
    const palmToGame = (n: THREE.Vector3): THREE.Vector3 => {
      const p = n.clone().negate();
      if (pw === 15) p.negate();
      p.multiplyScalar(prof.palmSign);
      return camToGame(p.x, p.y, p.z);
    };

    // 1) Previsões pelas pistas do corpo, da mais precisa para a menos precisa.
    const preds: Prediction[] = [];
    let handImg: HandFrame | null = null;
    let poseImg: HandFrame | null = null;
    const hand = pickHand(r.hands, wristImg, 0.14);
    if (hand && hand.world.length >= 21 && hand.image.length >= 21) {
      const fw = handFrame(v3(hand.world[0]), v3(hand.world[5]), v3(hand.world[17]));
      const fi = handFrame(imgPoint(hand.image[0], aspect), imgPoint(hand.image[5], aspect), imgPoint(hand.image[17], aspect));
      if (fw && fi) {
        handImg = fi;
        const g = prof.gripHand ?? DEFAULT_GRIP;
        const off = gripOffset(fw, g);
        preds.push({
          cue: 'mão',
          img: predictImage(fi, g, aspect),
          depth: clamp(dW + off.z, 0.4, 6),
          L: fi.len,
          q: Math.max(0.6, hand.score),
          palm: palmToGame(fw.n),
          up: camToGame(off.x, off.y, off.z).normalize(),
        });
      }
    }
    const [iw, ii, ip] = POSE_HAND[pw];
    const handVis = Math.min(im[iw].v ?? 0, im[ii].v ?? 0, im[ip].v ?? 0);
    if (handVis >= 0.5) {
      const fw = handFrame(v3(wd[iw]), v3(wd[ii]), v3(wd[ip]));
      const fi = handFrame(imgPoint(im[iw], aspect), imgPoint(im[ii], aspect), imgPoint(im[ip], aspect));
      if (fw && fi) {
        poseImg = fi;
        const g = prof.gripPose ?? DEFAULT_GRIP;
        const off = gripOffset(fw, g);
        preds.push({
          cue: 'punho',
          img: predictImage(fi, g, aspect),
          depth: clamp(dW + off.z, 0.4, 6),
          L: Math.max(fi.len, 0.2 * body.img.shoulderW),
          q: handVis,
          palm: palmToGame(fw.n),
          up: camToGame(off.x, off.y, off.z).normalize(),
        });
      }
    }
    const el = ELBOW[pw];
    const wv = im[pw].v ?? 0;
    if (wv > 0.5 && (im[el].v ?? 0) > 0.3) {
      const fx0 = im[pw].x - im[el].x, fy0 = (im[pw].y - im[el].y) * aspect;
      const fl = Math.hypot(fx0, fy0);
      if (fl > 1e-3) {
        // Mão ~0,37 do antebraço; centro da lâmina ~1,46 mão depois do punho.
        const L = Math.max(0.37 * fl, 0.24 * body.img.shoulderW);
        const k = (1.46 * L) / fl;
        const dir = v3(wd[pw]).sub(v3(wd[el]));
        if (dir.lengthSq() > 1e-8) dir.normalize();
        preds.push({
          cue: 'braço',
          img: { x: im[pw].x + fx0 * k, y: im[pw].y + (fy0 * k) / aspect },
          depth: clamp(dW + dir.z * 0.14, 0.4, 6),
          L,
          q: 0.8 * wv,
          palm: null,
          up: camToGame(dir.x, dir.y, dir.z),
        });
      }
    }
    this.learnBias(preds);
    const pred: Prediction | null = preds[0]
      ? (() => {
          const p0 = preds[0];
          const b = this.bias[p0.cue];
          return { ...p0, img: { x: p0.img.x + b.x, y: p0.img.y + b.y }, depth: p0.depth + b.z };
        })()
      : null;

    // 2) Manchas de cor: só a que bate com a posição e o tamanho previstos.
    const cands: Candidate[] = [];
    for (const b of r.cands?.a ?? (r.blobs.a ? [r.blobs.a] : [])) cands.push({ b, face: 'red' });
    for (const b of r.cands?.b ?? (r.blobs.b ? [r.blobs.b] : [])) cands.push({ b, face: 'black' });
    const best = PaddleTrackingEngine.pickBlob(cands, pred, wristImg, aspect);

    // 3) Fusão das pistas pelo peso da incerteza de cada uma (de lado e altura).
    //    A profundidade vem do 3D do corpo e da mão; a cor só refina a posição na imagem.
    let img: { x: number; y: number };
    let depth: number;
    let sxy: number;
    let q: number;
    let agreement = 1;
    let source: PaddleSource;
    if (pred && best) {
      const sp = SIGMA[pred.cue], sc = SIGMA.cor;
      const wc = 1 / sc.xy ** 2, wp = 1 / sp.xy ** 2;
      img = { x: (best.b.cx * wc + pred.img.x * wp) / (wc + wp), y: (best.b.cy * wc + pred.img.y * wp) / (wc + wp) };
      depth = pred.depth;
      sxy = 1 / Math.sqrt(wc + wp);
      const apart = Math.hypot(best.b.cx - pred.img.x, (best.b.cy - pred.img.y) * aspect) * fx(depth);
      agreement = clamp(1 - 4 * Math.max(0, apart - 2.5 * Math.hypot(sc.xy, sp.xy)), 0.5, 1);
      q = pred.q;
      source = `cor+${pred.cue}`;
    } else if (pred) {
      img = pred.img;
      depth = pred.depth;
      sxy = SIGMA[pred.cue].xy;
      q = pred.q;
      source = pred.cue;
    } else if (best) {
      img = { x: best.b.cx, y: best.b.cy };
      depth = db + (this.lastRelZ ?? -0.35);
      sxy = SIGMA.cor.xy;
      q = 0.5;
      source = 'cor';
    } else return this.lose(t);
    // A lâmina fica ao alcance do braço: nem muito à frente nem atrás do corpo.
    const relZ = clamp(depth - db, REL_Z_MIN, REL_Z_MAX);
    depth = db + relZ;
    this.lastRelZ = relZ;
    const conf = clamp(1 - sxy / 0.12, 0, 0.95) * q * agreement;
    const fxD = fx(depth), fxB = fx(db);
    const px = (img.x - 0.5) * fxD - (body.img.hipX - 0.5) * fxB;
    const py = ((img.y - 0.5) * fxD - (body.img.hipY - 0.5) * fxB) * aspect;
    const center = camToGame(px, py, depth - db).add(body.hips);
    center.y += prof.yOffset;

    // 4) Orientação: a palma dá a direção; a cor visível decide para onde a face aponta.
    const prev = this.state;
    const fhPrev = prev ? (prof.forehand === 'red' ? prev.normal.clone() : prev.normal.clone().negate()) : null;
    let n = pred?.palm?.clone() ?? fhPrev ?? new THREE.Vector3(0, 0, -1);
    const visibleFace = best?.face ?? null;
    if (best) {
      const fhVisible = best.face === prof.forehand;
      const wantSign = fhVisible ? -1 : 1; // forehand para a câmera => normal para -Z (mesa)
      const ratio = clamp(best.b.minor / Math.max(1e-3, best.b.major), 0.05, 1);
      const xy = new THREE.Vector2(n.x, n.y);
      const len = xy.length();
      const k = len > 1e-4 ? Math.sqrt(1 - ratio * ratio) / len : 0;
      n = new THREE.Vector3(xy.x * k, xy.y * k, wantSign * ratio).normalize();
    }
    const redN = prof.forehand === 'red' ? n : n.clone().negate();
    const upV = pred?.up ?? prev?.up.clone() ?? new THREE.Vector3(0, 1, 0);
    // Ruído de medida por quadro: fontes melhores pesam mais no filtro.
    const meas = MEAS[source];
    const [cx, cy, cz] = this.centerF.update(center.x, center.y, center.z, t, meas.xy, meas.z);
    const [nx, ny, nz] = this.normalF.filter(redN.x, redN.y, redN.z, t);
    const [ux, uy, uz] = this.upF.filter(upV.x, upV.y, upV.z, t);
    const normal = new THREE.Vector3(nx, ny, nz).normalize();
    const upOut = new THREE.Vector3(ux, uy, uz);
    upOut.addScaledVector(normal, -upOut.dot(normal)).normalize();
    const vel = new THREE.Vector3(this.centerF.x.v, this.centerF.y.v, this.centerF.z.v);
    if (vel.length() > 25) vel.setLength(25);
    const accel = new THREE.Vector3(this.centerF.x.a, this.centerF.y.a, this.centerF.z.a);
    if (accel.length() > 120) accel.setLength(120);
    this.lastSeen = t;
    this.state = {
      present: true,
      confidence: conf,
      source,
      t,
      center: new THREE.Vector3(cx, cy, cz),
      normal,
      up: upOut,
      velocity: vel,
      accel,
      visibleFace,
      blob: best?.b ?? null,
      palmNormal: preds.find((p) => p.cue === 'mão')?.palm ?? null,
      predicted: pred ? { ...pred.img } : null,
      img: { ...img },
      gripObs: PaddleTrackingEngine.gripObservations(cands, handImg, poseImg, aspect),
    };
    return this.state;
  }

  /**
   * Escolhe a mancha da borracha entre as candidatas. Com previsão: precisa
   * estar perto do centro previsto (portão proporcional ao tamanho da mão) e
   * ter o tamanho de uma lâmina para aquela mão. Sem previsão: perto do punho.
   */
  static pickBlob(cands: Candidate[], pred: Prediction | null, wrist: Lm, aspect: number): (Candidate & { score: number }) | null {
    let best: (Candidate & { score: number }) | null = null;
    for (const c of cands) {
      const b = c.b;
      const solidity = b.solidity ?? 1;
      if (b.fill < 0.3 || solidity < 0.45) continue;
      let score: number;
      if (pred) {
        const dist = Math.hypot(b.cx - pred.img.x, (b.cy - pred.img.y) * aspect);
        const gate = pred.cue === 'mão' ? pred.L + 0.015 : pred.cue === 'punho' ? 1.3 * pred.L + 0.02 : 0.12;
        if (dist > gate) continue;
        const ratio = b.major / Math.max(1e-3, BLADE_PER_HAND * pred.L * 320);
        const [lo, hi] = pred.cue === 'mão' ? [0.35, 2.2] : [0.3, 2.8];
        if (ratio < lo || ratio > hi) continue;
        score = (1 - dist / gate) * solidity * Math.min(1, ratio);
      } else {
        const dist = Math.hypot(b.cx - wrist.x, (b.cy - wrist.y) * aspect);
        if (dist > 0.2 || b.fill < 0.35) continue;
        score = (1 - dist / 0.2) * solidity;
      }
      if (!best || score > best.score) best = { ...c, score };
    }
    return best;
  }

  /**
   * Para aprender a pegada: a maior mancha bem formada perto da mão, com
   * tamanho de lâmina para aquela mão. Resolve (a, b) nos dois referenciais
   * (mão do Hands e pontos da mão do Pose) quando eles existem.
   */
  static gripObservations(cands: Candidate[], handImg: HandFrame | null, poseImg: HandFrame | null, aspect: number): PaddleState['gripObs'] {
    const ref = handImg ?? poseImg;
    if (!ref) return undefined;
    let pick: Blob | null = null;
    for (const { b } of cands) {
      if (b.fill < 0.5 || (b.solidity ?? 1) < 0.6) continue;
      const dist = Math.hypot(b.cx - ref.origin.x, b.cy * aspect - ref.origin.y);
      if (dist > 3 * ref.len) continue;
      const ratio = b.major / Math.max(1e-3, BLADE_PER_HAND * ref.len * 320);
      if (ratio < 0.5 || ratio > 1.8) continue;
      if (!pick || b.area > pick.area) pick = b;
    }
    if (!pick) return undefined;
    const target = { x: pick.cx, y: pick.cy };
    const out: { hand?: Grip; pose?: Grip } = {};
    const gh = handImg ? solveGrip(handImg, target, aspect) : null;
    const gp = poseImg ? solveGrip(poseImg, target, aspect) : null;
    if (gh) out.hand = gh;
    if (gp) out.pose = gp;
    return gh || gp ? out : undefined;
  }

  /**
   * Aprende a diferença entre as pistas quando aparecem juntas: cada pista
   * mais fraca é comparada com a melhor do quadro (já corrigida).
   */
  private learnBias(preds: Prediction[]): void {
    const ref = preds[0];
    if (!ref) return;
    const rb = this.bias[ref.cue];
    for (let i = 1; i < preds.length; i++) {
      const p = preds[i];
      const b = this.bias[p.cue];
      const k = 0.15;
      b.x = clamp(b.x + (ref.img.x + rb.x - p.img.x - b.x) * k, -0.05, 0.05);
      b.y = clamp(b.y + (ref.img.y + rb.y - p.img.y - b.y) * k, -0.09, 0.09);
      b.z = clamp(b.z + (ref.depth + rb.z - p.depth - b.z) * k, -0.15, 0.15);
    }
  }

  private lose(t: number): PaddleState | null {
    if (this.state) {
      this.state = { ...this.state, present: t - this.lastSeen < 0.25 && this.state.present, confidence: 0, source: 'perdida', gripObs: undefined };
      if (t - this.lastSeen > 0.25) {
        this.centerF.reset();
        this.normalF.reset();
        this.upF.reset();
      }
      if (t - this.lastSeen > 1) this.resetBias();
    }
    return this.state;
  }

  private resetBias(): void {
    for (const c of ['mão', 'punho', 'braço'] as const) this.bias[c] = { x: 0, y: 0, z: 0 };
    this.lastRelZ = null;
  }

  /**
   * Pose para o instante `now` (s): a última posição filtrada, sem prever o
   * futuro. A 1.1 previa o atraso da câmera com velocidade e aceleração, mas
   * numa webcam de verdade o tremido virava velocidade falsa e a raquete ia
   * e voltava sem controle. Agora a raquete mostra onde ela foi medida (com o
   * atraso da câmera, ~0,1 s) e o toque usa exatamente essa raquete.
   */
  poseAt(now: number): PaddlePose | null {
    const s = this.state;
    if (!s) return null;
    void now;
    return { center: s.center.clone(), normal: s.normal.clone(), up: s.up.clone() };
  }

  /** Velocidade medida (filtrada) da raquete (m/s). */
  velocityAt(now: number): THREE.Vector3 | null {
    const s = this.state;
    if (!s) return null;
    void now;
    const v = s.velocity.clone();
    if (v.length() > 25) v.setLength(25);
    return v;
  }

  reset(): void {
    this.state = null;
    this.centerF.reset();
    this.normalF.reset();
    this.upF.reset();
    this.resetBias();
  }
}
