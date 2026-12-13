import * as THREE from 'three';
import type { BallState, PaddleBody } from '../../physics/PhysicsEngine';
import type { Predictor } from '../../ai/Predictor';
import { ShotSolver, spinFor } from '../../ai/ShotSolver';
import type { SpinKind } from '../../ai/PlayerModel';
import type { PaddlePose } from '../../ai/StrokeAnimator';
import { solveServe } from '../Assist';
import type { DriverContext, PaddleDriver, ScriptedHit, StrokeLabel } from '../types';
import type { Player } from '../Referee';

/** Plano padrão de contato do modo mouse (pouco atrás da linha de fundo). */
export const MOUSE_PLANE_Z = 1.35;
const CONTACT_RADIUS = 0.17;
const BASE_SPEED: Record<SpinKind, number> = { block: 5.5, flat: 8, topspin: 10, backspin: 6.5, sidespin: 8.5, smash: 14 };

/**
 * Raquete controlada pelo mouse (ou toque). Não é rastreamento real: o toque
 * é assistido (zona de contato generosa, profundidade automática) e o jogo
 * mostra "MOUSE · ASSISTIDO" na tela e no relatório. O tipo de golpe vem do
 * movimento do mouse no instante do toque: para cima = topspin, para baixo =
 * backspin, para o lado = sidespin, parado = bloqueio.
 */
export class MouseDriver implements PaddleDriver {
  readonly kind = 'mouse' as const;
  assist = 1;
  /** Posição pedida pelo ponteiro no plano de contato. */
  private aim = new THREE.Vector2(0.25, 1.0);
  private pos = new THREE.Vector3(0.25, 1.0, MOUSE_PLANE_Z);
  private vel = new THREE.Vector3();
  private prevPos = new THREE.Vector3(0.25, 1.0, MOUSE_PLANE_Z);
  private planeZ = MOUSE_PLANE_Z;
  private wantToss = false;
  private tossed = false;
  private swing: { t0: number; kind: StrokeLabel; dir: THREE.Vector3; face: 'red' | 'black' } | null = null;
  private lastHitTime = -1;
  private prevBall = new THREE.Vector3();
  private hasPrevBall = false;
  private rng: () => number;
  /** Último cruzamento da bola pelo plano de contato (diagnóstico e testes). */
  lastCross: { ball: THREE.Vector3; paddle: THREE.Vector3 } | null = null;
  /** Onde o jogador "está" (x, z) — a câmera acompanha. */
  bodyX = 0;

  constructor(
    private readonly predictor: Predictor,
    private readonly solver: ShotSolver = new ShotSolver(),
    public handedness: 'destro' | 'canhoto' = 'destro',
    seed = 0,
  ) {
    let s = seed >>> 0 || 0x9e3779b9;
    this.rng = () => {
      s = (s + 0x6d2b79f5) >>> 0;
      let t = s;
      t = Math.imul(t ^ (t >>> 15), t | 1);
      t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
      return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
    };
  }

  /** Velocidade atual da raquete (m/s), para medir o tempo de reação. */
  get speed(): number {
    return this.vel.length();
  }

  /** Plano de contato atual (a câmera usa para projetar o ponteiro). */
  get contactPlaneZ(): number {
    return this.planeZ;
  }

  /** Ponteiro projetado no plano de contato (coordenadas do jogo). */
  setAim(x: number, y: number): void {
    this.aim.set(THREE.MathUtils.clamp(x, -1.05, 1.05), THREE.MathUtils.clamp(y, 0.78, 1.65));
  }

  /** Clique ou espaço: lança a bola no saque. */
  requestToss(): void {
    this.wantToss = true;
  }

  private gauss(): number {
    const u = Math.max(1e-9, this.rng());
    const v = this.rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  onPointStart(server: Player, time = 0): void {
    this.tossed = false;
    this.wantToss = false;
    this.swing = null;
    this.planeZ = MOUSE_PLANE_Z;
    this.hasPrevBall = false;
    void server;
    void time;
  }

  onOpponentHit(ball: BallState, _time = 0, isServe = false): void {
    this.hasPrevBall = false;
    // Profundidade automática: bola curta puxa o plano de contato para frente.
    const pred = this.predictor.run(ball, 2.4, isServe ? 3 : 2, 2);
    const bounce = pred.events.find((e) => e.type === 'table' && e.side === 'near');
    let z = MOUSE_PLANE_Z;
    if (bounce) {
      const after = pred.samples.filter((s) => s.t > bounce.time);
      const crosses = after.some((s) => s.p.z >= MOUSE_PLANE_Z && s.p.y > 0.8);
      if (!crosses && after.length) {
        let apex = after[0];
        for (const s of after) if (s.p.y > apex.p.y) apex = s;
        z = Math.max(0.55, apex.p.z);
      }
    }
    this.planeZ = z;
  }

  step(body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null {
    body.enabled = false;
    const ballP = ctx.ball.p;
    // Segue o ponteiro com suavização curta (~25 ms).
    const k = 1 - Math.exp(-dt / 0.025);
    this.prevPos.copy(this.pos);
    let zTarget = this.planeZ;
    if (ctx.serving || ctx.state === 'serve-wait') zTarget = Math.max(1.45, ballP.z);
    this.pos.x += (this.aim.x - this.pos.x) * k;
    this.pos.y += (this.aim.y - this.pos.y) * k;
    this.pos.z += (zTarget - this.pos.z) * (1 - Math.exp(-dt / 0.08));
    const v = this.prevPos.clone().sub(this.pos).multiplyScalar(-1 / dt);
    this.vel.lerp(v, 1 - Math.exp(-dt / 0.05));
    this.bodyX += (this.pos.x - 0.28 * this.fhSign() - this.bodyX) * (1 - Math.exp(-dt / 0.35));
    body.center0.copy(body.center1);
    body.center1.copy(this.pos);
    body.velocity.copy(this.vel);

    if (!ctx.ballInPlay || ctx.time - this.lastHitTime < 0.15) {
      this.prevBall.copy(ballP);
      this.hasPrevBall = ctx.ballInPlay;
      return null;
    }
    let hit: ScriptedHit | null = null;
    if (ctx.serving) hit = this.tryServe(ctx);
    else if (ctx.receiving && ctx.ball.v.z > 0 && this.hasPrevBall) hit = this.tryReturn(ctx);
    this.prevBall.copy(ballP);
    this.hasPrevBall = true;
    if (hit) this.lastHitTime = ctx.time;
    return hit;
  }

  private fhSign(): number {
    return this.handedness === 'destro' ? 1 : -1;
  }

  private strokeFromMotion(ballY: number): { kind: SpinKind; power: number } {
    const vy = this.vel.y, vx = this.vel.x;
    const speed = Math.hypot(vx, vy);
    let kind: SpinKind = 'flat';
    if (vy > 2.5 && ballY > 1.02) kind = 'smash';
    else if (vy > 0.9 && vy >= Math.abs(vx) * 0.7) kind = 'topspin';
    else if (vy < -0.8 && -vy >= Math.abs(vx) * 0.7) kind = 'backspin';
    else if (Math.abs(vx) > 1.4) kind = 'sidespin';
    else if (speed < 0.4) kind = 'block';
    return { kind, power: THREE.MathUtils.clamp(0.85 + speed * 0.08, 0.85, 1.25) };
  }

  private tryReturn(ctx: DriverContext): ScriptedHit | null {
    const b = ctx.ball.p;
    const z = this.pos.z;
    if (!(this.prevBall.z < z && b.z >= z)) return null;
    const t = (z - this.prevBall.z) / Math.max(1e-6, b.z - this.prevBall.z);
    const at = this.prevBall.clone().lerp(b, t);
    this.lastCross = { ball: at.clone(), paddle: this.pos.clone() };
    if (Math.abs(at.x - this.pos.x) > CONTACT_RADIUS || Math.abs(at.y - this.pos.y) > CONTACT_RADIUS) return null;
    const { kind, power } = this.strokeFromMotion(at.y);
    const speed = BASE_SPEED[kind] * power;
    // Mira: raquete à direita da bola manda a bola para a esquerda (face angulada) + movimento lateral.
    const tx = THREE.MathUtils.clamp(-(this.pos.x - at.x) * 3.2 + this.vel.x * 0.12 + at.x * 0.25, -0.62, 0.62);
    const depth = THREE.MathUtils.clamp((speed - 5) / 9, 0, 1);
    const target = new THREE.Vector3(tx, 0.76, -(0.42 + depth * 0.78));
    const err = 0.035 + (speed / 14) * 0.1;
    target.x += this.gauss() * err;
    target.z += this.gauss() * err;
    const dir = Math.sign(this.vel.x) || 1;
    const spin = spinFor(kind, -1, 0.95);
    if (kind === 'sidespin') spin.y *= dir;
    const sol = this.solver.solve({ from: at, target, spin, speed, netClearance: kind === 'smash' ? 0.02 : 0.04 });
    const velocity = sol ? sol.velocity : new THREE.Vector3(0, 0.6, -speed * 0.8);
    const face: 'red' | 'black' = at.x - this.bodyX >= 0 === (this.fhSign() > 0) ? 'red' : 'black';
    this.swing = { t0: ctx.time, kind, dir: velocity.clone().normalize(), face };
    return { velocity, spin, point: at, face, kind, spinKind: kind, offCenter: Math.hypot(at.x - this.pos.x, at.y - this.pos.y) };
  }

  private tryServe(ctx: DriverContext): ScriptedHit | null {
    const b = ctx.ball;
    if (b.v.y >= -0.05) return null;
    if (b.p.y > this.pos.y + 0.03) return null;
    if (Math.abs(b.p.x - this.pos.x) > CONTACT_RADIUS + 0.05 || Math.abs(b.p.y - this.pos.y) > CONTACT_RADIUS + 0.05) return null;
    const { kind } = this.strokeFromMotion(b.p.y);
    const serveKind: SpinKind = kind === 'smash' ? 'topspin' : kind === 'block' ? 'flat' : kind;
    const long = Math.hypot(this.vel.x, this.vel.y) > 1.6;
    const target2 = new THREE.Vector3(THREE.MathUtils.clamp(this.pos.x * 0.7, -0.55, 0.55), 0.76, long ? -1.12 : -0.52);
    target2.x += this.gauss() * 0.05;
    target2.z += this.gauss() * 0.05;
    const spin = spinFor(serveKind, -1, 0.8);
    if (serveKind === 'sidespin') spin.y *= Math.sign(this.vel.x) || 1;
    const v = solveServe(b.p.clone(), target2, spin, this.predictor, this.solver);
    if (!v) return null;
    this.swing = { t0: ctx.time, kind: 'serve', dir: v.clone().normalize(), face: 'red' };
    return { velocity: v, spin, point: b.p.clone(), face: 'red', kind: 'serve', spinKind: serveKind, offCenter: 0 };
  }

  takeTossRequest(ctx: DriverContext): THREE.Vector3 | null {
    if (!this.wantToss || this.tossed) return null;
    this.wantToss = false;
    this.tossed = true;
    void ctx;
    return new THREE.Vector3(0, 2.6, 0);
  }

  holdPosition(): THREE.Vector3 {
    return new THREE.Vector3(THREE.MathUtils.clamp(this.bodyX + 0.12 * this.fhSign(), -0.7, 0.7), 0.98, 1.58);
  }

  renderPose(t: number): PaddlePose {
    const fh = this.pos.x - this.bodyX >= 0 === (this.fhSign() > 0);
    const center = this.pos.clone();
    // Face vermelha para a mesa no forehand; no backhand a preta fica para a frente.
    const normal = new THREE.Vector3(0, 0.12, fh ? -1 : 1).normalize();
    const up = new THREE.Vector3(0.38 * (fh ? 1 : -1) * this.fhSign(), 1, 0.12).normalize();
    if (this.swing) {
      const s = (t - this.swing.t0) / 0.26;
      if (s >= 1 || s < 0) this.swing = null;
      else {
        const e = Math.sin(s * Math.PI);
        const lift = this.swing.kind === 'backspin' ? -0.1 : this.swing.kind === 'block' ? 0.02 : 0.14;
        center.addScaledVector(this.swing.dir, e * 0.16);
        center.y += e * lift;
        const tilt = this.swing.kind === 'backspin' ? 0.5 : this.swing.kind === 'topspin' || this.swing.kind === 'smash' ? -0.45 : 0;
        normal.applyAxisAngle(new THREE.Vector3(1, 0, 0), tilt * e * (fh ? 1 : -1));
      }
    }
    return { center, normal, up };
  }

  bodyPosition(): { x: number; z: number } {
    return { x: this.bodyX, z: 1.9 };
  }
}
