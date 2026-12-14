import { afterEach, describe, expect, it, vi } from 'vitest';
import * as THREE from 'three';
import type { SmoothMode } from '../src/game/drivers/Smoother2D';
import { CameraDriver, PADDLE_HOME, PADDLE_LIMITS, PLANE_2D, type TrackingSource } from '../src/game/drivers/CameraDriver';
import { HOLD_2D, Pointer2D, shoulderMeters } from '../src/game/drivers/Pointer2D';
import { GameEngine, IdleDriver } from '../src/game/GameEngine';
import { FIXED_DT } from '../src/core/constants';
import { HumanTrackingEngine, type BodyState } from '../src/vision/HumanTrackingEngine';
import { PaddleTrackingEngine, type PaddleState } from '../src/vision/PaddleTrackingEngine';
import type { HitInfo } from '../src/game/types';
import type { TrackState } from '../src/vision/VisionSystem';
import { ASPECT, fxAt, gameToCam, HIPS_CAM, HIPS_GAME, mulberry32, synthFrame, synthProfile, WebcamState, WEBCAM } from './helpers/synth';

// ------------------------------------------------------------------ peças do modo 2D

function bodyAt(t: number, img: Partial<BodyState['img']> = {}): BodyState {
  return {
    present: true,
    confidence: 0.9,
    t,
    img: {
      shoulderW: 0.16,
      hipX: 0.5,
      hipY: 0.62,
      noseY: 0.3,
      wristL: { x: 0.62, y: 0.6, z: 0, v: 0.9 },
      wristR: { x: 0.45, y: 0.62, z: 0, v: 0.9 },
      visible: 1,
      inFrame: true,
      paddleWrist: { x: 0.42, y: 0.62, z: 0, v: 0.9 },
      wristFromHand: true,
      shoulderX: 0.5,
      shoulderY: 0.4,
      aspect: ASPECT,
      facing: true,
      ...img,
    },
  } as unknown as BodyState;
}

function paddleAt(t: number, x: number, y: number, extra: Partial<PaddleState> = {}): PaddleState {
  return {
    present: true,
    confidence: 0.8,
    source: 'cor+mão',
    t,
    center: new THREE.Vector3(),
    normal: new THREE.Vector3(0, 0, -1),
    up: new THREE.Vector3(0, 1, 0),
    velocity: new THREE.Vector3(),
    visibleFace: 'red',
    blob: null,
    img: { x, y },
    ...extra,
  } as PaddleState;
}

const prof = () => ({ paddleWrist: 16 as const, heightCm: 175, forehand: 'red' as const });

function centered(x = 0.42, y = 0.5): Pointer2D {
  const p2 = new Pointer2D(PADDLE_HOME, prof, () => 1);
  for (let i = 0; i < 40 && !p2.ref; i++) p2.collectRecenter(paddleAt(i / 30, x, y), bodyAt(i / 30), i / 30, 0.2);
  return p2;
}

describe('Modo 2D: a raquete segue a raquete de verdade na imagem', () => {
  it('centralizar: o ponto onde a raquete ficou parada vira o meio da linha; a escala vem dos ombros', () => {
    const p2 = new Pointer2D(PADDLE_HOME, prof, () => 1);
    let doneAt = -1;
    for (let i = 0; i < 40 && doneAt < 0; i++) if (p2.collectRecenter(paddleAt(i / 30, 0.42, 0.5), bodyAt(i / 30), i / 30, 0.2)) doneAt = i / 30;
    expect(doneAt).toBeGreaterThanOrEqual(HOLD_2D);
    expect(doneAt).toBeLessThan(HOLD_2D + 0.1);
    const k = shoulderMeters(175) / 0.16;
    const m0 = p2.map(0.42, 0.5);
    expect(m0.x).toBeCloseTo(PADDLE_HOME.x, 6);
    expect(m0.y).toBeCloseTo(PADDLE_HOME.y, 6);
    // A imagem não é espelhada: 10% para a esquerda na imagem = direita do jogador (+x no jogo).
    expect(p2.map(0.32, 0.5).x).toBeCloseTo(0.1 * k, 6);
    // Para cima na imagem = mais alto no jogo (a altura da imagem é menor que a largura).
    expect(p2.map(0.42, 0.4).y).toBeCloseTo(PADDLE_HOME.y + 0.1 * ASPECT * k, 6);
  });

  it('raquete andando não centraliza (só parada por meio segundo)', () => {
    const p2 = new Pointer2D(PADDLE_HOME, prof, () => 1);
    for (let i = 0; i < 60; i++) {
      const t = i / 30;
      expect(p2.collectRecenter(paddleAt(t, 0.3 + 0.02 * (i % 10), 0.5), bodyAt(t), t, 0.2)).toBe(false);
    }
    expect(p2.ref).toBeNull();
  });

  it('segue a posição medida e fica parada quando a raquete fica parada', () => {
    const p2 = centered();
    const target = p2.map(0.36, 0.46);
    for (let i = 0; i < 30; i++) p2.update(paddleAt(1 + i / 30, 0.36, 0.46), bodyAt(1 + i / 30), prof());
    expect(p2.pos.distanceTo(target)).toBeLessThan(0.005);
    expect(p2.vel.length()).toBeLessThan(0.05);
  });

  it('face virada para a mesa = a cor que a câmera vê, trocando só com dois quadros seguidos', () => {
    const p2 = centered();
    expect(p2.faceToTable).toBe('red');
    p2.update(paddleAt(1, 0.42, 0.5, { visibleFace: 'black' }), bodyAt(1), prof());
    expect(p2.faceToTable).toBe('red');
    p2.update(paddleAt(1.04, 0.42, 0.5, { visibleFace: 'red' }), bodyAt(1.04), prof());
    p2.update(paddleAt(1.08, 0.42, 0.5, { visibleFace: 'black' }), bodyAt(1.08), prof());
    expect(p2.faceToTable).toBe('red');
    p2.update(paddleAt(1.12, 0.42, 0.5, { visibleFace: 'black' }), bodyAt(1.12), prof());
    expect(p2.faceToTable).toBe('black');
  });

  it('giro da lâmina pelo cabo: do punho para o centro da lâmina na imagem', () => {
    const p2 = centered();
    // Lâmina acima do punho: em pé.
    for (let i = 0; i < 6; i++) p2.update(paddleAt(1 + i / 30, 0.42, 0.5), bodyAt(1 + i / 30, { paddleWrist: { x: 0.42, y: 0.62, z: 0, v: 0.9 } }), prof());
    expect(p2.up.y).toBeGreaterThan(0.95);
    // Lâmina à esquerda do punho na imagem (direita do jogador): deitada para +x.
    for (let i = 0; i < 8; i++) p2.update(paddleAt(2 + i / 30, 0.42, 0.5), bodyAt(2 + i / 30, { paddleWrist: { x: 0.54, y: 0.5, z: 0, v: 0.9 } }), prof());
    expect(p2.up.x).toBeGreaterThan(0.9);
  });

  it('golpe: a velocidade vem da batida (subindo rápido = topspin), não da corrida até a bola', () => {
    const p2 = centered();
    let t = 1;
    // Corre para o lado (rápido) e para; depois sobe rápido.
    for (let i = 0; i <= 10; i++, t += 1 / 30) p2.update(paddleAt(t, 0.42 - i * 0.012, 0.5), bodyAt(t), prof());
    for (let i = 0; i < 6; i++, t += 1 / 30) p2.update(paddleAt(t, 0.3, 0.5), bodyAt(t), prof());
    // 4% da altura da imagem por quadro = 0,04 x 0,56 x 2,5 m x 30 = 1,7 m/s para cima.
    for (let i = 0; i <= 4; i++, t += 1 / 30) p2.update(paddleAt(t, 0.3, 0.5 - i * 0.04), bodyAt(t), prof());
    const sw = p2.swing(t - 1 / 30);
    expect(sw.y).toBeGreaterThan(1.2);
    expect(Math.abs(sw.x)).toBeLessThan(sw.y * 0.5);
  });
});

// ------------------------------------------------------------------ partida com a câmera sintética

/** Onde a raquete real fica (jogo) e como ela se move num golpe 2D. */
interface Plan {
  /** Instante em que a raquete real passa pelo ponto mirado. */
  tc: number;
  aim: THREE.Vector3;
  brush: THREE.Vector3;
}

const smooth = (x: number) => x * x * (3 - 2 * x);
const REST = new THREE.Vector3(0.25, 1.0, 1.55);

function truthAt(plan: Plan | null, t: number): THREE.Vector3 {
  if (!plan) return REST.clone();
  const tPrep = plan.tc - 0.5, tStart = plan.tc - 0.09, tEnd = plan.tc + 0.09;
  const start = plan.aim.clone().addScaledVector(plan.brush, -0.09);
  if (t < tPrep) return REST.clone();
  if (t < tStart) return REST.clone().lerp(start, smooth((t - tPrep) / (tStart - tPrep)));
  if (t < tEnd) return plan.aim.clone().addScaledVector(plan.brush, t - plan.tc);
  const end = plan.aim.clone().addScaledVector(plan.brush, 0.09);
  return end.lerp(REST, smooth(Math.min(1, (t - tEnd) / 0.5)));
}

type View = { dist: number; up: number };

/** Câmera sintética + rastreamento de verdade, avisando o driver a cada imagem (como o VisionSystem). */
class Cam2D implements TrackingSource {
  readonly humanEngine = new HumanTrackingEngine();
  readonly paddleEngine = new PaddleTrackingEngine();
  plan: Plan | null = null;
  hold: THREE.Vector3 | null = null;
  /** Mão livre levantada (m) em cada instante, para o gesto do saque. */
  freeLift: (t: number) => number = () => 0;
  paddle = { state: null as PaddleState | null, poseAt: (now: number) => this.paddleEngine.poseAt(now) };
  human = { state: null as BodyState | null };
  motion = { tossAt: 0 };
  profile = synthProfile();
  reach = 1;
  camera: { state: string; video: null; error: null; fps: number };
  workerState = 'pronto';
  workerError: string | null = null;
  processedFps: number;
  latencyMs: number;
  latest: TrackState | null = null;
  listeners = new Set<(s: TrackState) => void>();
  private next: number;
  private rng = mulberry32(5);
  private webcam: WebcamState | undefined;

  constructor(
    private readonly clock: () => number,
    readonly opts: { fps: number; latency: number; blob: boolean; hand?: boolean; webcam?: boolean; view?: View },
  ) {
    this.next = clock();
    this.camera = { state: 'ao-vivo', video: null, error: null, fps: opts.fps };
    this.processedFps = opts.fps;
    this.latencyMs = opts.latency * 1000;
    if (opts.webcam) this.webcam = new WebcamState(mulberry32(17), WEBCAM);
  }

  truth(t: number): THREE.Vector3 {
    return this.hold ? this.hold.clone() : truthAt(this.plan, t);
  }

  refresh(): void {
    const now = this.clock();
    while (this.next + this.opts.latency <= now) {
      const t = this.next;
      const r = synthFrame(
        { center: this.truth(t), normal: new THREE.Vector3(0, 0, -1) },
        { t, blob: this.opts.blob, hand: this.opts.hand ?? true, noise: 0.0015, rng: this.rng, webcam: this.webcam, view: this.opts.view, freeLift: this.freeLift(t) },
      );
      this.human.state = this.humanEngine.update(r, this.profile);
      this.paddle.state = this.paddleEngine.update(r, this.human.state, this.profile);
      const st = { result: r, body: this.human.state, paddle: this.paddle.state, stroke: null } as TrackState;
      this.latest = st;
      for (const l of this.listeners) l(st);
      this.next += 1 / this.opts.fps;
    }
  }
}

/** Ponto do jogo onde a raquete real precisa estar para a raquete do jogo ir até (gx, gy). */
function realFor(p2: Pointer2D, gx: number, gy: number, z: number, view?: View): THREE.Vector3 {
  const r = p2.ref!;
  const k = p2.metersPerUnit();
  const ix = r.cx - (gx - PADDLE_HOME.x) / k;
  const iy = r.cy - (gy - PADDLE_HOME.y) / (r.aspect * k);
  const camZ = gameToCam(new THREE.Vector3(0, 0, z)).z + (view ? view.dist - 2 : 0);
  const f = fxAt(camZ);
  const cx = (ix - 0.5) * f;
  const cy = (iy - 0.5) * f * ASPECT - (view?.up ?? 0);
  return new THREE.Vector3(-(cx - HIPS_CAM.x) + HIPS_GAME.x, -(cy - HIPS_CAM.y) + HIPS_GAME.y, z);
}

function session(opts: { balls: number; seed: number; fps?: number; latency?: number; lead?: number; blob?: boolean; webcam?: boolean; view?: View; assist?: number; smooth?: SmoothMode }) {
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(opts.seed));
  const game = new GameEngine(
    { near: new IdleDriver('near'), far: new IdleDriver() },
    { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far', machine: { spin: 'aleatorio', speed: 'media', placement: 'aleatorio' } },
  );
  let now = 0;
  const clock = () => now;
  const cam = new Cam2D(clock, { fps: opts.fps ?? 30, latency: opts.latency ?? 0.06, blob: opts.blob ?? true, webcam: opts.webcam, view: opts.view });
  const driver = new CameraDriver(cam, game.predictor, game.solver, { handedness: 'destro', preview: false, clock, mode: '2d', smooth: opts.smooth });
  driver.assist = opts.assist ?? 0.25;
  const p2 = driver.p2!;
  // Centralizar: raquete parada na frente do corpo (a raquete do jogo começa no meio, fora da mesa).
  cam.hold = REST.clone();
  let centeredAt = -1;
  for (let i = 0; i < 240 * 4 && centeredAt < 0; i++) {
    now += FIXED_DT;
    cam.refresh();
    if (driver.isReady()) centeredAt = now;
  }
  cam.hold = null;
  game.drivers.near = driver;
  const hits: HitInfo[] = [];
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near') hits.push(h);
  });
  const t0 = now;
  const rng = mulberry32(opts.seed + 7);
  let planned = -1;
  let minZ = Infinity, maxZ = -Infinity;
  game.start();
  for (let i = 0; i < 240 * 150 && game.training.total <= opts.balls; i++) {
    now = t0 + game.time + FIXED_DT;
    if (game.state === 'rally' && planned !== game.training.total && game.physics.ball.v.z > 0) {
      planned = game.training.total;
      // Onde a bola vai cruzar o plano da raquete depois de quicar do nosso lado.
      const pred = game.predictor.run(game.physics.cloneBall(), 2.4, 2, 1);
      const bounce = pred.events.find((e) => e.type === 'table' && e.side === 'near');
      const cross = pred.samples.find((s) => (!bounce || s.t > bounce.time) && s.p.z >= PLANE_2D);
      if (cross) {
        const aim = realFor(p2, cross.p.x, cross.p.y, REST.z, opts.view);
        // Batida subindo (topspin) e um pouco para o lado da mesa.
        const brush = new THREE.Vector3((rng() - 0.5) * 0.4, 1.3, -0.6);
        cam.plan = { tc: now + cross.t - (opts.lead ?? 0.1), aim, brush };
      }
    }
    cam.refresh();
    game.step(FIXED_DT);
    const c = driver.renderPose()!.center;
    minZ = Math.min(minZ, c.z);
    maxZ = Math.max(maxZ, c.z);
  }
  vi.restoreAllMocks();
  return { game, driver, hits, balls: Math.min(game.training.total, opts.balls), centeredAt, minZ, maxZ };
}

/** Treino de saque com o jogador sintético: levanta a mão livre, espera a bola cair e bate. */
function serveSession(opts: { serves: number; seed: number; fps: number; latency: number; lead: number; webcam: boolean; view?: View; smooth?: SmoothMode }) {
  vi.spyOn(Math, 'random').mockImplementation(mulberry32(opts.seed));
  const game = new GameEngine({ near: new IdleDriver('near'), far: new IdleDriver() }, { mode: 'serve-practice', bestOf: 1, pointsPerGame: 11, firstServer: 'near' });
  let now = 0;
  const clock = () => now;
  const cam = new Cam2D(clock, { fps: opts.fps, latency: opts.latency, blob: true, webcam: opts.webcam, view: opts.view });
  const driver = new CameraDriver(cam, game.predictor, game.solver, { handedness: 'destro', preview: false, clock, mode: '2d', smooth: opts.smooth });
  driver.assist = 0.25;
  const p2 = driver.p2!;
  cam.hold = REST.clone();
  for (let i = 0; i < 240 * 4 && !driver.isReady(); i++) {
    now += FIXED_DT;
    cam.refresh();
  }
  cam.hold = null;
  game.drivers.near = driver;
  let tosses = 0, hits = 0;
  game.bus.on('game:toss', () => tosses++);
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near' && h.serve) hits++;
  });
  const t0 = now;
  let waitSince = -1, liftAt = -1, planned = -1;
  game.start();
  for (let i = 0; i < 240 * 120 && game.training.total < opts.serves; i++) {
    now = t0 + game.time + FIXED_DT;
    if (game.state === 'serve-wait') {
      cam.plan = null;
      if (waitSince < 0) waitSince = now;
      // Espera um pouco e levanta a mão livre 18 cm em 0,15 s.
      if (liftAt < 0 && now - waitSince > 0.8) liftAt = now;
    } else {
      waitSince = -1;
      if (game.state !== 'toss') liftAt = -1;
    }
    const la = liftAt;
    cam.freeLift = (t) => (la < 0 || t < la ? 0 : Math.min(0.18, ((t - la) / 0.15) * 0.18));
    if (game.state === 'toss' && planned !== tosses) {
      planned = tosses;
      // A bola descendo passa pela altura de onde saiu: a raquete espera ali, um pouco abaixo.
      const b = game.physics.cloneBall();
      const pred = game.predictor.run(b, 1.5, 1, 1);
      const start = b.p.y;
      const fall = pred.samples.find((q) => q.v.y < 0 && q.p.y <= start + 0.02);
      if (fall) {
        const aim = realFor(p2, fall.p.x, fall.p.y - 0.04, REST.z, opts.view);
        cam.plan = { tc: now + fall.t - opts.lead, aim, brush: new THREE.Vector3(0.3, 0.5, -0.4) };
      }
    }
    cam.refresh();
    game.step(FIXED_DT);
  }
  vi.restoreAllMocks();
  return { tosses, hits, valid: game.training.inTable, total: game.training.total };
}

describe('Modo 2D com a câmera sintética e o rastreamento real', () => {
  afterEach(() => vi.restoreAllMocks());

  it('começa no meio da linha, fora da mesa, e centraliza com a raquete parada', () => {
    let now = 0;
    const cam = new Cam2D(() => now, { fps: 30, latency: 0.06, blob: true });
    const g = new GameEngine({ near: new IdleDriver('near'), far: new IdleDriver() }, { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far' });
    const driver = new CameraDriver(cam, g.predictor, g.solver, { handedness: 'destro', preview: false, clock: () => now, mode: '2d' });
    const start = driver.renderPose()!.center;
    expect(start.x).toBeCloseTo(PADDLE_HOME.x, 6);
    expect(start.y).toBeCloseTo(PADDLE_HOME.y, 6);
    expect(start.z).toBeCloseTo(PLANE_2D, 6);
    expect(start.z).toBeGreaterThan(1.37);
    // A raquete real parada bem para o lado: a do jogo continua no meio.
    cam.hold = new THREE.Vector3(-0.35, 1.1, 1.55);
    for (let i = 0; i < 240 * 2 && !driver.isReady(); i++) {
      now += FIXED_DT;
      cam.refresh();
    }
    expect(driver.isReady()).toBe(true);
    expect(now).toBeLessThan(1.5);
    const body = { center0: new THREE.Vector3(), center1: new THREE.Vector3(), normal0: new THREE.Vector3(), normal1: new THREE.Vector3(), up: new THREE.Vector3(), velocity: new THREE.Vector3(), confidence: 0, sampleAge: 0 };
    const ctx = { ball: g.physics.ball, ballInPlay: false, state: 'serve-wait', serving: false, receiving: false, time: 0, opponentHitTime: 0, opponentHitWasServe: false };
    for (let i = 0; i < 240; i++) {
      now += FIXED_DT;
      cam.refresh();
      driver.step(body as never, ctx as never, FIXED_DT);
    }
    const c = driver.renderPose()!.center;
    expect(Math.abs(c.x - PADDLE_HOME.x)).toBeLessThan(0.03);
    expect(Math.abs(c.y - PADDLE_HOME.y)).toBeLessThan(0.03);
    // 20 cm para a direita do jogador: a raquete do jogo vai para a direita (+x), na escala dos ombros.
    cam.hold = new THREE.Vector3(-0.15, 1.1, 1.55);
    for (let i = 0; i < 240; i++) {
      now += FIXED_DT;
      cam.refresh();
      driver.step(body as never, ctx as never, FIXED_DT);
    }
    const moved = driver.renderPose()!.center.x - c.x;
    expect(moved).toBeGreaterThan(0.2);
    expect(moved).toBeLessThan(0.45);
  });

  // Como era até a 1.3.1 (degraus) e o padrão da 1.4 (Equilibrado: quadros intermediários).
  for (const [smooth, label] of [['degraus', 'degraus'], ['auto', 'Equilibrado']] as [SmoothMode, string][]) {
    it(`${label}: webcam limpa, 30 quadros/s: devolve como o mouse e nunca entra na mesa`, () => {
      const { hits, balls, game, minZ, maxZ } = session({ balls: 30, seed: 41, smooth });
      expect(balls).toBe(30);
      expect(hits.length).toBeGreaterThanOrEqual(28);
      expect(game.training.inTable).toBeGreaterThanOrEqual(22);
      // Toque decidido pela câmera (não é o mouse), com a direção assistida e marcada assim.
      for (const h of hits) {
        expect(h.scripted).toBe(false);
        expect(h.assist).toBe(1);
      }
      // Limitador: a raquete fica sempre antes da linha branca, no plano automático.
      expect(minZ).toBeGreaterThanOrEqual(PADDLE_LIMITS.zMin - 1e-6);
      expect(maxZ).toBeLessThanOrEqual(PADDLE_LIMITS.zMax + 1e-6);
    });

    it(`${label}: como no vídeo do Enio: 15 quadros/s, 0,1 s de atraso, ruído de webcam, colado na câmera sem o quadril na imagem`, () => {
      const { hits, balls, game, centeredAt } = session({ balls: 30, seed: 43, fps: 15, latency: 0.1, lead: 0.15, webcam: true, view: { dist: 1.1, up: 0.25 }, smooth });
      expect(centeredAt).toBeGreaterThan(0);
      expect(balls).toBe(30);
      expect(hits.length).toBeGreaterThanOrEqual(24);
      expect(game.training.inTable).toBeGreaterThanOrEqual(15);
    });

    it(`${label}: saque no 2D: a mão livre sobe, a bola sobe e a raquete bate na descida (limpa e como no vídeo)`, () => {
      for (const sc of [
        { fps: 30, latency: 0.06, lead: 0.1, webcam: false, view: undefined, minHits: 9, minValid: 8 },
        { fps: 15, latency: 0.1, lead: 0.15, webcam: true, view: { dist: 1.1, up: 0.25 }, minHits: 8, minValid: 7 },
      ]) {
        const r = serveSession({ serves: 10, seed: 61, ...sc, smooth });
        expect(r.tosses).toBeGreaterThanOrEqual(10);
        expect(r.hits).toBeGreaterThanOrEqual(sc.minHits);
        expect(r.valid).toBeGreaterThanOrEqual(sc.minValid);
      }
    });

    it(`${label}: raquete real parada com ruído de webcam a 15 quadros/s: a do jogo não treme`, () => {
      let now = 0;
      const cam = new Cam2D(() => now, { fps: 15, latency: 0.1, blob: true, webcam: true, view: { dist: 1.1, up: 0.25 } });
      const g = new GameEngine({ near: new IdleDriver('near'), far: new IdleDriver() }, { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far' });
      const driver = new CameraDriver(cam, g.predictor, g.solver, { handedness: 'destro', preview: false, clock: () => now, mode: '2d', smooth });
      const body = { center0: new THREE.Vector3(), center1: new THREE.Vector3(), normal0: new THREE.Vector3(), normal1: new THREE.Vector3(), up: new THREE.Vector3(), velocity: new THREE.Vector3(), confidence: 0, sampleAge: 0 };
      const ctx = { ball: g.physics.ball, ballInPlay: false, state: 'serve-wait', serving: false, receiving: false, time: 0, opponentHitTime: 0, opponentHitWasServe: false };
      cam.hold = REST.clone();
      const xs: number[] = [], ys: number[] = [];
      for (let i = 0; i < 240 * 6; i++) {
        now += FIXED_DT;
        cam.refresh();
        driver.step(body as never, ctx as never, FIXED_DT);
        if (now > 2) {
          const c = driver.renderPose()!.center;
          xs.push(c.x);
          ys.push(c.y);
        }
      }
      const rms = (a: number[]) => {
        const m = a.reduce((s, v) => s + v, 0) / a.length;
        return Math.sqrt(a.reduce((s, v) => s + (v - m) ** 2, 0) / a.length);
      };
      expect(driver.isReady()).toBe(true);
      expect(rms(xs)).toBeLessThan(0.015);
      expect(rms(ys)).toBeLessThan(0.015);
      expect(Math.max(...xs) - Math.min(...xs)).toBeLessThan(0.08);
    });
  }
});

