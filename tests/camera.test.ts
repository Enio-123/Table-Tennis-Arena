import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraDriver, classifyContact, contactMargin, type TrackingSource } from '../src/game/drivers/CameraDriver';
import { GameEngine, IdleDriver } from '../src/game/GameEngine';
import { Predictor } from '../src/ai/Predictor';
import { ShotSolver } from '../src/ai/ShotSolver';
import { PhysicsEngine, createPaddleBody, type BallState } from '../src/physics/PhysicsEngine';
import { BALL_RADIUS, DEFAULT_PARAMS } from '../src/physics/params';
import { FIXED_DT } from '../src/core/constants';
import type { DriverContext, HitInfo } from '../src/game/types';
import type { PaddleState } from '../src/vision/PaddleTrackingEngine';
import type { PaddlePose } from '../src/ai/StrokeAnimator';
import type { TrackState } from '../src/vision/VisionSystem';

/** Plano de um golpe: onde a lâmina está no instante do contato e como ela se move. */
interface Swing {
  tc: number;
  center: THREE.Vector3;
  velocity: THREE.Vector3;
  normal: THREE.Vector3;
}

const READY = new THREE.Vector3(0.3, 0.95, 1.6);

/**
 * Rastreador falso que cumpre o mesmo contrato do VisionSystem: devolve a
 * última amostra (com atraso e confiança configuráveis) e a pose prevista
 * para um instante, como o PaddleTrackingEngine faz com a câmera real.
 */
class FakeTracker implements TrackingSource {
  swing: Swing | null = null;
  confidence = 0.9;
  latency = 0.05;
  present = true;
  constructor(private readonly clock: () => number) {}
  paddle = {
    state: null as PaddleState | null,
    poseAt: (now: number): PaddlePose | null => (this.present ? this.pose(now) : null),
  };
  human = { state: null };
  motion = { tossAt: 0 };
  profile = { paddleWrist: 16 as 15 | 16 };
  camera = { state: 'ao-vivo', video: null, error: null };
  workerState = 'pronto';
  workerError: string | null = null;
  processedFps = 30;
  latencyMs = 50;
  latest: TrackState | null = null;
  listeners = new Set<(s: TrackState) => void>();

  pose(t: number): PaddlePose {
    const s = this.swing;
    const n = s ? s.normal.clone() : new THREE.Vector3(0, 0, -1);
    const up = new THREE.Vector3(0, 1, 0).addScaledVector(n, -n.y).normalize();
    if (s && t > s.tc - 0.3 && t < s.tc + 0.12) return { center: s.center.clone().addScaledVector(s.velocity, t - s.tc), normal: n, up };
    return { center: READY.clone(), normal: n, up };
  }

  velocityAt(t: number): THREE.Vector3 {
    const s = this.swing;
    return s && t > s.tc - 0.3 && t < s.tc + 0.12 ? s.velocity.clone() : new THREE.Vector3();
  }

  /** Nova amostra "capturada" agora - latência. */
  refresh(): void {
    const t = this.clock() - this.latency;
    const p = this.pose(t);
    this.paddle.state = {
      present: this.present,
      confidence: this.confidence,
      source: 'cor+mão',
      t,
      center: p.center,
      normal: p.normal,
      up: p.up,
      velocity: this.velocityAt(t),
      visibleFace: 'red',
      blob: null,
    };
  }
}

function ctxFor(ball: BallState, time: number): DriverContext {
  return { ball, ballInPlay: true, state: 'rally', serving: false, receiving: true, time, opponentHitTime: time - 0.5, opponentHitWasServe: false };
}

/** Bola vindo reto na direção do jogador e uma lâmina indo ao encontro dela. */
function duel(opts: { offsetX?: number; confidence?: number; latency?: number; assist?: number; present?: boolean }) {
  let now = 10;
  const tracker = new FakeTracker(() => now);
  tracker.confidence = opts.confidence ?? 0.9;
  tracker.latency = opts.latency ?? 0.05;
  tracker.present = opts.present ?? true;
  const driver = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => now });
  driver.assist = opts.assist ?? 0;
  const ball: BallState = { p: new THREE.Vector3(0.3, 0.95, 1.4), v: new THREE.Vector3(0, 0, 6), w: new THREE.Vector3() };
  const pv = new THREE.Vector3(0, 2.5, -2);
  // A lâmina chega ao ponto de contato junto com a bola (aproximação de 8 m/s).
  tracker.swing = { tc: now + (0.15 - BALL_RADIUS) / 8, center: new THREE.Vector3(0.3 + (opts.offsetX ?? 0), 0.95, 1.55), velocity: pv, normal: new THREE.Vector3(0, 0, -1) };
  const body = createPaddleBody('near');
  for (let i = 0; i < 40; i++) {
    tracker.refresh();
    const hit = driver.step(body, ctxFor(ball, now), FIXED_DT);
    if (hit) return { hit, driver };
    ball.p.addScaledVector(ball.v, FIXED_DT);
    now += FIXED_DT;
  }
  return { hit: null, driver };
}

describe('Raquete real: toque visão + física', () => {
  it('a bola que cruza o plano da lâmina no centro vira um toque rastreado com saída física', () => {
    const { hit, driver } = duel({});
    expect(hit).not.toBeNull();
    expect(hit!.tracked).toBe(true);
    expect(hit!.assist).toBe(0);
    expect(hit!.face).toBe('red');
    // Volta para o lado do adversário, mais rápida que a raquete (impulso com restituição).
    expect(hit!.velocity.z).toBeLessThan(-6);
    // Raquete subindo rápido no toque: golpe e efeito reais de topspin.
    expect(hit!.kind).toBe('topspin');
    expect(hit!.spinKind).toBe('topspin');
    expect(hit!.spin.x).toBeLessThan(-40);
    expect(driver.lastContact?.tolerant).toBe(false);
  });

  it('amostra velha (mais de 120 ms) ou confiança baixa nunca bate na bola', () => {
    expect(duel({ latency: 0.2 }).hit).toBeNull();
    expect(duel({ confidence: 0.2 }).hit).toBeNull();
    expect(duel({ present: false }).hit).toBeNull();
  });

  it('fora da lâmina não conta; a assistência escolhida aumenta a tolerância e fica registrada', () => {
    expect(duel({ offsetX: 0.14 }).hit).toBeNull();
    const { hit, driver } = duel({ offsetX: 0.14, assist: 0.75 });
    expect(hit).not.toBeNull();
    expect(hit!.assist).toBe(0.75);
    expect(driver.lastContact?.tolerant).toBe(true);
    expect(contactMargin(0.75, 0.9)).toBeGreaterThan(contactMargin(0, 0.9));
  });

  it('classifica o golpe pelo movimento medido da raquete', () => {
    expect(classifyContact(new THREE.Vector3(0, 0.1, -0.5), 0.95, false)).toBe('block');
    expect(classifyContact(new THREE.Vector3(0, -1, -3), 0.95, false)).toBe('backspin');
    expect(classifyContact(new THREE.Vector3(0, -0.5, -7), 1.2, false)).toBe('smash');
    expect(classifyContact(new THREE.Vector3(3, 0.2, -1.5), 0.95, false)).toBe('sidespin');
    expect(classifyContact(new THREE.Vector3(0, 0.3, -4), 0.95, false)).toBe('flat');
    expect(classifyContact(new THREE.Vector3(0, 3, -3), 0.95, true)).toBe('serve');
  });

  it('o HUD avisa cada falha de rastreamento em vez de esconder', () => {
    const tracker = new FakeTracker(() => 0);
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => 0 });
    tracker.camera.state = 'abrindo';
    expect(d.status().message).toBe('Abrindo a câmera...');
    tracker.camera.state = 'ao-vivo';
    tracker.workerState = 'carregando';
    expect(d.status().message).toBe('Carregando a visão computacional...');
    tracker.workerState = 'pronto';
    expect(d.status().message).toBe('Aguardando a primeira imagem analisada...');
    tracker.latest = {} as TrackState;
    expect(d.status().message).toContain('saiu da imagem');
    tracker.human.state = { present: true, confidence: 0.9 } as never;
    expect(d.status().message).toContain('Raquete perdida');
    tracker.refresh();
    tracker.paddle.state!.confidence = 0.2;
    expect(d.status().message).toContain('pouca confiança');
    expect(d.status().paddle).toBe('bad');
    tracker.paddle.state!.confidence = 0.9;
    tracker.processedFps = 9;
    expect(d.status().message).toContain('Câmera lenta (9 quadros/s)');
    d.failure = 'permissão negada';
    expect(d.status().message).toBe('Câmera indisponível: permissão negada');
    expect(d.status().camera).toBe('bad');
  });
});

/** Gerador fixo para a máquina de bolas (o teste dá sempre o mesmo resultado). */
function mulberry32(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * "Jogador perfeito" segurando uma raquete real: para cada bola da máquina,
 * calcula onde ela cruza o plano z = 1,45 m depois de quicar do seu lado e
 * leva a lâmina até lá com a velocidade e o ângulo que mandam a bola para o
 * alvo (impulso puro na normal, sem escorregar). O resto é a física do jogo:
 * o toque precisa ser detectado pelo caminho da câmera e a bola voa sozinha.
 */
function perfectPlayer(game: GameEngine, tracker: FakeTracker, rng: () => number): Swing | null {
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
  void tracker;
  return null;
}

function machineSession(opts: { balls: number; latency?: number; seed: number }) {
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(opts.seed));
  const game = new GameEngine(
    { near: new IdleDriver('near'), far: new IdleDriver() },
    { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far', machine: { spin: 'aleatorio', speed: 'media', placement: 'aleatorio' } },
  );
  // Relógio da câmera = tempo do jogo (um passo à frente, como o âncora de quadro faz na partida).
  const clock = () => game.time + FIXED_DT;
  const tracker = new FakeTracker(clock);
  tracker.latency = opts.latency ?? 0.05;
  const driver = new CameraDriver(tracker, game.predictor, game.solver, { handedness: 'destro', preview: false, clock });
  game.drivers.near = driver;
  const hits: HitInfo[] = [];
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near') hits.push(h);
  });
  const rng = mulberry32(opts.seed + 99);
  let planned = -1;
  game.start();
  for (let i = 0; i < 240 * 120 && game.training.total <= opts.balls; i++) {
    if (game.state === 'rally' && planned !== game.training.total) {
      planned = game.training.total;
      tracker.swing = perfectPlayer(game, tracker, rng);
    }
    tracker.refresh();
    game.step(FIXED_DT);
  }
  vi.restoreAllMocks();
  return { game, hits, balls: Math.min(game.training.total, opts.balls) };
}

describe('Partida com a raquete rastreada (máquina de bolas)', () => {
  afterEach(() => vi.restoreAllMocks());

  it('devolve as bolas pela física do toque real, sem toque programado', () => {
    const { game, hits, balls } = machineSession({ balls: 20, seed: 11 });
    expect(balls).toBe(20);
    expect(hits.length).toBeGreaterThanOrEqual(18);
    for (const h of hits) {
      expect(h.scripted).toBe(false);
      expect(h.assist).toBe(0);
      expect(h.kind).not.toBeNull();
    }
    // Com o golpe certo a física põe a bola na mesa do outro lado.
    expect(game.training.inTable).toBeGreaterThanOrEqual(15);
  });

  it('rastreamento atrasado demais não gera toque fantasma', () => {
    const { game, hits } = machineSession({ balls: 5, seed: 12, latency: 0.2 });
    expect(game.training.total).toBeGreaterThanOrEqual(5);
    expect(hits.length).toBe(0);
    expect(game.training.inTable).toBe(0);
  });
});
