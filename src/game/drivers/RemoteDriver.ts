import * as THREE from 'three';
import type { PaddleBody } from '../../physics/PhysicsEngine';
import type { PaddlePose } from '../../ai/StrokeAnimator';
import type { DriverContext, PaddleDriver, ScriptedHit } from '../types';

export interface RemotePose {
  /** Tempo de jogo local em que a pose valeu do outro lado. */
  t: number;
  root: { x: number; z: number };
  center: THREE.Vector3;
  normal: THREE.Vector3;
  up: THREE.Vector3;
  hold: THREE.Vector3 | null;
}

/**
 * O outro jogador numa partida online. Não bate na bola aqui: os toques dele
 * chegam pela rede (com o instante e o estado da bola) e o motor aplica
 * voltando no tempo. Este driver só guarda as poses recebidas para desenhar o
 * adversário com interpolação (um pouco no passado, para ficar suave).
 */
export class RemoteDriver implements PaddleDriver {
  readonly kind = 'remote' as const;
  assist = 0;
  private buf: RemotePose[] = [];
  private lastT = 0;
  /** Atraso de interpolação (s), ajustado pelo ritmo das poses. */
  delay = 0.1;

  push(p: RemotePose): void {
    const b = this.buf;
    let i = b.length;
    while (i > 0 && b[i - 1].t > p.t) i--;
    b.splice(i, 0, p);
    while (b.length > 2 && b[b.length - 1].t - b[0].t > 2) b.shift();
    if (b.length >= 4) {
      const n = Math.min(8, b.length - 1);
      const spacing = (b[b.length - 1].t - b[b.length - 1 - n].t) / n;
      this.delay = THREE.MathUtils.clamp(spacing * 2.5, 0.06, 0.3);
    }
  }

  /** Tempo da última pose recebida (para avisar quando o outro lado some). */
  get lastPoseTime(): number {
    return this.buf.length ? this.buf[this.buf.length - 1].t : -Infinity;
  }

  private sample(t: number): RemotePose | null {
    const b = this.buf;
    if (!b.length) return null;
    const at = t - this.delay;
    if (at <= b[0].t) return b[0];
    for (let i = 1; i < b.length; i++) {
      if (b[i].t >= at) {
        const a = b[i - 1], c = b[i];
        const k = (at - a.t) / Math.max(1e-6, c.t - a.t);
        return {
          t: at,
          root: { x: a.root.x + (c.root.x - a.root.x) * k, z: a.root.z + (c.root.z - a.root.z) * k },
          center: a.center.clone().lerp(c.center, k),
          normal: a.normal.clone().lerp(c.normal, k).normalize(),
          up: a.up.clone().lerp(c.up, k).normalize(),
          hold: c.hold,
        };
      }
    }
    return b[b.length - 1];
  }

  step(body: PaddleBody, ctx: DriverContext): ScriptedHit | null {
    body.enabled = false;
    this.lastT = ctx.time;
    return null;
  }

  renderPose(t: number): PaddlePose | null {
    this.lastT = t;
    const s = this.sample(t);
    return s ? { center: s.center.clone(), normal: s.normal.clone(), up: s.up.clone() } : null;
  }

  takeTossRequest(): null {
    return null;
  }

  holdPosition(): THREE.Vector3 {
    for (let i = this.buf.length - 1; i >= 0; i--) {
      const h = this.buf[i].hold;
      if (h) return h.clone();
    }
    return new THREE.Vector3(0.2, 0.98, -1.58);
  }

  bodyPosition(): { x: number; z: number } | null {
    const s = this.sample(this.lastT);
    return s ? { ...s.root } : null;
  }
}
