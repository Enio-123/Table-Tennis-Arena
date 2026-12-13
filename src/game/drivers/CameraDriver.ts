import * as THREE from 'three';
import { contactImpulse, MAX_SAMPLE_AGE, MIN_CONTACT_CONFIDENCE, type BallState, type PaddleBody } from '../../physics/PhysicsEngine';
import { BALL_RADIUS, DEFAULT_PARAMS } from '../../physics/params';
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
import { drawPreview } from '../../ui/preview';

/** O que o driver usa do sistema de visão (o VisionSystem cumpre; os testes usam um falso). */
export interface TrackingSource {
  paddle: { state: PaddleState | null; poseAt(now: number): PaddlePose | null; velocityAt?(now: number): THREE.Vector3 | null };
  human: { state: BodyState | null };
  motion: { tossAt: number };
  profile: { paddleWrist: 15 | 16 };
  camera: { state: string; video: HTMLVideoElement | null; error?: string | null };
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

/** Constante de tempo da correção suave quando chega uma amostra nova (s). */
const CORRECTION_TAU = 0.02;
const ORIENT_TAU = 0.03;
const HIT_COOLDOWN = 0.12;
/** Subida mínima da mão livre para contar como lançamento do saque. */
const TOSS_RISE = 0.07;
const TOSS_WINDOW = 0.3;
const TOSS_HAND_SPEED = 0.6;

/** Tolerância de contato (m) somada ao raio da lâmina: erro de medida + assistência escolhida. */
export function contactMargin(assist: number, confidence: number): number {
  return 0.02 + THREE.MathUtils.clamp(assist, 0, 1) * 0.06 + (1 - THREE.MathUtils.clamp(confidence, 0, 1)) * 0.03;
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
  private anchor: { wall: number; game: number } | null = null;
  private center = new THREE.Vector3(0.3, 0.95, 1.55);
  private normal = new THREE.Vector3(0, 0, -1);
  private up = new THREE.Vector3(0, 1, 0);
  private vel = new THREE.Vector3();
  private haveCenter = false;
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
  lastContact: { time: number; margin: number; offCenter: number; tolerant: boolean; assist: number } | null = null;

  constructor(
    private readonly src: TrackingSource,
    private readonly predictor: Predictor,
    private readonly solver: ShotSolver,
    private readonly opts: { handedness: 'destro' | 'canhoto'; preview: boolean; clock?: () => number },
  ) {
    src.listeners.add(this.onTrack);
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
    const ps = this.src.paddle.state;
    const wall1 = this.wallFor(ctx.time + dt);
    const pose = ps && ps.present ? this.src.paddle.poseAt(wall1) : null;
    if (pose && ps) {
      if (!this.haveCenter) {
        this.center.copy(pose.center);
        this.normal.copy(pose.normal);
        this.haveCenter = true;
      }
    }
    body.center0.copy(this.center);
    body.normal0.copy(this.normal);
    if (pose && ps) {
      const k = 1 - Math.exp(-dt / CORRECTION_TAU);
      const kn = 1 - Math.exp(-dt / ORIENT_TAU);
      const vel = this.src.paddle.velocityAt?.(wall1) ?? ps.velocity;
      this.center.addScaledVector(vel, dt).lerp(pose.center, k);
      this.normal.lerp(pose.normal, kn).normalize();
      this.up.copy(pose.up);
      this.vel.copy(vel);
      body.confidence = ps.confidence;
      body.sampleAge = Math.max(0, wall1 - ps.t);
    } else {
      body.confidence = 0;
      body.sampleAge = ps ? Math.max(0, wall1 - ps.t) : 1;
      this.vel.multiplyScalar(0.9);
    }
    body.center1.copy(this.center);
    body.normal1.copy(this.normal);
    body.up.copy(this.up);
    body.velocity.copy(this.vel);
    if (!ctx.ballInPlay || !(ctx.receiving || ctx.serving)) return null;
    return this.fusedContact(body, ctx, dt);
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
    if (!(s0 >= r && s1 < r)) return null;
    const t = s0 - s1 > 1e-9 ? THREE.MathUtils.clamp((s0 - r) / (s0 - s1), 0, 1) : 1;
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
    const n = normal.clone().multiplyScalar(side);
    const relVel = b.v.clone().sub(body.velocity);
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
    this.lastContact = { time: ctx.time, margin, offCenter, tolerant: offCenter > 1, assist: assisted };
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
      this.tossWanted = new THREE.Vector3(THREE.MathUtils.clamp(fv.x * 0.15, -0.25, 0.25), vy, THREE.MathUtils.clamp(fv.z * 0.15, -0.25, 0.25));
      this.freeHist = [];
    }
  }

  holdPosition(): THREE.Vector3 {
    const b = this.src.human.state;
    if (b?.present) {
      const w = b.freeWrist;
      return new THREE.Vector3(THREE.MathUtils.clamp(w.x, -0.76, 0.76), THREE.MathUtils.clamp(w.y, 0.8, 1.5), Math.max(1.42, w.z));
    }
    return new THREE.Vector3(-0.2 * this.fh, 0.98, 1.58);
  }

  onPointStart(_server: Player, time: number): void {
    this.tossWanted = null;
    this.pointStart = time;
    this.lastHitTime = -10;
  }

  // ------------------------------------------------------------------ desenho

  renderPose(): PaddlePose | null {
    if (!this.haveCenter) return null;
    return { center: this.center.clone(), normal: this.normal.clone(), up: this.up.clone() };
  }

  bodyPosition(): { x: number; z: number } | null {
    const b = this.src.human.state;
    return b?.present ? { x: b.hips.x, z: b.hips.z } : null;
  }

  /** Cabeça do jogador para a câmera em primeira pessoa (x lateral, y agachar). */
  headOffset(): { x: number; y: number } | null {
    const b = this.src.human.state;
    if (!b?.present) return null;
    if (this.headBase === null) this.headBase = b.head.y;
    this.headBase += (b.head.y - this.headBase) * 0.002;
    return { x: b.head.x * 0.9, y: b.head.y - this.headBase };
  }

  // ------------------------------------------------------------------ rastreamento na tela

  private onTrack = (st: TrackState): void => {
    const body = st.body, ps = st.paddle;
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
    this.detectToss(body);
  };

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
    if (this.failure) message = `Câmera indisponível: ${this.failure}`;
    else if (s.workerState === 'erro') message = s.workerError ?? 'A visão computacional falhou.';
    else if (!live) message = 'Abrindo a câmera...';
    else if (s.workerState !== 'pronto') message = 'Carregando a visão computacional...';
    else if (!s.latest) message = 'Aguardando a primeira imagem analisada...';
    else if (!body?.present) message = 'Você saiu da imagem: fique inteiro na frente da câmera';
    else if (!ps?.present) message = 'Raquete perdida: deixe a mão da raquete visível para a câmera';
    else if (ps.confidence < MIN_CONTACT_CONFIDENCE)
      message =
        ps.source === 'braço' || ps.source === 'cor+braço'
          ? 'Raquete com pouca confiança: só o braço aparece, mostre a mão da raquete para a câmera'
          : 'Raquete com pouca confiança: mais luz na sua frente e a mão da raquete visível';
    else if (fps > 0 && fps < 15) message = `Câmera lenta (${Math.round(fps)} quadros/s): golpes rápidos ficam borrados`;
    return { camera, body: bodySt, paddle: paddleSt, fps, latencyMs: lat, message };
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
