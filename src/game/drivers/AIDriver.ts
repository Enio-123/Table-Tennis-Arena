import * as THREE from 'three';
import type { BallState, PaddleBody } from '../../physics/PhysicsEngine';
import { AIEngine } from '../../ai/AIEngine';
import type { PaddlePose } from '../../ai/StrokeAnimator';
import type { DriverContext, PaddleDriver, ScriptedHit } from '../types';
import type { Player } from '../Referee';

/** Rotação de 180° em torno de Y: troca o lado da mesa (vale para posição, velocidade e giro). */
export function mirror(v: THREE.Vector3, out = new THREE.Vector3()): THREE.Vector3 {
  return out.set(-v.x, v.y, -v.z);
}

function mirrorBall(b: BallState): BallState {
  return { p: mirror(b.p), v: mirror(b.v), w: mirror(b.w) };
}

/**
 * Coloca a IA em um lado da mesa. A IA pensa sempre como lado 'far'; no lado
 * 'near' (robô de teste ou IA contra IA) tudo é espelhado na entrada e na saída.
 */
export class AIDriver implements PaddleDriver {
  readonly kind = 'bot' as const;
  assist = 0;
  private toss: { p: THREE.Vector3; v: THREE.Vector3; t: number } | null = null;
  private readonly flip: boolean;

  constructor(readonly ai: AIEngine, readonly side: Player = 'far') {
    this.flip = side === 'near';
  }

  private w(v: THREE.Vector3): THREE.Vector3 {
    return this.flip ? mirror(v) : v.clone();
  }

  step(body: PaddleBody, ctx: DriverContext, dt: number): ScriptedHit | null {
    body.enabled = false;
    const ball = ctx.ballInPlay ? (this.flip ? mirrorBall(ctx.ball) : ctx.ball) : undefined;
    const hit = this.ai.update(dt, ctx.time, ball);
    // Mantém o corpo físico na pose animada (para quem desenha ou depura).
    const pose = this.renderPose(ctx.time);
    if (pose) {
      body.center0.copy(body.center1);
      body.center1.copy(pose.center);
      body.normal0.copy(body.normal1);
      body.normal1.copy(pose.normal);
      body.up.copy(pose.up);
    }
    if (!hit) return null;
    return {
      velocity: this.w(hit.velocity),
      spin: this.w(hit.spin),
      point: this.w(hit.point),
      face: hit.face,
      kind: hit.kind,
      spinKind: hit.spinKind,
      zone: hit.zone,
      offCenter: hit.offCenter,
    };
  }

  onOpponentHit(ball: BallState, time: number, isServe: boolean): void {
    this.ai.onOpponentHit(this.flip ? mirrorBall(ball) : ball, time, isServe);
  }

  onPointStart(server: Player, time = 0): void {
    this.ai.resetPosition();
    this.toss = null;
    if (server === this.side) {
      const s = this.ai.planServe(time);
      this.toss = { p: this.w(s.toss.p), v: this.w(s.toss.v), t: s.toss.t };
    }
  }

  takeTossRequest(ctx: DriverContext): THREE.Vector3 | null {
    if (!this.toss || ctx.time < this.toss.t) return null;
    const v = this.toss.v.clone();
    this.toss.t = Infinity;
    return v;
  }

  holdPosition(): THREE.Vector3 {
    if (this.toss) return this.toss.p.clone();
    return this.w(new THREE.Vector3(this.ai.rootX + 0.06, 0.98, -1.55));
  }

  renderPose(t: number): PaddlePose {
    const p = this.ai.paddlePoseAt(t);
    if (!this.flip) return p;
    return { center: mirror(p.center), normal: mirror(p.normal), up: mirror(p.up) };
  }

  bodyPosition(): { x: number; z: number } {
    return this.flip ? { x: -this.ai.rootX, z: -this.ai.rootZ } : { x: this.ai.rootX, z: this.ai.rootZ };
  }
}
