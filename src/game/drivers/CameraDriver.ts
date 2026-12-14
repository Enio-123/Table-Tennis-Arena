import * as THREE from 'three';
import { contactImpulse, MAX_SAMPLE_AGE, MIN_CONTACT_CONFIDENCE, type BallState, type PaddleBody } from '../../physics/PhysicsEngine';
import { BALL_RADIUS, DEFAULT_PARAMS } from '../../physics/params';
import { TABLE } from '../../core/constants';
import { assistReturn } from '../Assist';
import type { Predictor } from '../../ai/Predictor';
import type { ShotSolver } from '../../ai/ShotSolver';
import type { SpinKind } from '../../ai/PlayerModel';
import type { PaddlePose } from '../../ai/StrokeAnimator';
import type { DriverContext, PaddleDriver, ScriptedHit, StrokeLabel } from '../types';
import type { Player } from '../Referee';
import type { PaddleState } from '../../vision/PaddleTrackingEngine';
import type { BodyState } from '../../vision/HumanTrackingEngine';
import type { TrackState } from '../../vision/VisionSystem';
import type { TrackingSample, StrokeSample } from '../../analysis/PerformanceAnalyzer';
import type { TrackingStatus } from '../../ui/Hud';
import type { Keep30State } from '../../vision/Keep30';
import { cameraChip, rateMessage, type CameraRates } from '../../vision/cameraRates';
import { Smoother2D, type SmoothMode } from './Smoother2D';
import { drawPreview } from '../../ui/preview';
import { Pointer2D } from './Pointer2D';
import { returnShot, serveShot, strokeFromMotion } from '../ShotModel';

/** O que o driver usa do sistema de visão (o VisionSystem cumpre; os testes usam um falso). */
export interface TrackingSource {
  paddle: { state: PaddleState | null; poseAt(now: number): PaddlePose | null; velocityAt?(now: number): THREE.Vector3 | null };
  human: { state: BodyState | null };
  motion: { tossAt: number };
  profile: { paddleWrist: 15 | 16; heightCm?: number; forehand?: 'red' | 'black' };
  /** Alcance escolhido nas Configurações (multiplica o movimento). */
  reach?: number;
  /**
   * fps = quadros que chegam à página; sourceFps = quadros que a câmera entrega
   * ao navegador; mode = o que ela promete (modo combinado).
   */
  camera: {
    state: string;
    video: HTMLVideoElement | null;
    error?: string | null;
    fps?: number;
    sourceFps?: number;
    mode?: { frameRate: number } | null;
    /** Vídeo da câmera do celular (pela rede). */
    isExternal?: boolean;
    /** Há quanto tempo não chega quadro novo (ms). */
    frameAgeMs?: number;
  };
  /** Opção "Manter 30 quadros com pouca luz" (o VisionSystem tem; os testes podem omitir). */
  keep30?: { state: Keep30State };
  workerState: string;
  workerError: string | null;
  processedFps: number;
  latencyMs: number;
  latest: TrackState | null;
  listeners: Set<(s: TrackState) => void>;
}

/** Onde o driver mostra o rastreamento durante a partida (a Session cumpre). */
export interface TrackingSink {
  game: { time: number };
  hud: { setTracking(t: TrackingStatus | null): void; pip: HTMLCanvasElement; showPip(on: boolean): void };
  analyzer: { onTracking(s: TrackingSample): void; onStroke(s: StrokeSample): void; onPaddleMotion(t: number, speed: number): void };
}

/**
 * Onde a raquete começa: no meio da linha de fundo, fora da mesa. Ela fica
 * aqui (sem depender da câmera) até o jogador segurar a raquete parada; aí o
 * jogo centraliza: a posição da raquete naquele momento vira este ponto.
 */
export const PADDLE_HOME = new THREE.Vector3(0, 0.95, TABLE.length / 2 + 0.28);

/**
 * Limites da raquete da câmera. Para frente ela vai só até 18 cm antes da
 * linha branca do fundo (nunca entra na mesa); para trás, para os lados e na
 * altura ela não sai da área de jogo (fora disso a raquete sairia da tela).
 */
export const PADDLE_LIMITS = { xMin: -1.2, xMax: 1.2, yMin: 0.7, yMax: 1.8, zMin: TABLE.length / 2 + 0.18, zMax: 1.95 } as const;

export function clampToLimits(p: THREE.Vector3): THREE.Vector3 {
  const L = PADDLE_LIMITS;
  p.x = THREE.MathUtils.clamp(p.x, L.xMin, L.xMax);
  p.y = THREE.MathUtils.clamp(p.y, L.yMin, L.yMax);
  p.z = THREE.MathUtils.clamp(p.z, L.zMin, L.zMax);
  return p;
}

/**
 * Modos da raquete pela câmera:
 * - '2d': a raquete segue a raquete de verdade na imagem (lado e altura), com
 *   profundidade automática pouco antes do limite e o golpe guiado (como o
 *   mouse), com força e efeito do movimento medido. Funciona com webcam comum.
 * - '3d': tenta medir também profundidade e inclinação (experimental).
 */
export type CameraMode = '2d' | '3d';

/** Modo 2D: plano onde a raquete fica, entre o limite e o meio da linha de começo. */
export const PLANE_2D = PADDLE_LIMITS.zMin + 0.03;
/** Modo 2D: suavização do desenho entre as imagens da câmera (s). */
const TAU_2D = 0.035;
/** Meia largura e meia altura da lâmina (m). */
const BLADE_HW = 0.075;
const BLADE_HH = 0.08;
/**
 * Modo 2D: o lado e a altura escolhidos pelo jogador valem 1,3x (perto da
 * câmera não dá para dar passos: o braço sozinho alcança as duas pontas da mesa).
 */
export const GAIN_2D = 1.3;

/**
 * Tolerância de contato do modo 2D (m), somada à lâmina e à bola: parecida com
 * a do mouse (0,17 m), porque a imagem da câmera chega ~0,1 s atrasada.
 */
export function contactMargin2d(assist: number, confidence: number): number {
  return 0.05 + THREE.MathUtils.clamp(assist, 0, 1) * 0.04 + (1 - THREE.MathUtils.clamp(confidence, 0, 1)) * 0.02;
}

/** Raquete parada por este tempo (s) para centralizar. */
const RECENTER_HOLD = 0.5;
/** "Parada" = abaixo desta velocidade (m/s). */
const RECENTER_STILL = 0.35;

/** Constante de tempo da correção suave quando chega uma amostra nova (s). */
const CORRECTION_TAU = 0.03;
/** Logo depois de centralizar, a raquete desliza até a posição medida (s). */
const RECENTER_BLEND_TAU = 0.12;
const ORIENT_TAU = 0.03;

/**
 * Quanto vale a inclinação medida da lâmina (0..1). Com uma câmera só, a
 * inclinação é a medida mais fraca (a mão no cabo esconde os dedos e a
 * profundidade é estimada): erra 20 a 30 graus, e 15 graus de erro já mandam
 * quase toda bola para fora, ou deixam a lâmina de lado e a bola passa reto.
 * A inclinação usada no desenho e no toque junta a medida com o jeito natural
 * de bater (a face virada para a mesa), cada uma pesando pela sua incerteza.
 */
export const ORIENT_TRUST = 0.8;
/** A face virada para a mesa só troca depois desta inclinação (evita piscar de lado). */
const FACE_SWITCH = 0.2;

/**
 * No toque, a face fica no máximo a 45 graus da direção de onde a bola vem.
 * Lâmina quase de lado para a bola é quase sempre erro de inclinação da
 * câmera; sem isso a bola raspava na face e seguia reto, atravessando a
 * raquete na tela.
 */
export const EDGE_COS = Math.SQRT1_2;

/** Gira `n` o mínimo para ficar a no máximo acos(cosMax) de `toward` (os dois unitários). */
export function faceToward(n: THREE.Vector3, toward: THREE.Vector3, cosMax: number): THREE.Vector3 {
  const c = n.dot(toward);
  if (c >= cosMax) return n.clone();
  const perp = n.clone().addScaledVector(toward, -c);
  if (perp.lengthSq() < 1e-8) perp.set(0, 1, 0).addScaledVector(toward, -toward.y);
  perp.normalize();
  return toward.clone().multiplyScalar(cosMax).addScaledVector(perp, Math.sqrt(1 - cosMax * cosMax)).normalize();
}

/** Normal da face vermelha usada no jogo: medida + face virada para a mesa (ver ORIENT_TRUST). */
export function trustedNormal(measured: THREE.Vector3, redToTable: boolean, trust = ORIENT_TRUST, out = new THREE.Vector3()): THREE.Vector3 {
  const z = redToTable ? -1 : 1;
  out.set(0, 0, z * (1 - trust)).addScaledVector(measured, trust);
  if (out.lengthSq() < 1e-8) out.set(0, 0, z);
  return out.normalize();
}
const HIT_COOLDOWN = 0.12;
/** Subida mínima da mão livre para contar como lançamento do saque. */
const TOSS_RISE = 0.07;
const TOSS_WINDOW = 0.3;
const TOSS_HAND_SPEED = 0.6;

/** Tolerância de contato (m) somada ao raio da lâmina: erro de medida + assistência escolhida. */
export function contactMargin(assist: number, confidence: number): number {
  return 0.02 + THREE.MathUtils.clamp(assist, 0, 1) * 0.06 + (1 - THREE.MathUtils.clamp(confidence, 0, 1)) * 0.03;
}

/**
 * Tolerância de profundidade (m): a lâmina vale como se fosse mais grossa.
 * Uma câmera só mede mal a distância e, na primeira pessoa, quase não dá para
 * ver se a raquete está um pouco à frente ou atrás da bola; quando a raquete
 * passa pela bola na tela, o toque precisa valer.
 */
export function depthTolerance(confidence: number, serving: boolean): number {
  return 0.035 + (1 - THREE.MathUtils.clamp(confidence, 0, 1)) * 0.04 + (serving ? 0.02 : 0);
}

/** Tipo do golpe pelo movimento real da raquete no instante do toque. */
export function classifyContact(paddleVel: THREE.Vector3, height: number, serving: boolean): StrokeLabel {
  if (serving) return 'serve';
  const sp = paddleVel.length();
  if (sp < 0.8) return 'block';
  const dy = paddleVel.y / sp;
  const dx = paddleVel.x / sp;
  if (height > 1.05 && sp > 5 && dy < 0.2) return 'smash';
  if (dy > 0.45) return 'topspin';
  if (dy < -0.3) return 'backspin';
  if (Math.abs(dx) > 0.6) return 'sidespin';
  return 'flat';
}

/** Efeito de verdade que a bola levou (pelo giro calculado no impulso). */
export function spinKindOf(v: THREE.Vector3, w: THREE.Vector3, kind: StrokeLabel): SpinKind {
  if (kind === 'block' || kind === 'smash') return kind;
  if (w.length() < 40) return 'flat';
  const dirZ = v.z < 0 ? 1 : -1;
  const top = -w.x * dirZ;
  if (Math.abs(w.y) > Math.abs(top)) return 'sidespin';
  return top > 0 ? 'topspin' : 'backspin';
}

/**
 * Raquete real pela câmera. A cada passo da física (240 Hz) a pose rastreada
 * (corpo + mão + cor da borracha, com o atraso compensado) vira o corpo
 * cinemático da raquete. O toque combina visão e física:
 * - validação temporal: amostra com no máximo 120 ms e confiança mínima;
 * - validação espacial: a bola cruza o plano da lâmina dentro do raio da
 *   lâmina mais a tolerância de medida (e da assistência, se escolhida);
 * - a bola precisa estar se aproximando da face;
 * - a saída vem do impulso físico com a velocidade medida da raquete.
 * A assistência (opcional) só corrige a direção depois do impulso e fica
 * registrada no toque, no HUD e no relatório.
 */
export class CameraDriver implements PaddleDriver {
  readonly kind = 'camera' as const;
  assist = 0;
  /** Peso da inclinação medida (testes podem mudar). */
  orientTrust = ORIENT_TRUST;
  /** Modo 2D (null no modo 3D). */
  readonly p2: Pointer2D | null;
  private plane2 = PLANE_2D;
  /** Quadros intermediários da raquete entre as medidas da câmera (modo 2D). */
  private smooth = new Smoother2D();
  private smoothT = -1;
  /** Quando chegou a última medida (relógio do driver, s). */
  private lastSampleAt = 0;
  private prevBall2: THREE.Vector3 | null = null;
  private rngState = 0x2d2d2d;
  /** A face vermelha está virada para a mesa (forehand de quem segura com a vermelha na frente). */
  private redToTable = true;
  private anchor: { wall: number; game: number } | null = null;
  /** A raquete começa no meio da linha, fora da mesa, antes de qualquer imagem da câmera. */
  private center = PADDLE_HOME.clone();
  private normal = new THREE.Vector3(0, 0, -1);
  private up = new THREE.Vector3(0, 1, 0);
  private vel = new THREE.Vector3();
  /** Deslocamento da centralização (somado à posição medida da raquete e do corpo). */
  private offset = new THREE.Vector3();
  /** Centralizando: juntando a posição da raquete parada (null = já centralizou). */
  private recentering: { since: number; sum: THREE.Vector3; n: number } | null = { since: -1, sum: new THREE.Vector3(), n: 0 };
  private blendUntil = -1;
  /** Sem centralização: a primeira pose medida vale direto (sem deslizar desde o meio da linha). */
  private snapNext = false;
  /** A raquete pode bater na bola agora (rastreamento presente, recente e com confiança). */
  private canHit = false;
  private lastHitTime = -10;
  private pointStart = 0;
  private tossWanted: THREE.Vector3 | null = null;
  private lastTossPoll = -10;
  private freeHist: { t: number; y: number }[] = [];
  private headBase: number | null = null;
  private pendingSamples: TrackingSample[] = [];
  private pendingStrokes: StrokeSample[] = [];
  private hudTimer = 0;
  private pipCtx: CanvasRenderingContext2D | null = null;
  /** Erro ao abrir a câmera (mostrado no HUD). */
  failure: string | null = null;
  /** Último toque detectado (diagnóstico e testes). */
  lastContact: { time: number; margin: number; offCenter: number; tolerant: boolean; assist: number; edge: boolean } | null = null;

  constructor(
    private readonly src: TrackingSource,
    private readonly predictor: Predictor,
    private readonly solver: ShotSolver,
    private readonly opts: {
      handedness: 'destro' | 'canhoto';
      preview: boolean;
      clock?: () => number;
      /** Centraliza no começo (padrão). Desligado = coordenadas medidas, sem deslocamento (testes). */
      autoCenter?: boolean;
      /** '2d' (padrão do jogo) ou '3d'. Sem valor = '3d' (testes antigos). */
      mode?: CameraMode;
      /** Quadros intermediários da raquete no 2D. Sem valor = 'degraus' (como até a 1.3.1). */
      smooth?: SmoothMode;
    },
  ) {
    src.listeners.add(this.onTrack);
    // No 2D o alcance da calibração (passos numa sala pequena) não entra: o braço já cobre a mesa.
    this.p2 = opts.mode === '2d' ? new Pointer2D(PADDLE_HOME, () => this.src.profile, () => GAIN_2D * (this.src.reach ?? 1)) : null;
    if (this.p2) this.center.z = PLANE_2D;
    this.smooth.mode = opts.smooth ?? 'degraus';
    if (opts.autoCenter === false) {
      this.recentering = null;
      this.snapNext = true;
    }
  }

  /** Modo da raquete. */
  get mode(): CameraMode {
    return this.p2 ? '2d' : '3d';
  }

  private gauss(): number {
    const next = () => {
      this.rngState = (this.rngState + 0x6d2b79f5) >>> 0;
      let t = this.rngState;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
    const u = Math.max(1e-9, next());
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * next());
  }

  private get fh(): number {
    return this.opts.handedness === 'destro' ? 1 : -1;
  }

  private clock(): number {
    return this.opts.clock ? this.opts.clock() : performance.now() / 1000;
  }

  /**
   * Relógio da câmera para um instante do jogo. O jogo anda em passos fixos;
   * a cada quadro desenhado guardamos (relógio real, tempo do jogo) e os
   * passos do próximo quadro são espalhados no tempo real correspondente.
   */
  private wallFor(t: number): number {
    const now = this.clock();
    if (!this.anchor || now - this.anchor.wall > 0.25) return now;
    return Math.min(now + 0.03, this.anchor.wall + (t - this.anchor.game));
  }

  // ------------------------------------------------------------------ física

  step(body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null {
    if (this.p2) return this.step2d(this.p2, body, ctx, dt);
    const ps = this.src.paddle.state;
    const wall1 = this.wallFor(ctx.time + dt);
    const pose = ps && ps.present && !this.recentering ? this.src.paddle.poseAt(wall1) : null;
    body.center0.copy(this.center);
    body.normal0.copy(this.normal);
    if (pose && ps) {
      const target = clampToLimits(pose.center.clone().add(this.offset));
      if (pose.normal.z < -FACE_SWITCH) this.redToTable = true;
      else if (pose.normal.z > FACE_SWITCH) this.redToTable = false;
      const nTarget = trustedNormal(pose.normal, this.redToTable, this.orientTrust);
      if (this.snapNext) {
        this.center.copy(target);
        this.normal.copy(nTarget);
        body.center0.copy(this.center);
        body.normal0.copy(this.normal);
        this.snapNext = false;
      }
      const tau = wall1 < this.blendUntil ? RECENTER_BLEND_TAU : CORRECTION_TAU;
      const k = 1 - Math.exp(-dt / tau);
      const kn = 1 - Math.exp(-dt / ORIENT_TAU);
      this.center.lerp(target, k);
      this.normal.lerp(nTarget, kn).normalize();
      this.up.copy(pose.up);
      this.vel.copy(this.src.paddle.velocityAt?.(wall1) ?? ps.velocity);
      body.confidence = ps.confidence;
      body.sampleAge = Math.max(0, wall1 - ps.t);
    } else {
      // Sem rastreamento (ou centralizando): a raquete fica onde está, ou volta ao
      // meio da linha enquanto centraliza, e não bate na bola.
      if (this.recentering) this.center.lerp(PADDLE_HOME, 1 - Math.exp(-dt / RECENTER_BLEND_TAU));
      body.confidence = 0;
      body.sampleAge = ps ? Math.max(0, wall1 - ps.t) : 1;
      this.vel.multiplyScalar(0.9);
    }
    this.canHit = body.confidence >= MIN_CONTACT_CONFIDENCE && body.sampleAge <= MAX_SAMPLE_AGE;
    body.center1.copy(this.center);
    body.normal1.copy(this.normal);
    body.up.copy(this.up);
    body.velocity.copy(this.vel);
    if (!ctx.ballInPlay || !(ctx.receiving || ctx.serving)) return null;
    return this.fusedContact(body, ctx, dt);
  }

  // ------------------------------------------------------------------ modo 2D

  /**
   * Modo 2D: a raquete vai para onde a raquete de verdade está na imagem (lado
   * e altura), no plano de batida. A física não toca a bola sozinha: o toque é
   * decidido aqui, como no mouse (a bola passa pelo plano dentro da lâmina).
   */
  private step2d(p2: Pointer2D, body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null {
    const ps = this.src.paddle.state;
    const wall1 = this.wallFor(ctx.time + dt);
    body.center0.copy(this.center);
    body.normal0.copy(this.normal);
    const live = !!ps?.present && !!p2.ref && !this.recentering;
    let conf = 0;
    const age = ps ? Math.max(0, wall1 - ps.t) : 1;
    if (live && ps) {
      const L = PADDLE_LIMITS;
      // Medida nova do filtro: entra no gerador de quadros intermediários.
      if (p2.lastT > this.smoothT) {
        if (this.smoothT < 0) this.smooth.reset(p2.pos.x, p2.pos.y);
        this.smoothT = p2.lastT;
        this.smooth.push({ t: p2.lastT, at: this.lastSampleAt, x: p2.pos.x, y: p2.pos.y, vx: p2.vel.x, vy: p2.vel.y });
      }
      this.smooth.update(wall1, dt);
      const tx = THREE.MathUtils.clamp(this.smooth.x, L.xMin, L.xMax);
      const ty = THREE.MathUtils.clamp(this.smooth.y, L.yMin, L.yMax);
      if (this.snapNext) {
        this.center.x = tx;
        this.center.y = ty;
        this.snapNext = false;
      }
      if (wall1 < this.blendUntil) {
        const k = 1 - Math.exp(-dt / RECENTER_BLEND_TAU);
        this.center.x += (tx - this.center.x) * k;
        this.center.y += (ty - this.center.y) * k;
      } else if (this.smooth.mode === 'degraus') {
        const k = 1 - Math.exp(-dt / TAU_2D);
        this.center.x += (THREE.MathUtils.clamp(p2.pos.x, L.xMin, L.xMax) - this.center.x) * k;
        this.center.y += (THREE.MathUtils.clamp(p2.pos.y, L.yMin, L.yMax) - this.center.y) * k;
      } else {
        this.center.x = tx;
        this.center.y = ty;
      }
      this.vel.set(p2.vel.x, p2.vel.y, 0);
      conf = ps.confidence;
    } else {
      if (this.recentering) {
        const k = 1 - Math.exp(-dt / RECENTER_BLEND_TAU);
        this.center.x += (PADDLE_HOME.x - this.center.x) * k;
        this.center.y += (PADDLE_HOME.y - this.center.y) * k;
      }
      this.vel.multiplyScalar(0.9);
    }
    this.center.z += (this.plane2 - this.center.z) * (1 - Math.exp(-dt / 0.08));
    // Face virada para a mesa = a cor que a câmera vê; um pouco aberta, como quem bate.
    const nFace = new THREE.Vector3(0, 0.12, -1).normalize();
    const nRed = p2.faceToTable === 'red' ? nFace : nFace.negate();
    if (this.normal.dot(nRed) < -0.2) this.normal.copy(nRed);
    else this.normal.lerp(nRed, 1 - Math.exp(-dt / ORIENT_TAU)).normalize();
    this.up.copy(p2.up);
    this.canHit = live && conf >= MIN_CONTACT_CONFIDENCE && age <= MAX_SAMPLE_AGE;
    // A física não decide o toque no modo 2D (confiança 0 para ela).
    body.confidence = 0;
    body.sampleAge = age;
    body.center1.copy(this.center);
    body.normal1.copy(this.normal);
    body.up.copy(this.up);
    body.velocity.copy(this.vel);
    const hit = this.canHit ? this.contact2d(p2, ctx, conf) : null;
    this.prevBall2 = ctx.ballInPlay ? ctx.ball.p.clone() : null;
    return hit;
  }

  /** Toque no modo 2D: lado e altura medidos, profundidade automática, golpe guiado. */
  private contact2d(p2: Pointer2D, ctx: DriverContext, conf: number): ScriptedHit | null {
    const b = ctx.ball;
    if (!ctx.ballInPlay || ctx.time - this.lastHitTime < HIT_COOLDOWN) return null;
    const r = BALL_RADIUS;
    const margin = contactMargin2d(this.assist, conf);
    const inside = (p: THREE.Vector3, extra = 0) => {
      const ex = (p.x - this.center.x) / (BLADE_HW + r + margin + extra);
      const ey = (p.y - this.center.y) / (BLADE_HH + r + margin + extra);
      return ex * ex + ey * ey <= 1;
    };
    const sampleT = this.src.paddle.state?.t ?? 0;
    const sw = p2.swing(sampleT);
    // Menos assistência = mais erro natural na direção.
    const errScale = 1.4 - 0.8 * THREE.MathUtils.clamp(this.assist, 0, 1);
    if (ctx.serving) {
      // Saque: a bola descendo encontra a raquete (como no mouse).
      if (b.v.y >= -0.05 || b.p.y > this.center.y + 0.03 || !inside(b.p, 0.03)) return null;
      const { kind } = strokeFromMotion(sw.x, sw.y, b.p.y);
      const shot = serveShot({ ball: b.p, paddleX: this.center.x, velX: sw.x, speed2d: sw.length(), kind, gauss: () => this.gauss(), predictor: this.predictor, solver: this.solver, errScale });
      if (!shot) return null;
      this.lastHitTime = ctx.time;
      const offCenter = Math.hypot((b.p.x - this.center.x) / BLADE_HW, (b.p.y - this.center.y) / BLADE_HH);
      this.lastContact = { time: ctx.time, margin, offCenter, tolerant: offCenter > 1, assist: 1, edge: false };
      return { velocity: shot.velocity, spin: shot.spin, point: b.p.clone(), face: p2.faceToTable, kind: 'serve', spinKind: shot.kind, offCenter, tracked: true, assist: 1 };
    }
    if (!ctx.receiving || b.v.z <= 0 || !this.prevBall2) return null;
    const z = this.center.z;
    const prev = this.prevBall2;
    if (!(prev.z < z && b.p.z >= z)) return null;
    const t = (z - prev.z) / Math.max(1e-6, b.p.z - prev.z);
    const at = prev.clone().lerp(b.p, t);
    if (!inside(at)) return null;
    const { kind, power } = strokeFromMotion(sw.x, sw.y, at.y);
    const { velocity, spin } = returnShot({ at, paddleX: this.center.x, velX: sw.x, kind, power, gauss: () => this.gauss(), solver: this.solver, errScale });
    this.lastHitTime = ctx.time;
    const offCenter = Math.hypot((at.x - this.center.x) / BLADE_HW, (at.y - this.center.y) / BLADE_HH);
    this.lastContact = { time: ctx.time, margin, offCenter, tolerant: offCenter > 1, assist: 1, edge: false };
    return { velocity, spin, point: at, face: p2.faceToTable, kind, spinKind: kind, offCenter, tracked: true, assist: 1 };
  }

  /**
   * Profundidade automática do modo 2D: o plano de batida fica pouco antes do
   * limite; se a bola não chega lá numa altura boa, ele vem até o limite (nunca
   * para dentro da mesa).
   */
  onOpponentHit(ball: BallState, _time: number, isServe: boolean): void {
    if (!this.p2) return;
    this.prevBall2 = null;
    const pred = this.predictor.run(ball, 2.4, isServe ? 3 : 2, 2);
    const bounce = pred.events.find((e) => e.type === 'table' && e.side === 'near');
    let z = PLANE_2D;
    if (bounce) {
      const after = pred.samples.filter((s) => s.t > bounce.time);
      const ok = after.some((s) => s.p.z >= PLANE_2D && s.p.y > 0.8);
      if (!ok) z = PADDLE_LIMITS.zMin;
    }
    this.plane2 = z;
  }

  // ------------------------------------------------------------------ centralizar

  /** Começa a centralizar de novo (tecla C ou botão da pausa). */
  recenter(): void {
    this.recentering = { since: -1, sum: new THREE.Vector3(), n: 0 };
    this.p2?.startRecenter();
    this.smoothT = -1;
  }

  /** Já centralizou (a partida pode começar). */
  isReady(): boolean {
    return !this.recentering;
  }

  /** Junta a posição medida enquanto a raquete fica parada e centraliza. */
  private collectRecenter(ps: PaddleState | null, now: number): void {
    const r = this.recentering;
    if (!r) return;
    const still = !!ps?.present && ps.confidence >= MIN_CONTACT_CONFIDENCE && ps.velocity.length() < RECENTER_STILL;
    if (!still || !ps) {
      r.since = -1;
      r.sum.set(0, 0, 0);
      r.n = 0;
      return;
    }
    if (r.since < 0) r.since = now;
    r.sum.add(ps.center);
    r.n++;
    if (now - r.since >= RECENTER_HOLD && r.n >= 3) {
      const mean = r.sum.divideScalar(r.n);
      // Lado e profundidade: a posição de agora vira o meio da linha, fora da
      // mesa. A altura continua a medida (a calibração mediu a altura da mesa).
      this.offset.set(PADDLE_HOME.x - mean.x, 0, PADDLE_HOME.z - mean.z);
      this.recentering = null;
      this.blendUntil = this.clock() + 0.4;
    }
  }

  /** Toque visão + física com tolerância (ver comentário da classe). */
  fusedContact(body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null {
    if (body.confidence < MIN_CONTACT_CONFIDENCE || body.sampleAge > MAX_SAMPLE_AGE) return null;
    if (ctx.time - this.lastHitTime < HIT_COOLDOWN) return null;
    if (body.normal0.dot(body.normal1) < 0.5) return null;
    const b = ctx.ball;
    const r = BALL_RADIUS;
    const p0 = b.p;
    const p1 = b.p.clone().addScaledVector(b.v, dt);
    const d0 = p0.clone().sub(body.center0).dot(body.normal0);
    const d1 = p1.clone().sub(body.center1).dot(body.normal1);
    const side = Math.sign(d0) || 1;
    const s0 = d0 * side, s1 = d1 * side;
    // A lâmina vale como se fosse mais grossa (tolerância de profundidade): a
    // bola conta quando entra nessa "casca" neste passo, vindo da frente.
    const shell = r + depthTolerance(body.confidence, ctx.serving);
    const crossed = s0 >= r && s1 < r;
    const entered = s1 < shell && s0 >= s1 && s0 > -r;
    if (!crossed && !entered) return null;
    const t = crossed && s0 - s1 > 1e-9 ? THREE.MathUtils.clamp((s0 - r) / (s0 - s1), 0, 1) : 1;
    const center = body.center0.clone().lerp(body.center1, t);
    const normal = body.normal0.clone().lerp(body.normal1, t).normalize();
    const ballAt = p0.clone().lerp(p1, t);
    const rel = ballAt.clone().sub(center);
    const up = body.up.clone().addScaledVector(normal, -body.up.dot(normal)).normalize();
    const right = new THREE.Vector3().crossVectors(up, normal);
    const margin = contactMargin(this.assist, body.confidence);
    const rx = rel.dot(right), ry = rel.dot(up);
    const ex = rx / (body.halfWidth + r * 0.6 + margin);
    const ey = ry / (body.halfHeight + r * 0.6 + margin);
    if (ex * ex + ey * ey > 1) return null;
    let n = normal.clone().multiplyScalar(side);
    const relVel = b.v.clone().sub(body.velocity);
    const relSp = relVel.length();
    let edge = false;
    if (relSp > 1e-3) {
      // De onde a bola vem, vista da raquete.
      const toward = relVel.clone().multiplyScalar(-1 / relSp);
      const c = toward.dot(n);
      if (c < -0.3) return null;
      if (c < EDGE_COS) {
        n = faceToward(n, toward, EDGE_COS);
        edge = true;
      }
    }
    if (relVel.dot(n) >= 0) return null;
    const out: BallState = { p: ballAt.clone(), v: b.v.clone(), w: b.w.clone() };
    const approach = contactImpulse(out, n, body.velocity, DEFAULT_PARAMS.paddleRestitution, DEFAULT_PARAMS.paddleFriction);
    if (approach <= 0) return null;
    const offCenter = Math.hypot(rx / body.halfWidth, ry / body.halfHeight);
    let assisted = 0;
    if (this.assist > 0) {
      const v = assistReturn(out, 'near', this.assist, ctx.serving, this.predictor, this.solver);
      if (v) {
        out.v.copy(v);
        assisted = this.assist;
      }
    }
    this.lastHitTime = ctx.time;
    const kind = classifyContact(body.velocity, ballAt.y, ctx.serving);
    this.lastContact = { time: ctx.time, margin, offCenter, tolerant: offCenter > 1 || edge, assist: assisted, edge };
    return {
      velocity: out.v,
      spin: out.w,
      point: ballAt,
      face: side > 0 ? 'red' : 'black',
      kind,
      spinKind: spinKindOf(out.v, out.w, kind),
      offCenter,
      tracked: true,
      assist: assisted,
    };
  }

  // ------------------------------------------------------------------ saque

  /** Lançamento pela tecla espaço (alternativa ao gesto). */
  requestToss(): void {
    if (this.clock() - this.lastTossPoll < 0.2) this.tossWanted = new THREE.Vector3(0, 2.6, 0);
  }

  takeTossRequest(ctx: DriverContext): THREE.Vector3 | null {
    this.lastTossPoll = this.clock();
    if (!this.tossWanted || ctx.time - this.pointStart < 0.5) return null;
    const v = this.tossWanted;
    this.tossWanted = null;
    this.src.motion.tossAt = this.clock();
    return v;
  }

  /** Gesto de lançamento: a mão livre sobe rápido pelo menos 7 cm. */
  private detectToss(body: BodyState | null): void {
    if (!body?.present) return;
    const t = body.t;
    const y = body.freeWrist.y;
    this.freeHist.push({ t, y });
    while (this.freeHist.length > 2 && t - this.freeHist[0].t > TOSS_WINDOW) this.freeHist.shift();
    if (this.clock() - this.lastTossPoll > 0.2 || this.tossWanted) return;
    const low = Math.min(...this.freeHist.map((s) => s.y));
    if (y - low >= TOSS_RISE && body.freeWristVel.y > TOSS_HAND_SPEED) {
      const fv = body.freeWristVel;
      const vy = THREE.MathUtils.clamp(fv.y * 1.4, 2.0, 3.4);
      // Para frente (rumo à mesa) a bola não vai: a raquete não passa do limite antes da linha.
      this.tossWanted = new THREE.Vector3(THREE.MathUtils.clamp(fv.x * 0.15, -0.25, 0.25), vy, THREE.MathUtils.clamp(fv.z * 0.15, 0, 0.2));
      this.freeHist = [];
    }
  }

  /**
   * Onde a bola fica antes do saque: na mão livre, atrás da linha de fundo e
   * ao alcance da raquete (que para antes da linha).
   */
  holdPosition(): THREE.Vector3 {
    const b = this.src.human.state;
    const zMin = PADDLE_LIMITS.zMin + 0.05;
    if (this.p2) {
      const f = this.p2.free;
      if (f && this.p2.ref && !this.recentering) return new THREE.Vector3(THREE.MathUtils.clamp(f.p.x, -0.76, 0.76), THREE.MathUtils.clamp(f.p.y, 0.8, 1.5), zMin);
      return new THREE.Vector3(-0.2 * this.fh, 0.98, zMin);
    }
    if (b?.present && !this.recentering) {
      const w = b.freeWrist.clone().add(this.offset);
      return new THREE.Vector3(THREE.MathUtils.clamp(w.x, -0.76, 0.76), THREE.MathUtils.clamp(w.y, 0.8, 1.5), THREE.MathUtils.clamp(w.z, zMin, PADDLE_LIMITS.zMax - 0.1));
    }
    return new THREE.Vector3(-0.2 * this.fh, 0.98, zMin + 0.03);
  }

  onPointStart(_server: Player, time: number): void {
    this.tossWanted = null;
    this.pointStart = time;
    this.lastHitTime = -10;
    this.plane2 = PLANE_2D;
    this.prevBall2 = null;
  }

  // ------------------------------------------------------------------ desenho

  /**
   * Pose para desenhar. Sempre existe: antes da câmera a raquete aparece no
   * meio da linha. Fica translúcida ("fantasma") quando não pode bater na bola
   * (centralizando, sem rastreamento, confiança baixa ou imagem atrasada).
   */
  renderPose(): PaddlePose | null {
    return { center: this.center.clone(), normal: this.normal.clone(), up: this.up.clone(), ghost: !this.canHit };
  }

  bodyPosition(): { x: number; z: number } | null {
    const b = this.src.human.state;
    if (this.p2) return b?.present && this.p2.bodyX !== null ? { x: this.p2.bodyX, z: 1.9 } : null;
    return b?.present ? { x: b.hips.x + this.offset.x, z: b.hips.z + this.offset.z } : null;
  }

  /** Cabeça do jogador para a câmera em primeira pessoa (x lateral, y agachar). */
  headOffset(): { x: number; y: number } | null {
    const b = this.src.human.state;
    if (!b?.present) return null;
    if (this.p2) return this.p2.bodyX === null ? null : { x: this.p2.bodyX * 0.9, y: -this.p2.crouch };
    if (this.headBase === null) this.headBase = b.head.y;
    this.headBase += (b.head.y - this.headBase) * 0.002;
    return { x: (b.head.x + this.offset.x) * 0.9, y: b.head.y - this.headBase };
  }

  // ------------------------------------------------------------------ rastreamento na tela

  private onTrack = (st: TrackState): void => {
    const body = st.body, ps = st.paddle;
    this.lastSampleAt = this.clock();
    if (this.p2) {
      const now = st.result.t / 1000;
      if (!this.recentering && !this.p2.ref && ps?.present && ps.img && body?.present) {
        // Sem centralização (testes): a primeira posição medida vira o meio da linha.
        this.p2.ref = { cx: ps.img.x, cy: ps.img.y, s: Math.max(0.02, body.img.shoulderW), aspect: body.img.aspect ?? 9 / 16, noseY: body.img.noseY };
      }
      if (this.recentering) {
        if (this.p2.collectRecenter(ps, body, now, MIN_CONTACT_CONFIDENCE)) {
          this.recentering = null;
          this.blendUntil = this.clock() + 0.4;
        }
      }
      if (!this.recentering) this.p2.update(ps, body, this.src.profile);
    } else if (this.recentering) this.collectRecenter(ps, st.result.t / 1000);
    this.pendingSamples.push({
      t: st.result.t / 1000,
      body: !!body?.present,
      paddle: !!ps?.present && ps.confidence >= MIN_CONTACT_CONFIDENCE,
      confidence: ps?.present ? ps.confidence : 0,
      latencyMs: this.src.latencyMs,
      fps: this.src.processedFps,
    });
    if (this.pendingSamples.length > 600) this.pendingSamples.splice(0, 300);
    if (st.stroke) {
      this.pendingStrokes.push({ label: st.stroke.label, confidence: st.stroke.confidence, swingSpeed: st.stroke.peakSpeed, source: 'medido' });
      if (this.pendingStrokes.length > 200) this.pendingStrokes.shift();
    }
    if (this.p2) this.detectToss2d();
    else this.detectToss(body);
  };

  /** Gesto do saque no modo 2D: a mão livre sobe rápido pelo menos 7 cm (medido na imagem). */
  private detectToss2d(): void {
    const f = this.p2?.free;
    if (!f) return;
    this.freeHist.push({ t: f.t, y: f.p.y });
    while (this.freeHist.length > 2 && f.t - this.freeHist[0].t > TOSS_WINDOW) this.freeHist.shift();
    if (this.clock() - this.lastTossPoll > 0.2 || this.tossWanted) return;
    const low = Math.min(...this.freeHist.map((s) => s.y));
    if (f.p.y - low >= TOSS_RISE && f.v.y > TOSS_HAND_SPEED) {
      const vy = THREE.MathUtils.clamp(f.v.y * 1.4, 2.0, 3.4);
      this.tossWanted = new THREE.Vector3(THREE.MathUtils.clamp(f.v.x * 0.15, -0.25, 0.25), vy, 0.05);
      this.freeHist = [];
    }
  }

  /** As medidas de quadros por segundo do sensor até o jogo. */
  rates(): CameraRates {
    const s = this.src;
    return {
      source: s.camera.sourceFps ?? s.camera.fps ?? 0,
      mode: s.camera.mode?.frameRate ?? 0,
      page: s.camera.fps ?? 0,
      analyzed: s.processedFps,
      latencyMs: s.latencyMs,
      keep30: s.keep30?.state,
      phone: !!s.camera.isExternal,
    };
  }

  status(): TrackingStatus {
    const s = this.src;
    const fps = s.processedFps;
    const lat = s.latencyMs;
    const body = s.human.state;
    const ps = s.paddle.state;
    const live = s.camera.state === 'ao-vivo';
    const camera: TrackingStatus['camera'] = !live || this.failure || s.workerState === 'erro' ? 'bad' : fps >= 24 ? 'ok' : fps >= 15 ? 'warn' : s.latest ? 'bad' : 'warn';
    const bodySt: TrackingStatus['body'] = body?.present ? (body.confidence >= 0.6 ? 'ok' : 'warn') : 'bad';
    const paddleSt: TrackingStatus['paddle'] = ps?.present ? (ps.confidence >= 0.6 ? 'ok' : ps.confidence >= MIN_CONTACT_CONFIDENCE ? 'warn' : 'bad') : 'bad';
    let message: string | null = null;
    const phone = !!s.camera.isExternal;
    if (this.failure) message = `Câmera indisponível: ${this.failure}`;
    else if (s.workerState === 'erro') message = s.workerError ?? 'A visão computacional falhou.';
    // Câmera com erro (desconectada, celular caiu): mostra o motivo, nunca "abrindo".
    else if (s.camera.state === 'erro') message = s.camera.error ?? (phone ? 'O vídeo do celular parou.' : 'A câmera parou.');
    else if (!live) message = phone ? 'Ligando o vídeo do celular...' : 'Abrindo a câmera...';
    else if ((s.camera.frameAgeMs ?? 0) > 1500)
      message = phone ? 'O celular parou de mandar imagem: deixe a página do jogo aberta no celular, com a tela ligada' : 'A câmera parou de mandar imagem: veja se o cabo continua ligado ou se outro programa pegou a câmera';
    else if (s.workerState !== 'pronto') message = 'Carregando a visão computacional...';
    else if (!s.latest) message = 'Aguardando a primeira imagem analisada...';
    else if (!body?.present) message = 'Você saiu da imagem: fique inteiro na frente da câmera';
    else if (!ps?.present) message = 'Raquete perdida: deixe a mão da raquete visível para a câmera';
    else if (this.recentering) message = 'Segure a raquete parada na sua frente: ela vai para o meio da mesa';
    else if (ps.confidence < MIN_CONTACT_CONFIDENCE)
      message =
        ps.source === 'braço' || ps.source === 'cor+braço'
          ? 'Raquete com pouca confiança: só o braço aparece, mostre a mão da raquete para a câmera'
          : 'Raquete com pouca confiança: mais luz na sua frente e a mão da raquete visível';
    // Onde os quadros se perdem: câmera (pouca luz ou modo lento), página ou análise.
    else message = rateMessage(this.rates());
    return { camera, body: bodySt, paddle: paddleSt, fps, latencyMs: lat, message, chip: cameraChip(this.rates()) };
  }

  trackingTick(sink: TrackingSink, dt: number): void {
    this.anchor = { wall: this.clock(), game: sink.game.time };
    sink.analyzer.onPaddleMotion(sink.game.time, this.src.paddle.state?.present ? this.vel.length() : 0);
    for (const s of this.pendingSamples) sink.analyzer.onTracking(s);
    for (const s of this.pendingStrokes) sink.analyzer.onStroke(s);
    this.pendingSamples.length = 0;
    this.pendingStrokes.length = 0;
    this.hudTimer -= dt;
    if (this.hudTimer <= 0) {
      this.hudTimer = 0.2;
      sink.hud.setTracking(this.status());
    }
    if (this.opts.preview) {
      sink.hud.showPip(true);
      this.pipCtx ??= sink.hud.pip.getContext('2d');
      if (this.pipCtx) drawPreview(this.pipCtx, this.src.camera.state === 'ao-vivo' ? this.src.camera.video : null, this.src.latest, { paddleWrist: this.src.profile.paddleWrist });
    }
  }

  dispose(): void {
    this.src.listeners.delete(this.onTrack);
  }
}
