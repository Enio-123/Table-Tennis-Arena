import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraDriver, PADDLE_LIMITS, type TrackingSource } from '../src/game/drivers/CameraDriver';
import { BLADE_HALF_H, BLADE_HALF_W } from '../src/rendering/PaddleModel';
import type { PaddlePose } from '../src/ai/StrokeAnimator';
import { GameEngine, IdleDriver } from '../src/game/GameEngine';
import { PhysicsEngine } from '../src/physics/PhysicsEngine';
import { BALL_RADIUS, DEFAULT_PARAMS } from '../src/physics/params';
import { FIXED_DT } from '../src/core/constants';
import { HumanTrackingEngine, type BodyState } from '../src/vision/HumanTrackingEngine';
import { PaddleTrackingEngine, type PaddleState } from '../src/vision/PaddleTrackingEngine';
import type { HitInfo } from '../src/game/types';
import type { TrackState } from '../src/vision/VisionSystem';
import { mulberry32, synthFrame, synthProfile, WebcamState, WEBCAM } from './helpers/synth';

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
  paddle = { state: null as PaddleState | null, poseAt: (now: number) => this.paddleEngine.poseAt(now), velocityAt: (now: number) => this.paddleEngine.velocityAt(now) };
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
    private readonly opts: { latency: number; fps: number; blob: boolean; hand: boolean; noise: number; webcam?: boolean; tilt?: number },
  ) {
    this.next = clock();
    if (opts.webcam) this.webcam = new WebcamState(mulberry32(17), WEBCAM);
  }
  private webcam: WebcamState | undefined;
  /** Erro de inclinação da lâmina (rad, por eixo), lento como o de uma webcam de verdade. */
  private tiltRng = mulberry32(77);
  private tiltErr = new THREE.Vector2();

  private tiltNoise(): void {
    const sd = this.opts.tilt ?? 0;
    const st = this.paddle.state;
    if (sd <= 0 || !st) return;
    const g = () => Math.sqrt(-2 * Math.log(1 - this.tiltRng())) * Math.cos(2 * Math.PI * this.tiltRng());
    const a = Math.exp(-1 / this.opts.fps / 0.3);
    const b = Math.sqrt(1 - a * a) * sd;
    this.tiltErr.set(a * this.tiltErr.x + b * g(), a * this.tiltErr.y + b * g());
    const q = new THREE.Quaternion().setFromEuler(new THREE.Euler(this.tiltErr.x, this.tiltErr.y, 0));
    st.normal.applyQuaternion(q).normalize();
    st.up.applyQuaternion(q).addScaledVector(st.normal, -st.up.dot(st.normal)).normalize();
  }

  refresh(): void {
    const now = this.clock();
    while (this.next + this.opts.latency <= now) {
      const t = this.next;
      const truth = strokeAt(this.stroke, t);
      const r = synthFrame({ center: truth.center, normal: truth.normal }, { t, blob: this.opts.blob, hand: this.opts.hand, noise: this.opts.noise, rng: this.rng, webcam: this.webcam });
      this.human.state = this.humanEngine.update(r, this.profile);
      this.paddle.state = this.paddleEngine.update(r, this.human.state, this.profile);
      this.tiltNoise();
      const src = this.paddle.state?.source ?? 'nada';
      this.sources.set(src, (this.sources.get(src) ?? 0) + 1);
      this.next += 1 / this.opts.fps;
    }
  }
}

/**
 * Jogador perfeito que já se acostumou com o atraso da câmera: leva a lâmina
 * até onde a bola vai passar (logo atrás do limite da raquete), com a
 * velocidade que manda a bola para o alvo, e bate `lead` segundos antes da
 * bola chegar, porque a raquete na tela aparece esse tanto depois.
 */
function plan(game: GameEngine, rng: () => number, lead: number): Stroke | null {
  const sim = new PhysicsEngine(DEFAULT_PARAMS);
  const b = game.physics.cloneBall();
  sim.reset(b.p, b.v, b.w);
  let bounced = false;
  for (let t = 0; t < 2; t += FIXED_DT) {
    sim.step(FIXED_DT);
    if (sim.events.some((e) => e.type === 'table' && e.side === 'near')) bounced = true;
    if (bounced && sim.ball.p.z >= PADDLE_LIMITS.zMin + 0.03) {
      const p = sim.ball.p.clone(), v = sim.ball.v.clone(), w = sim.ball.w.clone();
      const target = new THREE.Vector3((rng() - 0.5) * 0.8, 0.76, -0.75 - rng() * 0.35);
      const sol = game.solver.solve({ from: p, target, spin: w, speed: 7.5, netClearance: 0.06 });
      if (!sol) return null;
      const dv = sol.velocity.clone().sub(v);
      const n = dv.clone().normalize();
      const e = DEFAULT_PARAMS.paddleRestitution;
      const rc = n.clone().multiplyScalar(-BALL_RADIUS);
      const velocity = v.clone().add(new THREE.Vector3().crossVectors(w, rc)).addScaledVector(n, dv.length() / (1 + e));
      return { tc: game.time + sim.time - lead, center: p.clone().addScaledVector(n, -BALL_RADIUS), velocity, normal: n };
    }
  }
  return null;
}

/** O centro da bola cruzou a lâmina desenhada (elipse da madeira) entre dois passos? */
function crossedBlade(a: PaddlePose, b: PaddlePose, p0: THREE.Vector3, p1: THREE.Vector3): boolean {
  let prev = 0;
  for (let i = 0; i <= 16; i++) {
    const s = i / 16;
    const c = a.center.clone().lerp(b.center, s);
    const n = a.normal.clone().lerp(b.normal, s).normalize();
    const rel = p0.clone().lerp(p1, s).sub(c);
    const d = rel.dot(n);
    if (i > 0 && Math.sign(d) !== Math.sign(prev)) {
      const up = a.up.clone().lerp(b.up, s);
      up.addScaledVector(n, -up.dot(n)).normalize();
      const right = new THREE.Vector3().crossVectors(up, n);
      return (rel.dot(right) / BLADE_HALF_W) ** 2 + (rel.dot(up) / BLADE_HALF_H) ** 2 <= 1;
    }
    prev = d;
  }
  return false;
}

function session(opts: { balls: number; seed: number; blob: boolean; hand?: boolean; noise?: number; latency?: number; webcam?: boolean; lead?: number; tilt?: number; trust?: number }) {
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(opts.seed));
  const game = new GameEngine(
    { near: new IdleDriver('near'), far: new IdleDriver() },
    { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far', machine: { spin: 'aleatorio', speed: 'media', placement: 'aleatorio' } },
  );
  const clock = () => game.time + FIXED_DT;
  const latency = opts.latency ?? 0.06;
  const cam = new SynthCamera(clock, { latency, fps: 30, blob: opts.blob, hand: opts.hand ?? true, noise: opts.noise ?? 0.0015, webcam: opts.webcam, tilt: opts.tilt });
  const driver = new CameraDriver(cam, game.predictor, game.solver, { handedness: 'destro', preview: false, clock, autoCenter: false });
  if (opts.trust !== undefined) driver.orientTrust = opts.trust;
  game.drivers.near = driver;
  const hits: HitInfo[] = [];
  let hitNow = false;
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near') {
      hits.push(h);
      hitNow = true;
    }
  });
  const rng = mulberry32(opts.seed + 99);
  let planned = -1;
  // Bolas que atravessaram a lâmina desenhada sem toque (a "hitbox ruim").
  let through = 0;
  let touched = -1;
  game.start();
  let pose = driver.renderPose()!;
  let ballP = game.physics.ball.p.clone();
  for (let i = 0; i < 240 * 150 && game.training.total <= opts.balls; i++) {
    if (game.state === 'rally' && planned !== game.training.total) {
      planned = game.training.total;
      cam.stroke = plan(game, rng, opts.lead ?? 0.09);
    }
    cam.refresh();
    const live = game.state === 'rally';
    const ballNo = game.training.total;
    hitNow = false;
    game.step(FIXED_DT);
    const pose1 = driver.renderPose()!;
    const ballP1 = game.physics.ball.p.clone();
    if (hitNow) touched = ballNo;
    else if (live && touched !== ballNo && crossedBlade(pose, pose1, ballP, ballP1)) {
      through++;
      touched = ballNo;
    }
    pose = pose1;
    ballP = ballP1;
  }
  vi.restoreAllMocks();
  // Toque que deixa a bola seguir para o jogador também parece "atravessar".
  const forward = hits.filter((h) => h.outVelocity.z > -0.5).length;
  return { game, hits, balls: Math.min(game.training.total, opts.balls), sources: cam.sources, through, forward };
}

describe('Partida com a câmera sintética e o rastreamento real (30 quadros/s)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('só com a mão (sem cor nenhuma): devolve as bolas da máquina', () => {
    const { game, hits, balls, sources, through } = session({ balls: 20, seed: 21, blob: false });
    expect(balls).toBe(20);
    expect([...sources.keys()]).toEqual(['mão']);
    expect(hits.length).toBeGreaterThanOrEqual(18);
    expect(through).toBe(0);
    for (const h of hits) {
      expect(h.scripted).toBe(false);
      expect(h.assist).toBe(0);
    }
    // O "jogador perfeito" planeja o golpe; o que a câmera mede (com atraso e ruído) decide onde a bola cai.
    expect(game.training.inTable).toBeGreaterThanOrEqual(15);
  });

  it('mão + cor da borracha', () => {
    const { game, hits, sources, through } = session({ balls: 20, seed: 21, blob: true });
    expect([...sources.keys()]).toEqual(['cor+mão']);
    expect(hits.length).toBeGreaterThanOrEqual(18);
    expect(through).toBe(0);
    expect(game.training.inTable).toBeGreaterThanOrEqual(15);
  });

  it('sem o Hands: pontos da mão do corpo', () => {
    const { hits, sources } = session({ balls: 20, seed: 21, blob: false, hand: false });
    expect([...sources.keys()]).toEqual(['punho']);
    expect(hits.length).toBeGreaterThanOrEqual(15);
  });

  it('com ruído de webcam de verdade (pontos pulando, mão sumindo, mancha mudando): continua batendo', () => {
    const { hits, game } = session({ balls: 20, seed: 21, blob: true, webcam: true });
    expect(hits.length).toBeGreaterThanOrEqual(16);
    // O ruído entra na direção de saída (física honesta): menos bolas na mesa.
    expect(game.training.inTable).toBeGreaterThanOrEqual(5);
  });

  it('o jogo não prevê o futuro: quem bate na hora "real", sem contar o atraso da câmera, chega tarde', () => {
    const { hits } = session({ balls: 20, seed: 21, blob: false, lead: 0 });
    expect(hits.length).toBeLessThanOrEqual(8);
  });

  it('hitbox: a bola nunca atravessa a raquete desenhada, nem com a inclinação errando 30 graus', () => {
    for (const cfg of [
      { webcam: false, tilt: 0.52 },
      { webcam: true, tilt: 0.35 },
    ]) {
      const { hits, through, forward } = session({ balls: 30, seed: 31, blob: cfg.webcam, webcam: cfg.webcam, tilt: cfg.tilt, lead: 0.08 });
      expect(through).toBe(0);
      // Lâmina de lado: a bola não raspa e segue reto, ela volta para a mesa.
      expect(forward).toBe(0);
      expect(hits.length).toBeGreaterThanOrEqual(25);
    }
  });

  it('imagem velha demais (300 ms de atraso): nenhum toque', () => {
    const { hits } = session({ balls: 5, seed: 22, blob: true, latency: 0.3 });
    expect(hits.length).toBe(0);
  });
});
