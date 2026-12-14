import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import { CameraDriver, classifyContact, contactMargin, EDGE_COS, faceToward, ORIENT_TRUST, PADDLE_HOME, PADDLE_LIMITS, trustedNormal, type TrackingSource } from '../src/game/drivers/CameraDriver';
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
  /** Onde a raquete fica fora do golpe, e com que velocidade (medida). */
  rest = READY.clone();
  restVel = new THREE.Vector3();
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
    return { center: this.rest.clone(), normal: n, up };
  }

  velocityAt(t: number): THREE.Vector3 {
    const s = this.swing;
    return s && t > s.tc - 0.3 && t < s.tc + 0.12 ? s.velocity.clone() : this.restVel.clone();
  }

  /** Avisa os ouvintes como o VisionSystem faz a cada imagem analisada. */
  emit(): void {
    const st = { result: { t: (this.paddle.state?.t ?? 0) * 1000 }, body: this.human.state, paddle: this.paddle.state, stroke: null } as unknown as TrackState;
    for (const fn of this.listeners) fn(st);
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
function duel(opts: { offsetX?: number; confidence?: number; latency?: number; assist?: number; present?: boolean; normal?: THREE.Vector3 }) {
  let now = 10;
  const tracker = new FakeTracker(() => now);
  tracker.confidence = opts.confidence ?? 0.9;
  tracker.latency = opts.latency ?? 0.05;
  tracker.present = opts.present ?? true;
  const driver = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => now, autoCenter: false });
  driver.assist = opts.assist ?? 0;
  const ball: BallState = { p: new THREE.Vector3(0.3, 0.95, 1.4), v: new THREE.Vector3(0, 0, 6), w: new THREE.Vector3() };
  const pv = new THREE.Vector3(0, 2.5, -2);
  // A lâmina chega ao ponto de contato junto com a bola (aproximação de 8 m/s).
  tracker.swing = { tc: now + (0.15 - BALL_RADIUS) / 8, center: new THREE.Vector3(0.3 + (opts.offsetX ?? 0), 0.95, 1.55), velocity: pv, normal: opts.normal?.clone().normalize() ?? new THREE.Vector3(0, 0, -1) };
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

  it('amostra velha (mais de 250 ms) ou confiança baixa nunca bate na bola', () => {
    expect(duel({ latency: 0.3 }).hit).toBeNull();
    expect(duel({ confidence: 0.1 }).hit).toBeNull();
    expect(duel({ present: false }).hit).toBeNull();
  });

  it('atraso comum de PC (até 200 ms) e mão borrada (confiança 0,25) ainda batem: a raquete que aparece é a que vale', () => {
    expect(duel({ latency: 0.2 }).hit).not.toBeNull();
    expect(duel({ confidence: 0.25 }).hit).not.toBeNull();
  });

  it('fora da lâmina não conta; a assistência escolhida aumenta a tolerância e fica registrada', () => {
    expect(duel({ offsetX: 0.14 }).hit).toBeNull();
    const { hit, driver } = duel({ offsetX: 0.14, assist: 0.75 });
    expect(hit).not.toBeNull();
    expect(hit!.assist).toBe(0.75);
    expect(driver.lastContact?.tolerant).toBe(true);
    expect(contactMargin(0.75, 0.9)).toBeGreaterThan(contactMargin(0, 0.9));
  });

  it('lâmina de lado para a bola (a câmera errou a inclinação): a bola não atravessa, volta para a mesa', () => {
    const { hit, driver } = duel({ normal: new THREE.Vector3(1, 0, 0) });
    expect(hit).not.toBeNull();
    expect(hit!.velocity.z).toBeLessThan(-1);
    expect(driver.lastContact?.edge).toBe(true);
    expect(driver.lastContact?.tolerant).toBe(true);
    // Lâmina de frente: nada muda.
    expect(duel({}).driver.lastContact?.edge).toBe(false);
  });

  it('no toque a face gira só o necessário para ficar a 45 graus da bola', () => {
    const toward = new THREE.Vector3(0, 0, -1);
    const n = faceToward(new THREE.Vector3(1, 0, 0), toward, EDGE_COS);
    expect(n.dot(toward)).toBeCloseTo(Math.SQRT1_2, 5);
    expect(n.x).toBeGreaterThan(0);
    const ok = new THREE.Vector3(0.3, 0, -1).normalize();
    expect(faceToward(ok, toward, EDGE_COS).distanceTo(ok)).toBeLessThan(1e-9);
  });

  it('a inclinação medida pesa 80%: de frente fica igual, de lado vira um pouco para a mesa', () => {
    expect(ORIENT_TRUST).toBe(0.8);
    expect(trustedNormal(new THREE.Vector3(0, 0, -1), true).z).toBeCloseTo(-1, 5);
    const side = trustedNormal(new THREE.Vector3(1, 0, 0), true);
    expect(side.z).toBeLessThan(-0.2);
    expect(side.x).toBeGreaterThan(0.9);
    // Com a face preta virada para a mesa, a vermelha aponta para o jogador.
    expect(trustedNormal(new THREE.Vector3(1, 0, 0), false).z).toBeGreaterThan(0.2);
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
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => 0, autoCenter: false });
    tracker.camera.state = 'abrindo';
    expect(d.status().message).toBe('Abrindo a câmera...');
    // Câmera com erro mostra o motivo (não fica "abrindo" para sempre).
    tracker.camera.state = 'erro';
    (tracker.camera as { error?: string | null }).error = 'A câmera foi desconectada.';
    expect(d.status().message).toBe('A câmera foi desconectada.');
    // Câmera do celular: caiu, ligando e vídeo parado têm avisos próprios.
    const cam = tracker.camera as { isExternal?: boolean; frameAgeMs?: number; error?: string | null };
    cam.isExternal = true;
    cam.error = null;
    expect(d.status().message).toBe('O vídeo do celular parou.');
    tracker.camera.state = 'iniciando';
    expect(d.status().message).toBe('Ligando o vídeo do celular...');
    tracker.camera.state = 'ao-vivo';
    cam.frameAgeMs = 2000;
    expect(d.status().message).toContain('O celular parou de mandar imagem');
    expect(d.status().chip ?? '').toMatch(/^Celular/);
    cam.isExternal = false;
    expect(d.status().message).toContain('A câmera parou de mandar imagem');
    cam.frameAgeMs = 0;
    tracker.camera.state = 'abrindo';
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
    tracker.paddle.state!.confidence = 0.1;
    expect(d.status().message).toContain('pouca confiança');
    expect(d.status().paddle).toBe('bad');
    tracker.paddle.state!.confidence = 0.9;
    // A câmera entrega poucos quadros (pouca luz) ou a análise não dá conta: avisos diferentes.
    (tracker.camera as { fps?: number }).fps = 14;
    expect(d.status().message).toContain('Câmera mandando só 14 quadros/s (pouca luz)');
    (tracker.camera as { fps?: number }).fps = 30;
    tracker.processedFps = 9;
    expect(d.status().message).toContain('Análise lenta (9 quadros/s)');
    // A câmera promete 30 e entrega 15 (pouca luz): o aviso e o indicador mostram os dois números.
    Object.assign(tracker.camera, { fps: 15, sourceFps: 15, mode: { frameRate: 30 } });
    tracker.processedFps = 15;
    expect(d.status().message).toContain('Câmera em 15 de 30 quadros/s');
    expect(d.status().chip).toBe('Câmera 15 de 30 fps · 50 ms');
    Object.assign(tracker.camera, { fps: 30, sourceFps: 30 });
    tracker.processedFps = 30;
    expect(d.status().message).toBeNull();
    expect(d.status().chip).toBe('Câmera 30 fps · 50 ms');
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
 * calcula onde ela cruza o plano z = 1,58 m (logo atrás do limite da raquete)
 * depois de quicar do seu lado e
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
  const driver = new CameraDriver(tracker, game.predictor, game.solver, { handedness: 'destro', preview: false, clock, autoCenter: false });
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

function idleCtx(time: number): DriverContext {
  const ball: BallState = { p: new THREE.Vector3(0, 2, -1), v: new THREE.Vector3(), w: new THREE.Vector3() };
  return { ball, ballInPlay: false, state: 'serve-wait', serving: false, receiving: false, time, opponentHitTime: -1, opponentHitWasServe: false };
}

/** Roda o driver por `secs` segundos a 240 Hz, com imagens analisadas a 30 por segundo. */
function run(d: CameraDriver, tracker: FakeTracker, clock: { now: number }, secs: number): void {
  const body = createPaddleBody('near');
  let nextFrame = clock.now;
  for (let t = 0; t < secs; t += FIXED_DT) {
    clock.now += FIXED_DT;
    if (clock.now >= nextFrame) {
      tracker.refresh();
      tracker.emit();
      nextFrame += 1 / 30;
    }
    d.step(body, idleCtx(clock.now), FIXED_DT);
  }
}

describe('Começo, centralização e limitador da raquete', () => {
  it('antes de qualquer imagem a raquete aparece no meio da linha de fundo, fora da mesa, translúcida', () => {
    const tracker = new FakeTracker(() => 0);
    tracker.present = false;
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => 0 });
    const pose = d.renderPose()!;
    expect(pose.center.toArray()).toEqual(PADDLE_HOME.toArray());
    expect(pose.center.x).toBe(0);
    expect(pose.center.z).toBeGreaterThan(1.37 + 0.15);
    expect(pose.ghost).toBe(true);
    expect(d.isReady()).toBe(false);
  });

  it('com a raquete parada, centraliza: a posição dela vira o meio da linha (lado e fundo); a altura é a medida', () => {
    const clock = { now: 5 };
    const tracker = new FakeTracker(() => clock.now);
    tracker.latency = 0.08;
    // A conversão da câmera punha a raquete DENTRO da mesa e para o lado (o caso da 1.1).
    tracker.rest.set(0.55, 1.02, 1.1);
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => clock.now });
    tracker.latest = {} as TrackState;
    tracker.human.state = { present: true, confidence: 0.9, t: 0, freeWrist: new THREE.Vector3(-0.2, 1, 1.7), freeWristVel: new THREE.Vector3() } as never;
    run(d, tracker, clock, 0.3);
    expect(d.isReady()).toBe(false);
    expect(d.status().message).toContain('Segure a raquete parada');
    expect(d.renderPose()!.center.distanceTo(PADDLE_HOME)).toBeLessThan(0.01);
    run(d, tracker, clock, 1.2);
    expect(d.isReady()).toBe(true);
    const c = d.renderPose()!.center;
    expect(Math.abs(c.x)).toBeLessThan(0.01);
    expect(Math.abs(c.z - PADDLE_HOME.z)).toBeLessThan(0.01);
    expect(Math.abs(c.y - 1.02)).toBeLessThan(0.01);
    expect(d.renderPose()!.ghost).toBe(false);
    // Daí em diante a raquete segue o movimento real a partir desse ponto.
    tracker.rest.set(0.75, 1.1, 1.0);
    run(d, tracker, clock, 0.5);
    const c2 = d.renderPose()!.center;
    expect(c2.x).toBeCloseTo(0.2, 2);
    expect(c2.y).toBeCloseTo(1.1, 2);
    expect(c2.z).toBeCloseTo(PADDLE_LIMITS.zMin, 2);
  });

  it('enquanto a raquete se mexe não centraliza; a tecla C centraliza de novo', () => {
    const clock = { now: 5 };
    const tracker = new FakeTracker(() => clock.now);
    tracker.restVel.set(0.8, 0, 0);
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => clock.now });
    run(d, tracker, clock, 1.5);
    expect(d.isReady()).toBe(false);
    tracker.restVel.set(0, 0, 0);
    run(d, tracker, clock, 1.0);
    expect(d.isReady()).toBe(true);
    d.recenter();
    expect(d.isReady()).toBe(false);
    run(d, tracker, clock, 0.2);
    expect(d.renderPose()!.ghost).toBe(true);
    run(d, tracker, clock, 1.0);
    expect(d.isReady()).toBe(true);
  });

  it('limitador: para frente a raquete para 18 cm antes da linha branca e não sai da área de jogo', () => {
    const clock = { now: 5 };
    const tracker = new FakeTracker(() => clock.now);
    const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => clock.now, autoCenter: false });
    tracker.rest.set(0.3, 0.95, 0.6);
    run(d, tracker, clock, 0.5);
    expect(d.renderPose()!.center.z).toBeCloseTo(1.37 + 0.18, 3);
    tracker.rest.set(3, 3, 3);
    run(d, tracker, clock, 0.5);
    const c = d.renderPose()!.center;
    expect(c.x).toBeCloseTo(PADDLE_LIMITS.xMax, 3);
    expect(c.y).toBeCloseTo(PADDLE_LIMITS.yMax, 3);
    expect(c.z).toBeCloseTo(PADDLE_LIMITS.zMax, 3);
  });

  it('saque: raquete parada no limite, bola caindo 4 cm à frente da face e golpe para frente contam', () => {
    const serveHit = (ballZ: number) => {
      let now = 5;
      const tracker = new FakeTracker(() => now);
      tracker.rest.set(0, 1.0, 1.3);
      tracker.restVel.set(0, 0.5, -3);
      const d = new CameraDriver(tracker, new Predictor(), new ShotSolver(), { handedness: 'destro', preview: false, clock: () => now, autoCenter: false });
      const body = createPaddleBody('near');
      const ball: BallState = { p: new THREE.Vector3(0, 1.0, ballZ), v: new THREE.Vector3(0, -1.5, 0), w: new THREE.Vector3() };
      for (let i = 0; i < 20; i++) {
        tracker.refresh();
        const ctx: DriverContext = { ball, ballInPlay: true, state: 'toss', serving: true, receiving: false, time: now, opponentHitTime: -1, opponentHitWasServe: false };
        const hit = d.step(body, ctx, FIXED_DT);
        if (hit) return hit;
        ball.p.addScaledVector(ball.v, FIXED_DT);
        now += FIXED_DT;
      }
      return null;
    };
    const hit = serveHit(PADDLE_LIMITS.zMin - 0.04);
    expect(hit).not.toBeNull();
    expect(hit!.tracked).toBe(true);
    expect(hit!.kind).toBe('serve');
    expect(hit!.velocity.z).toBeLessThan(-1);
    // Longe demais da face (12 cm): não é toque.
    expect(serveHit(PADDLE_LIMITS.zMin - 0.12)).toBeNull();
  });
});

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
    const { game, hits } = machineSession({ balls: 5, seed: 12, latency: 0.3 });
    expect(game.training.total).toBeGreaterThanOrEqual(5);
    expect(hits.length).toBe(0);
    expect(game.training.inTable).toBe(0);
  });
});
