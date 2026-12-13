import * as THREE from 'three';
import type { PaddleState } from './PaddleTrackingEngine';
import type { BodyState } from './HumanTrackingEngine';
import type { StrokeLabel } from '../game/types';

export interface StrokeEvent {
  label: StrokeLabel;
  side: 'forehand' | 'backhand';
  tStart: number;
  tPeak: number;
  tEnd: number;
  peakSpeed: number;
  confidence: number;
  /** Duração das fases (s): preparação (recuo), execução (aceleração) e finalização. */
  phases: { preparacao: number; execucao: number; finalizacao: number };
  /** Direção da raquete no pico (jogo, unitária). */
  direction: THREE.Vector3;
  contactHeight: number;
}

interface Sample {
  t: number;
  p: THREE.Vector3;
  v: THREE.Vector3;
  conf: number;
}

const START_SPEED = 1.2;
const END_SPEED = 0.7;
const MAX_STROKE = 0.6;

/**
 * Reconhece golpes reais pela trajetória da raquete rastreada: início
 * (velocidade passa de 1,2 m/s), pico e fim, com as fases e a classificação
 * pelo rumo da raquete no pico (para cima = topspin, para baixo = backspin,
 * para o lado = sidespin, alto e forte = smash, lento = bloqueio). Também mede
 * movimentação lateral e tempo de recuperação.
 */
export class MotionAnalysisEngine {
  private samples: Sample[] = [];
  private current: { start: number; peak: Sample; confSum: number; n: number } | null = null;
  private lastStrokeEnd = -1;
  private recovering: { t: number } | null = null;
  readonly recoveryTimes: number[] = [];
  lateralSpeed = 0;
  lateralMoves = 0;
  private lateralActive = false;
  /** Saque: lançamento recente (o próximo golpe conta como saque). */
  tossAt = -10;
  strokes = 0;

  constructor(public handedness: 'destro' | 'canhoto' = 'destro') {}

  update(ps: PaddleState | null, body: BodyState | null): StrokeEvent | null {
    if (!ps || !ps.present) return this.endIfOpen(ps?.t ?? 0);
    const s: Sample = { t: ps.t, p: ps.center.clone(), v: ps.velocity.clone(), conf: ps.confidence };
    this.samples.push(s);
    while (this.samples.length > 2 && s.t - this.samples[0].t > 1.5) this.samples.shift();
    this.trackLateral(body, s.t);
    const speed = s.v.length();
    if (this.recovering && body?.present) {
      const ready = body.hips.clone().add(new THREE.Vector3(0.2 * (this.handedness === 'destro' ? 1 : -1), 0.05, -0.42));
      if (s.p.distanceTo(ready) < 0.3 && speed < 0.8) {
        this.recoveryTimes.push(s.t - this.recovering.t);
        this.recovering = null;
      } else if (s.t - this.recovering.t > 2) this.recovering = null;
    }
    if (!this.current) {
      if (speed > START_SPEED && s.t - this.lastStrokeEnd > 0.15) this.current = { start: s.t, peak: s, confSum: s.conf, n: 1 };
      return null;
    }
    const c = this.current;
    c.confSum += s.conf;
    c.n++;
    if (speed > c.peak.v.length()) c.peak = s;
    if (speed < END_SPEED || s.t - c.start > MAX_STROKE) return this.finish(s.t, body);
    return null;
  }

  private trackLateral(body: BodyState | null, t: number): void {
    if (!body?.present) return;
    void t;
    const hist = this.samples;
    if (hist.length < 2) return;
    // A velocidade lateral vem do filtro do quadril (diferença entre amostras).
    this.lateralSpeed = this.lateralSpeed * 0.8;
    if (this.lastHipX !== null && this.lastHipT !== null && t > this.lastHipT) {
      const v = (body.hips.x - this.lastHipX) / (t - this.lastHipT);
      this.lateralSpeed = this.lateralSpeed * 0.6 + v * 0.4;
    }
    this.lastHipX = body.hips.x;
    this.lastHipT = t;
    const moving = Math.abs(this.lateralSpeed) > 0.6;
    if (moving && !this.lateralActive) this.lateralMoves++;
    this.lateralActive = moving;
  }
  private lastHipX: number | null = null;
  private lastHipT: number | null = null;

  private endIfOpen(t: number): StrokeEvent | null {
    if (this.current && t - this.current.start > 0.05) return this.finish(t, null);
    this.current = null;
    return null;
  }

  private finish(tEnd: number, body: BodyState | null): StrokeEvent | null {
    const c = this.current!;
    this.current = null;
    this.lastStrokeEnd = tEnd;
    const pk = c.peak;
    const speed = pk.v.length();
    if (speed < 1.4) return null;
    // Preparação: último instante antes do início em que a raquete estava quase parada.
    let prepStart = c.start;
    for (let i = this.samples.length - 1; i >= 0; i--) {
      const s = this.samples[i];
      if (s.t >= c.start) continue;
      if (s.v.length() < 0.4) {
        prepStart = s.t;
        break;
      }
      prepStart = s.t;
    }
    const dir = pk.v.clone().normalize();
    const hs = this.handedness === 'destro' ? 1 : -1;
    const hipX = body?.hips.x ?? 0;
    const side: 'forehand' | 'backhand' = (pk.p.x - hipX) * hs > -0.05 ? 'forehand' : 'backhand';
    const up = dir.y;
    const lateral = Math.abs(dir.x);
    let label: StrokeLabel;
    if (pk.t - this.tossAt < 1.6) label = 'serve';
    else if (pk.p.y > 1.15 && speed > 4 && up < 0.35) label = 'smash';
    else if (speed < 1.8) label = 'block';
    else if (up > 0.45) label = 'topspin';
    else if (up < -0.3) label = 'backspin';
    else if (lateral > 0.55) label = 'sidespin';
    else label = 'flat';
    if (label === 'serve') this.tossAt = -10;
    const clarity = THREE.MathUtils.clamp((speed - 1.2) / 2.5, 0.3, 1);
    this.strokes++;
    this.recovering = { t: tEnd };
    return {
      label,
      side,
      tStart: c.start,
      tPeak: pk.t,
      tEnd,
      peakSpeed: speed,
      confidence: THREE.MathUtils.clamp((c.confSum / c.n) * clarity, 0, 1),
      phases: { preparacao: Math.max(0, c.start - prepStart), execucao: Math.max(0, pk.t - c.start), finalizacao: Math.max(0, tEnd - pk.t) },
      direction: dir,
      contactHeight: pk.p.y,
    };
  }

  reset(): void {
    this.samples = [];
    this.current = null;
    this.recovering = null;
    this.strokes = 0;
  }
}
