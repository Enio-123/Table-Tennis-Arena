import * as THREE from 'three';
import type { HumanOpponent, OpponentPose } from './HumanOpponent';
import type { PaddlePose } from '../../ai/StrokeAnimator';

export interface OpponentFrameInput {
  t: number;
  dt: number;
  root: { x: number; z: number };
  velX: number;
  paddle: PaddlePose;
  ball: THREE.Vector3 | null;
  /** A bola está na mão livre (antes do lançamento do saque). */
  holdingBall: boolean;
  /** Instante do lançamento do saque (para a mão acompanhar a bola subir). */
  tossTime: number;
  /** O adversário olha para +Z (lado far) ou -Z (lado near, no online). */
  facing: 1 | -1;
}

/**
 * Traduz o estado da IA (ou do jogador remoto) em pose de corpo: tronco gira
 * com a raquete, inclina para alcançar bolas sobre a mesa, dobra os joelhos
 * em bolas baixas e a mão livre segura e lança a bola no saque.
 */
export class OpponentAnimator {
  private twist = 0;
  private reach = 0;
  private crouch = 0;

  constructor(private readonly opp: HumanOpponent) {}

  update(f: OpponentFrameInput): void {
    if (!this.opp.isReady) return;
    const rel = f.paddle.center.clone().sub(new THREE.Vector3(f.root.x, 0, f.root.z));
    // No lado far (olhando para +Z), a esquerda do jogador é +X.
    const lateral = rel.x * f.facing;
    const forward = rel.z * f.facing;
    const twistTarget = THREE.MathUtils.clamp(lateral * 1.1, -0.8, 0.8);
    const reachTarget = THREE.MathUtils.clamp((Math.hypot(rel.x, rel.z) - 0.6) / 0.35, 0, 1) * (forward > 0 ? 1 : 0);
    const crouchTarget = THREE.MathUtils.clamp((0.97 - f.paddle.center.y) / 0.2, 0, 1);
    const k = 1 - Math.exp(-f.dt * 14);
    this.twist += (twistTarget - this.twist) * k;
    this.reach += (reachTarget - this.reach) * k;
    this.crouch += (crouchTarget - this.crouch) * k;
    let freeHand: THREE.Vector3 | null = null;
    if (f.ball && f.holdingBall) freeHand = f.ball.clone();
    else if (f.ball && f.t - f.tossTime < 0.12 && f.t >= f.tossTime) freeHand = f.ball.clone();
    const pose: OpponentPose = {
      rootX: f.root.x,
      rootZ: f.root.z,
      velX: f.velX * f.facing,
      paddle: f.paddle,
      lookAt: f.ball,
      freeHand,
      twist: this.twist,
      reach: this.reach,
      crouch: this.crouch,
    };
    this.opp.applyPose(pose, f.dt);
  }
}
