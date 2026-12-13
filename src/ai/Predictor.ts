import * as THREE from 'three';
import { PhysicsEngine, type BallState, type PhysicsEvent, type Side } from '../physics/PhysicsEngine';
import { DEFAULT_PARAMS, type PhysicsParams } from '../physics/params';

export interface TrajectorySample {
  t: number;
  p: THREE.Vector3;
  v: THREE.Vector3;
}

export interface Prediction {
  samples: TrajectorySample[];
  events: PhysicsEvent[];
  /** Lado do primeiro quique na mesa, ou 'out' se a bola não cai na mesa. */
  firstBounce: Side | 'out' | 'net';
}

/**
 * Simula a trajetória futura da bola com a MESMA física do jogo (sem raquetes).
 * Usado pela IA (onde a bola vai chegar) e pelo juiz (voleio).
 */
export class Predictor {
  private readonly sim: PhysicsEngine;
  constructor(params: PhysicsParams = DEFAULT_PARAMS, private readonly dt = 1 / 240) {
    this.sim = new PhysicsEngine(params);
  }

  run(ball: BallState, maxTime = 2.5, stopAfterBounces = 2, sampleEvery = 1): Prediction {
    const s = this.sim;
    s.paddles.length = 0;
    s.reset(ball.p, ball.v, ball.w);
    s.time = 0;
    const samples: TrajectorySample[] = [];
    const events: PhysicsEvent[] = [];
    let bounces = 0;
    let firstBounce: Prediction['firstBounce'] = 'out';
    let decided = false;
    let i = 0;
    for (let t = 0; t < maxTime; t += this.dt) {
      s.step(this.dt);
      if (i++ % sampleEvery === 0) samples.push({ t: s.time, p: s.ball.p.clone(), v: s.ball.v.clone() });
      for (const ev of s.events) {
        events.push(ev);
        if (!decided && ev.type === 'table') {
          firstBounce = ev.side;
          decided = true;
        }
        if (!decided && ev.type === 'floor') decided = true;
        if (ev.type === 'table') bounces++;
      }
      if (bounces >= stopAfterBounces || s.ball.p.y < 0.03) break;
    }
    return { samples, events, firstBounce };
  }

  /** Lado onde a bola cairia (para o juiz). */
  landing(ball: BallState): Side | 'out' {
    const r = this.run(ball, 1.6, 1, 4);
    return r.firstBounce === 'net' ? 'out' : r.firstBounce;
  }
}
