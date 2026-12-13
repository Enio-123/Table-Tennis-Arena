import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraDriver, type TrackingSource } from '../src/game/drivers/CameraDriver';
import { GameEngine, IdleDriver } from '../src/game/GameEngine';
import { PhysicsEngine } from '../src/physics/PhysicsEngine';
import { BALL_RADIUS, DEFAULT_PARAMS } from '../src/physics/params';
import { FIXED_DT } from '../src/core/constants';
import { HumanTrackingEngine, type BodyState } from '../src/vision/HumanTrackingEngine';
import { PaddleTrackingEngine, type PaddleState } from '../src/vision/PaddleTrackingEngine';
import type { HitInfo } from '../src/game/types';
import type { TrackState } from '../src/vision/VisionSystem';
import { mulberry32, synthFrame, synthProfile } from './helpers/synth';

interface Stroke {
  tc: number;
  center: THREE.Vector3;
  velocity: THREE.Vector3;
  normal: THREE.Vector3;
}

const READY = new THREE.Vector3(0.3, 0.95, 1.62);
/** Duração da ida do golpe (parte da raquete parada até o toque, s). */
const FORWARD = 0.2;
const BACKSWING = 0.35;
const FOLLOW = 0.15;

const smooth = (x: number) => x * x * (3 - 2 * x);

/**
 * Golpe de verdade, contínuo: prepara (vai do repouso até atrás), acelera
 * até a velocidade do toque, acompanha e volta. Nada de saltos: é isso que a
 * câmera veria a 30 quadros por segundo.
 */
function strokeAt(s: Stroke | null, t: number): { center: THREE.Vector3; normal: THREE.Vector3 } {
  const n = s ? s.normal.clone() : new THREE.Vector3(0, 0, -1);
  if (!s) return { center: READY.clone(), normal: n };
  const a = s.velocity.clone().divideScalar(FORWARD);
  const start = s.center.clone().addScaledVector(s.velocity, -FORWARD / 2);
  const t0 = s.tc - FORWARD;
  if (t < t0 - BACKSWING) return { center: READY.clone(), normal: n };
  if (t < t0) return { center: READY.clone().lerp(start, smooth((t - (t0 - BACKSWING)) / BACKSWING)), normal: n };
  if (t < s.tc) return { center: start.clone().addScaledVector(a, 0.5 * (t - t0) ** 2), normal: n };
  if (t < s.tc + FOLLOW) {
    const d = t - s.tc;
    return { center: s.center.clone().addScaledVector(s.velocity, d - (0.5 * d * d) / FOLLOW), normal: n };
  }
  const end = s.center.clone().addScaledVector(s.velocity, FOLLOW / 2);
  return { center: end.lerp(READY, smooth(Math.min(1, (t - s.tc - FOLLOW) / 0.5))), normal: n };
}

/**
 * Câmera sintética + o rastreamento DE VERDADE (HumanTrackingEngine e
 * PaddleTrackingEngine): a cada 1/30 s gera pose e mão do golpe acima com
 * ruído, e o resultado chega ao jogo depois do atraso da análise.
 */
class SynthCamera implements TrackingSource {
  readonly humanEngine = new HumanTrackingEngine();
  readonly paddleEngine = new PaddleTrackingEngine();
  stroke: Stroke | null = null;
  private next: number;
  private rng = mulberry32(5);
  paddle = { state: null as PaddleState | null, poseAt: (now: number) => this.paddleEngine.poseAt(now) };
  human = { state: null as BodyState | null };
  motion = { tossAt: 0 };
  profile = synthProfile();
  camera = { state: 'ao-vivo', video: null, error: null };
  workerState = 'pronto';
  workerError: string | null = null;
  processedFps = 30;
  latencyMs = 60;
  latest: TrackState | null = null;
  listeners = new Set<(s: TrackState) => void>();
  sources = new Map<string, number>();

  constructor(
    private readonly clock: () => number,
    private readonly opts: { latency: number; fps: number; blob: boolean; hand: boolean; noise: number },
  ) {
    this.next = clock();
  }

  refresh(): void {
    const now = this.clock();
    while (this.next + this.opts.latency <= now) {
      const t = this.next;
      const truth = strokeAt(this.stroke, t);
      const r = synthFrame({ center: truth.center, normal: truth.normal }, { t, blob: this.opts.blob, hand: this.opts.hand, noise: this.opts.noise, rng: this.rng });
      this.human.state = this.humanEngine.update(r, this.profile);
      this.paddle.state = this.paddleEngine.update(r, this.human.state, this.profile);
      const src = this.paddle.state?.source ?? 'nada';
      this.sources.set(src, (this.sources.get(src) ?? 0) + 1);
      this.next += 1 / this.opts.fps;
    }
  }
}

/** Jogador perfeito: leva a lâmina até onde a bola vai passar, com a velocidade que manda a bola para o alvo. */
function plan(game: GameEngine, rng: () => number): Stroke | null {
  const sim = new PhysicsEngine(DEFAULT_PARAMS);
  const b = game.physics.cloneBall();
  sim.reset(b.p, b.v, b.w);
  let bounced = false;
  for (let t = 0; t < 2; t += FIXED_DT) {
    sim.step(FIXED_DT);
    if (sim.events.some((e) => e.type === 'table' && e.side === 'near')) bounced = true;
    if (bounced && sim.ball.p.z >= 1.45) {
      const p = sim.ball.p.clone(), v = sim.ball.v.clone(), w = sim.ball.w.clone();
      const target = new THREE.Vector3((rng() - 0.5) * 0.8, 0.76, -0.75 - rng() * 0.35);
      const sol = game.solver.solve({ from: p, target, spin: w, speed: 7.5, netClearance: 0.06 });
      if (!sol) return null;
      const dv = sol.velocity.clone().sub(v);
      const n = dv.clone().normalize();
      const e = DEFAULT_PARAMS.paddleRestitution;
      const rc = n.clone().multiplyScalar(-BALL_RADIUS);
      const velocity = v.clone().add(new THREE.Vector3().crossVectors(w, rc)).addScaledVector(n, dv.length() / (1 + e));
      return { tc: game.time + sim.time, center: p.clone().addScaledVector(n, -BALL_RADIUS), velocity, normal: n };
    }
  }
  return null;
}

function session(opts: { balls: number; seed: number; blob: boolean; hand?: boolean; noise?: number; latency?: number }) {
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(opts.seed));
  const game = new GameEngine(
    { near: new IdleDriver('near'), far: new IdleDriver() },
    { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far', machine: { spin: 'aleatorio', speed: 'media', placement: 'aleatorio' } },
  );
  const clock = () => game.time + FIXED_DT;
  const cam = new SynthCamera(clock, { latency: opts.latency ?? 0.06, fps: 30, blob: opts.blob, hand: opts.hand ?? true, noise: opts.noise ?? 0.0015 });
  const driver = new CameraDriver(cam, game.predictor, game.solver, { handedness: 'destro', preview: false, clock });
  game.drivers.near = driver;
  const hits: HitInfo[] = [];
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near') hits.push(h);
  });
  const rng = mulberry32(opts.seed + 99);
  let planned = -1;
  game.start();
  for (let i = 0; i < 240 * 150 && game.training.total <= opts.balls; i++) {
    if (game.state === 'rally' && planned !== game.training.total) {
      planned = game.training.total;
      cam.stroke = plan(game, rng);
    }
    cam.refresh();
    game.step(FIXED_DT);
  }
  vi.restoreAllMocks();
  return { game, hits, balls: Math.min(game.training.total, opts.balls), sources: cam.sources };
}

describe('Partida com a câmera sintética e o rastreamento real (30 quadros/s)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('só com a mão (sem cor nenhuma): devolve as bolas da máquina', () => {
    const { game, hits, balls, sources } = session({ balls: 20, seed: 21, blob: false });
    expect(balls).toBe(20);
    expect([...sources.keys()]).toEqual(['mão']);
    expect(hits.length).toBeGreaterThanOrEqual(18);
    for (const h of hits) {
      expect(h.scripted).toBe(false);
      expect(h.assist).toBe(0);
    }
    // O "jogador perfeito" planeja o golpe; o que a câmera mede (com atraso e ruído) decide onde a bola cai.
    expect(game.training.inTable).toBeGreaterThanOrEqual(8);
  });

  it('mão + cor da borracha', () => {
    const { game, hits, sources } = session({ balls: 20, seed: 21, blob: true });
    expect([...sources.keys()]).toEqual(['cor+mão']);
    expect(hits.length).toBeGreaterThanOrEqual(18);
    expect(game.training.inTable).toBeGreaterThanOrEqual(8);
  });

  it('atraso de 200 ms: nenhum toque fantasma', () => {
    const { hits } = session({ balls: 5, seed: 22, blob: true, latency: 0.2 });
    expect(hits.length).toBe(0);
  });

  it('sem o Hands: pontos da mão do corpo', () => {
    const { hits, sources } = session({ balls: 20, seed: 21, blob: false, hand: false });
    expect([...sources.keys()]).toEqual(['punho']);
    expect(hits.length).toBeGreaterThanOrEqual(15);
  });
});
