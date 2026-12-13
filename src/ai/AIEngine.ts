import * as THREE from 'three';
import { GEOM, type BallState } from '../physics/PhysicsEngine';
import { Predictor } from './Predictor';
import { ShotSolver, spinFor } from './ShotSolver';
import { PlayerModel, ZONES, type SpinKind, type Zone } from './PlayerModel';
import { readyPose, StrokeTrajectory, type PaddlePose } from './StrokeAnimator';

export type Difficulty = 'iniciante' | 'intermediario' | 'avancado' | 'profissional';

export interface AIProfile {
  label: string;
  /** Tempo de reação depois do golpe do adversário (s). */
  reaction: number;
  maxSpeed: number;
  accel: number;
  /** Erro de leitura da velocidade da bola (m/s, desvio padrão) no início da jogada. */
  predictionNoise: number;
  /** Erro de leitura do giro (rad/s, desvio padrão). */
  spinReadNoise: number;
  shotSpeed: number;
  /** Dispersão da mira (m). */
  precision: number;
  aggressiveness: number;
  /** Chance de erro não forçado por golpe. */
  errorRate: number;
}

export const PROFILES: Record<Difficulty, AIProfile> = {
  iniciante: { label: 'Iniciante', reaction: 0.36, maxSpeed: 2.2, accel: 6, predictionNoise: 0.1, spinReadNoise: 70, shotSpeed: 0.7, precision: 0.22, aggressiveness: 0.15, errorRate: 0.13 },
  intermediario: { label: 'Intermediário', reaction: 0.28, maxSpeed: 3.0, accel: 9, predictionNoise: 0.05, spinReadNoise: 40, shotSpeed: 0.82, precision: 0.15, aggressiveness: 0.35, errorRate: 0.07 },
  avancado: { label: 'Avançado', reaction: 0.21, maxSpeed: 3.8, accel: 12, predictionNoise: 0.025, spinReadNoise: 20, shotSpeed: 0.95, precision: 0.09, aggressiveness: 0.55, errorRate: 0.035 },
  profissional: { label: 'Profissional', reaction: 0.16, maxSpeed: 4.6, accel: 15, predictionNoise: 0.012, spinReadNoise: 9, shotSpeed: 1.08, precision: 0.055, aggressiveness: 0.72, errorRate: 0.015 },
};

export const DIFFICULTIES: Difficulty[] = ['iniciante', 'intermediario', 'avancado', 'profissional'];

export type StrokeKind = SpinKind | 'serve';

export interface StrokePlan {
  kind: StrokeKind;
  /** Efeito real do golpe (no saque: o efeito escolhido para o saque). */
  spinKind: SpinKind;
  side: 'forehand' | 'backhand';
  tStart: number;
  tContact: number;
  tEnd: number;
  contact: THREE.Vector3;
  outVelocity: THREE.Vector3;
  outSpin: THREE.Vector3;
  zone: Zone;
  aim: THREE.Vector3;
  /** A IA não alcança: balança a raquete mas não acerta. */
  miss: boolean;
  /** Já bateu na bola. */
  done: boolean;
}

export interface AIHit {
  velocity: THREE.Vector3;
  spin: THREE.Vector3;
  point: THREE.Vector3;
  face: 'red' | 'black';
  kind: StrokeKind;
  spinKind: SpinKind;
  zone: Zone;
  /** Distância entre a bola e o centro da lâmina no toque (m). */
  offCenter: number;
}

/** Raio de contato: meia lâmina (7,5 cm) + raio da bola (2 cm). */
export const AI_HIT_RADIUS = 0.095;

/**
 * Contra a raquete da câmera (que para antes da linha de fundo), a bola
 * "curta" cai mais fundo e nenhuma bola cai antes de REACH_MIN_Z: assim toda
 * bola da IA sai da mesa alta o bastante para a raquete alcançar.
 */
export const REACH_SHORT_Z = 0.8;
export const REACH_SERVE_SHORT_Z = 0.9;
export const REACH_MIN_Z = 0.65;
const HIT_WINDOW = 0.045;

/** IA do lado 'far' (z < 0). Coordenadas de mundo do jogo. */
export class AIEngine {
  profile: AIProfile;
  skill = 1;
  rootX = 0;
  rootZ = -2.15;
  private vx = 0;
  private vz = 0;
  targetX = 0;
  targetZ = -2.15;
  plan: StrokePlan | null = null;
  trajectory: StrokeTrajectory | null = null;
  private decideAt = -1;
  private pendingBall: BallState | null = null;
  private pendingServe = false;
  private lastRefine = -1;
  private resolved = false;
  private prevOff = Infinity;
  private rng: () => number;
  readonly predictor = new Predictor();
  readonly solver = new ShotSolver();
  lastShot: { kind: StrokeKind; spinKind: SpinKind; zone: Zone } | null = null;
  handedness: 'destro' | 'canhoto' = 'destro';
  /** O adversário usa a raquete da câmera, que não entra na mesa (ver REACH_SHORT_Z). */
  reachLimited = false;

  constructor(public difficulty: Difficulty, readonly model: PlayerModel, seed = Date.now()) {
    this.profile = PROFILES[difficulty];
    this.rng = mulberry32(seed);
  }

  setDifficulty(d: Difficulty): void {
    this.difficulty = d;
    this.profile = PROFILES[d];
  }

  private gauss(): number {
    const u = Math.max(1e-9, this.rng());
    const v = this.rng();
    return Math.sqrt(-2 * Math.log(u)) * Math.cos(2 * Math.PI * v);
  }

  private gaussVec(sx: number, sy: number, sz: number): THREE.Vector3 {
    return new THREE.Vector3(this.gauss() * sx, this.gauss() * sy, this.gauss() * sz);
  }

  /** Dificuldade adaptativa leve: ajusta a habilidade pela diferença no placar. */
  adapt(aiPoints: number, playerPoints: number): void {
    const diff = aiPoints - playerPoints;
    const k = THREE.MathUtils.clamp(1 - diff * 0.03, 0.82, 1.15);
    this.skill = this.skill * 0.7 + k * 0.3;
  }

  /** Volta ao centro, sem golpe em andamento (início de ponto). */
  resetPosition(): void {
    this.rootX = 0;
    this.rootZ = -2.15;
    this.vx = this.vz = 0;
    this.targetX = 0;
    this.targetZ = -2.15;
    this.plan = null;
    this.trajectory = null;
    this.pendingBall = null;
  }

  /** O adversário acabou de bater: a IA reage depois do tempo de reação humano. */
  onOpponentHit(ball: BallState, time: number, isServe = false): void {
    if (this.plan && !this.plan.done) this.plan = null;
    this.pendingBall = { p: ball.p.clone(), v: ball.v.clone(), w: ball.w.clone() };
    this.pendingServe = isServe;
    this.decideAt = time + this.profile.reaction / this.skill;
  }

  /** Volta para a posição de espera (com antecipação do lado provável). */
  recover(): void {
    const bias = this.model.expectedReturnBias();
    this.targetX = THREE.MathUtils.clamp(-bias * 0.25, -0.4, 0.4);
    this.targetZ = -2.15;
  }

  /** Movimento com velocidade e aceleração limitadas (nada de teleporte). */
  private move(dt: number): void {
    const stepAxis = (pos: number, vel: number, target: number) => {
      const dx = target - pos;
      const maxV = this.profile.maxSpeed * this.skill;
      const stopDist = (vel * vel) / (2 * this.profile.accel);
      let desired = Math.sign(dx) * maxV;
      if (Math.abs(dx) < 0.01 && Math.abs(vel) < 0.05) desired = 0;
      else if (Math.abs(dx) <= stopDist) desired = 0;
      const dv = THREE.MathUtils.clamp(desired - vel, -this.profile.accel * dt, this.profile.accel * dt);
      const v = vel + dv;
      return { pos: pos + v * dt, vel: v };
    };
    const ax = stepAxis(this.rootX, this.vx, this.targetX);
    this.rootX = THREE.MathUtils.clamp(ax.pos, -1.8, 1.8);
    this.vx = ax.vel;
    const az = stepAxis(this.rootZ, this.vz, this.targetZ);
    this.rootZ = THREE.MathUtils.clamp(az.pos, -3.3, -1.6);
    this.vz = az.vel;
  }

  get velocityX(): number {
    return this.vx;
  }

  get velocityZ(): number {
    return this.vz;
  }

  /** Tempo mínimo para andar `dist` partindo de `v0` (perfil trapezoidal). */
  timeToReach(dist: number, v0 = 0): number {
    const a = this.profile.accel, vm = this.profile.maxSpeed * this.skill;
    const d = Math.abs(dist);
    const v = Math.max(0, v0 * Math.sign(dist));
    const tAcc = Math.max(0, (vm - v) / a);
    const dAcc = v * tAcc + 0.5 * a * tAcc * tAcc;
    if (dAcc >= d) return (-v + Math.sqrt(v * v + 2 * a * d)) / a;
    return tAcc + (d - dAcc) / vm;
  }

  /** Pose atual da raquete (para a animação e para validar o toque). */
  paddlePoseAt(t: number): PaddlePose {
    if (this.trajectory && t <= this.trajectory.endTime) return this.trajectory.poseAt(t);
    return readyPose(this.rootX, this.rootZ, 1);
  }

  paddleCenterAt(t: number, out = new THREE.Vector3()): THREE.Vector3 {
    if (this.trajectory && t <= this.trajectory.endTime) return this.trajectory.centerAt(t, out);
    return out.copy(readyPose(this.rootX, this.rootZ, 1).center);
  }

  /**
   * Avança a IA um passo. Com a bola em jogo, refina a previsão enquanto ela
   * vem (como uma pessoa acompanhando a bola) e devolve o toque quando a bola
   * passa de verdade pela lâmina no instante do golpe.
   */
  update(dt: number, time: number, ball?: BallState): AIHit | null {
    if (this.pendingBall && time >= this.decideAt) {
      this.decide(this.pendingBall, time);
      this.pendingBall = null;
    }
    const plan = this.plan;
    if (plan && ball && !plan.done && !plan.miss && plan.kind !== 'serve' && ball.v.z < 0) {
      if (time - this.lastRefine > 0.06) {
        this.lastRefine = time;
        this.refine(ball, time);
      }
    }
    this.move(dt);
    let hit: AIHit | null = null;
    if (plan && ball && !plan.done && !plan.miss && Math.abs(time - plan.tContact) <= HIT_WINDOW) {
      // Toca no instante de maior aproximação entre a bola e a lâmina (ou no
      // instante planejado), desde que a bola esteja dentro da lâmina.
      const c = this.paddleCenterAt(time);
      const off = ball.p.distanceTo(c);
      const closest = off >= this.prevOff || time >= plan.tContact;
      this.prevOff = off;
      if (closest && off < AI_HIT_RADIUS && ball.v.z < 1.0) hit = this.executeHit(plan, ball, off, c);
    } else if (!plan || plan.done) this.prevOff = Infinity;
    if (plan && time > plan.tEnd) {
      if (!plan.done && plan.kind !== 'serve') this.recover();
      this.plan = null;
    }
    if (this.trajectory && time > this.trajectory.endTime) this.trajectory = null;
    return hit;
  }

  private executeHit(plan: StrokePlan, ball: BallState, off: number, paddleCenter: THREE.Vector3): AIHit {
    plan.done = true;
    const v = plan.outVelocity.clone();
    // Toque fora do centro da lâmina tira a bola da direção (proporcional à distância).
    if (off > 0.02 && plan.kind !== 'serve') {
      const offset = ball.p.clone().sub(paddleCenter);
      const err = (off - 0.02) * 1.6;
      const lateral = THREE.MathUtils.clamp(offset.x * 18, -1, 1) * err;
      const vertical = THREE.MathUtils.clamp(offset.y * 18, -1, 1) * err;
      v.applyAxisAngle(new THREE.Vector3(0, 1, 0), lateral);
      v.y += vertical * v.length() * 0.6;
      v.multiplyScalar(1 - Math.min(0.25, err * 0.5));
    }
    this.recover();
    return {
      velocity: v,
      spin: plan.outSpin.clone(),
      point: ball.p.clone(),
      face: plan.side === 'forehand' ? 'red' : 'black',
      kind: plan.kind,
      spinKind: plan.spinKind,
      zone: plan.zone,
      offCenter: off,
    };
  }

  /** Escolhe onde e como bater a bola que vem. */
  private decide(ballAtHit: BallState, now: number): void {
    // A previsão parte do estado da bola no momento do golpe do adversário, com o erro de leitura da IA.
    const noisy: BallState = {
      p: ballAtHit.p.clone(),
      v: ballAtHit.v.clone().add(this.gaussVec(1, 0.3, 1).multiplyScalar(this.profile.predictionNoise / this.skill)),
      w: ballAtHit.w.clone().add(this.gaussVec(1, 0.4, 0.4).multiplyScalar(this.profile.spinReadNoise / this.skill)),
    };
    const pred = this.predictor.run(noisy, 2.4, 3);
    const elapsed = this.profile.reaction / this.skill + (now - this.decideAt);
    const tables = pred.events.filter((e) => e.type === 'table');
    const firstFar = tables.findIndex((e) => e.type === 'table' && e.side === 'far');
    const valid = this.pendingServe
      ? tables.length >= 2 && tables[0].type === 'table' && tables[0].side === 'near' && firstFar === 1
      : firstFar === 0;
    if (!valid || pred.events.some((e) => e.type === 'net' && !e.cord)) {
      // Bola vai para fora ou para a rede: a IA deixa passar.
      this.recover();
      return;
    }
    const bounceIdx = pred.samples.findIndex((s, i) => i > 0 && s.v.y > 0 && pred.samples[i - 1].v.y <= 0 && s.p.z < 0);
    if (bounceIdx < 0) return;
    // Só vale bater antes do segundo quique (bola curta pode quicar duas vezes na mesa).
    let endIdx = pred.samples.findIndex((s, i) => i > bounceIdx + 1 && s.v.y > 0 && pred.samples[i - 1].v.y <= 0);
    if (endIdx < 0) endIdx = pred.samples.length;
    const aggressive = this.rng() < this.profile.aggressiveness;
    let best: { i: number; score: number } | null = null;
    for (let i = bounceIdx; i < endIdx; i++) {
      const s = pred.samples[i];
      // Sobre a mesa só dá para pegar bola acima da rede de altura útil; o corpo
      // fica atrás da linha de fundo e o alcance (inclinando o tronco) é de ~0,95 m.
      if (s.p.y < 0.8 || s.p.y > 1.45 || s.p.z > -0.7 || s.p.z < -3.0) continue;
      const bodyZ = THREE.MathUtils.clamp(s.p.z - 0.42, -3.2, -1.6);
      if (s.p.z - bodyZ > 0.95) continue;
      const t = s.t - elapsed; // tempo a partir de agora
      if (t < 0.2) continue;
      const side = s.p.x <= this.rootX + 0.05 ? 'forehand' : 'backhand';
      const bodyX = side === 'forehand' ? s.p.x + 0.42 : s.p.x - 0.3;
      const reach = this.timeToReach(bodyX - this.rootX, this.vx);
      if (reach > t - 0.1) continue;
      // Agressivo: pega perto do topo do quique; defensivo: mais baixo e mais tarde.
      const apexPref = aggressive ? -Math.abs(s.v.y) * 2 : -Math.abs(s.p.y - 0.92) * 3;
      const score = apexPref - Math.abs(s.p.z + 1.75) * 0.6;
      if (!best || score > best.score) best = { i, score };
    }
    const hitTime = now - elapsed;
    if (!best) {
      // Não alcança: corre atrás da bola e erra (realista).
      const s = pred.samples.find((x, i) => i >= bounceIdx && i < endIdx && x.p.y > 0.75 && x.p.z < -0.7) ?? pred.samples[bounceIdx];
      const side: 'forehand' | 'backhand' = s.p.x <= this.rootX ? 'forehand' : 'backhand';
      this.targetX = THREE.MathUtils.clamp(side === 'forehand' ? s.p.x + 0.42 : s.p.x - 0.3, -1.8, 1.8);
      this.setPlan(this.makePlan(s, hitTime, 'topspin', side, true), now);
      return;
    }
    const s = pred.samples[best.i];
    const side: 'forehand' | 'backhand' = s.p.x <= this.rootX + 0.05 ? 'forehand' : 'backhand';
    this.targetX = side === 'forehand' ? s.p.x + 0.42 : s.p.x - 0.3;
    this.targetZ = THREE.MathUtils.clamp(s.p.z - 0.42, -3.2, -1.6);
    const kind = this.chooseShot(s.p.y, s.v, noisy.w, aggressive);
    this.setPlan(this.makePlan(s, hitTime, kind, side, false), now);
  }

  private setPlan(plan: StrokePlan, now: number): void {
    const start = this.paddlePoseAt(now);
    this.plan = plan;
    this.resolved = false;
    this.lastRefine = now;
    this.trajectory = new StrokeTrajectory(plan, start, now, this.targetX, this.targetZ, 1);
  }

  /**
   * Reavalia onde a bola vai estar no instante do golpe, com erro de leitura
   * que diminui conforme a bola se aproxima. Só ajusta antes do início do
   * movimento de ida (ninguém corrige o golpe no meio da batida).
   */
  private refine(ball: BallState, now: number): void {
    const plan = this.plan!;
    const swingStart = plan.tContact - 0.22;
    if (now >= swingStart) return;
    const remaining = plan.tContact - now;
    const k = Math.min(1, remaining / 0.5) / this.skill;
    const noisy: BallState = {
      p: ball.p.clone(),
      v: ball.v.clone().add(this.gaussVec(1, 0.3, 1).multiplyScalar(this.profile.predictionNoise * k)),
      w: ball.w.clone().add(this.gaussVec(1, 0.4, 0.4).multiplyScalar(this.profile.spinReadNoise * k)),
    };
    const pred = this.predictor.run(noisy, remaining + 0.15, 3);
    let best: { t: number; p: THREE.Vector3 } | null = null;
    for (const s of pred.samples) if (!best || Math.abs(s.t - remaining) < Math.abs(best.t - remaining)) best = s;
    if (!best) return;
    const moved = best.p.distanceTo(plan.contact);
    if (moved < 0.004) return;
    plan.contact.copy(best.p);
    this.targetX = plan.side === 'forehand' ? best.p.x + 0.42 : best.p.x - 0.3;
    if (!this.resolved && remaining < 0.42 && moved > 0.03) {
      // Mira de novo a partir do ponto corrigido (uma vez por golpe).
      this.resolved = true;
      const spin = plan.outSpin.clone();
      const sol = this.solver.solve({ from: plan.contact, target: plan.aim, spin, speed: plan.outVelocity.length(), netClearance: 0.025 });
      if (sol) plan.outVelocity.copy(sol.velocity);
    }
    const start = this.paddlePoseAt(now);
    this.trajectory = new StrokeTrajectory(plan, start, now, this.targetX, this.targetZ, 1);
  }

  private chooseShot(height: number, v: THREE.Vector3, w: THREE.Vector3, aggressive: boolean): SpinKind {
    // Bola indo para -Z: backspin tem w.x > 0 (ver spinFor).
    const back = w.x > 60;
    const speed = v.length();
    const options: { k: SpinKind; weight: number }[] = [];
    if (height > 1.22 && aggressive) options.push({ k: 'smash', weight: 3 });
    if (back && height < 0.98) {
      options.push({ k: 'backspin', weight: aggressive ? 0.6 : 2 });
      options.push({ k: 'topspin', weight: aggressive ? 2 : 0.8 });
    } else if (speed > 7) {
      options.push({ k: 'block', weight: aggressive ? 0.8 : 2 });
      options.push({ k: 'topspin', weight: aggressive ? 2 : 1 });
    } else {
      options.push({ k: 'topspin', weight: 2 });
      options.push({ k: 'flat', weight: 0.6 });
      options.push({ k: 'sidespin', weight: 0.4 });
    }
    // Prefere o que tem dado certo contra esta pessoa.
    for (const o of options) o.weight *= 0.5 + this.model.aiShotSuccess(o.k);
    return pick(options, this.rng);
  }

  /** Zona-alvo no lado do jogador: puxa para onde ele mais erra. */
  private chooseZone(): Zone {
    const explore = this.rng() < 0.25;
    if (explore) return ZONES[Math.floor(this.rng() * ZONES.length)];
    const weights = ZONES.map((z) => ({ k: z, weight: Math.pow(this.model.errorRate('zones', z), 1.5) + 0.02 }));
    return pick(weights, this.rng);
  }

  zoneToPoint(z: Zone, handedness: 'destro' | 'canhoto' = 'destro', serve = false): THREE.Vector3 {
    // Jogador destro no lado near olhando para -Z: o forehand dele fica em +X.
    const fhX = handedness === 'destro' ? 0.5 : -0.5;
    const x = z.startsWith('fh') ? fhX : z.startsWith('bh') ? -fhX : 0;
    const short = this.reachLimited ? (serve ? REACH_SERVE_SHORT_Z : REACH_SHORT_Z) : 0.45;
    const zz = z.endsWith('curta') ? short : 1.08;
    return new THREE.Vector3(x, GEOM.TOP, zz);
  }

  private makePlan(s: { t: number; p: THREE.Vector3; v: THREE.Vector3 }, t0: number, kind: SpinKind, side: 'forehand' | 'backhand', miss: boolean): StrokePlan {
    const zone = this.chooseZone();
    const aim = this.zoneToPoint(zone, this.handedness);
    const prec = this.profile.precision / this.skill;
    aim.x += this.gauss() * prec;
    aim.z += this.gauss() * prec;
    // Erros não forçados: às vezes mira na linha ou passa dela.
    if (this.rng() < this.profile.errorRate / this.skill) aim.z += 0.35 + this.rng() * 0.3;
    aim.x = THREE.MathUtils.clamp(aim.x, -0.85, 0.85);
    if (this.reachLimited) aim.z = Math.max(aim.z, REACH_MIN_Z);
    const speedBase: Record<SpinKind, number> = { topspin: 11, smash: 17, backspin: 6.5, flat: 9, sidespin: 8.5, block: 7.5 };
    const speed = speedBase[kind] * this.profile.shotSpeed * this.skill;
    const spin = spinFor(kind, 1, 0.7 + 0.3 * this.skill);
    const sol = miss ? null : this.solver.solve({ from: s.p, target: aim, spin, speed, netClearance: kind === 'smash' ? 0.05 : 0.025 });
    const tContact = t0 + s.t;
    const plan: StrokePlan = {
      kind,
      spinKind: kind,
      side,
      tStart: tContact - 0.42,
      tContact,
      tEnd: tContact + 0.45,
      contact: s.p.clone(),
      outVelocity: sol ? sol.velocity : new THREE.Vector3(0, 0, 4),
      outSpin: spin,
      zone,
      aim,
      miss: miss || !sol,
      done: false,
    };
    this.lastShot = { kind, spinKind: kind, zone };
    return plan;
  }

  /**
   * Saque da IA: lança a bola pelo menos 16 cm para cima (regra 2.6.2), atrás
   * da linha de fundo, e bate na descida, com o primeiro quique do próprio lado
   * e o segundo do lado do adversário.
   */
  planServe(now: number): { toss: { p: THREE.Vector3; v: THREE.Vector3; t: number }; plan: StrokePlan } {
    // Para sacar, o jogador chega perto da mesa e lança à frente do corpo, um
    // pouco à esquerda do centro (mão livre), atrás da linha de fundo.
    this.rootZ = this.targetZ = -1.95;
    const tossP = new THREE.Vector3(THREE.MathUtils.clamp(this.rootX + 0.06, -0.6, 0.6), 0.98, -1.55);
    const tossV = new THREE.Vector3(0, 2.7, 0);
    const tossT = now + 0.9;
    // Tempo até a bola descer até 1,08 m, simulado com a mesma física (arrasto incluso).
    const contactY = 1.08;
    const pred = this.predictor.run({ p: tossP, v: tossV, w: new THREE.Vector3() }, 1.2, 1);
    const down = pred.samples.find((s) => s.v.y < 0 && s.p.y <= contactY);
    const fallT = down ? down.t : 0.6;
    const tContact = tossT + fallT;
    const contact = down ? down.p.clone() : new THREE.Vector3(tossP.x, contactY, tossP.z);
    const kinds: SpinKind[] = ['backspin', 'sidespin', 'topspin'];
    const kind = kinds[Math.floor(this.rng() * kinds.length)];
    const zone = this.chooseZone();
    const target2 = this.zoneToPoint(zone, this.handedness, true);
    const spin = spinFor(kind, 1, 0.8);
    const sol = this.solveServe(contact, target2, spin);
    const plan: StrokePlan = {
      kind: 'serve',
      spinKind: kind,
      side: 'forehand',
      tStart: tContact - 0.4,
      tContact,
      tEnd: tContact + 0.4,
      contact,
      outVelocity: sol ?? new THREE.Vector3(0, -0.5, 3.5),
      outSpin: spin,
      zone,
      aim: target2,
      miss: !sol,
      done: false,
    };
    this.targetX = this.rootX;
    this.plan = plan;
    this.lastShot = { kind: 'serve', spinKind: kind, zone };
    this.trajectory = new StrokeTrajectory(plan, this.paddlePoseAt(now), now, this.rootX, this.rootZ, 1);
    return { toss: { p: tossP, v: tossV, t: tossT }, plan };
  }

  /** Procura o primeiro quique do lado da IA que leva o segundo quique ao alvo. */
  solveServe(from: THREE.Vector3, target2: THREE.Vector3, spin: THREE.Vector3): THREE.Vector3 | null {
    let best: { v: THREE.Vector3; err: number } | null = null;
    for (const z1 of [-0.95, -0.75, -0.55, -0.4]) {
      for (const speed of [4.2, 5.2, 6.4, 7.6]) {
        const b1 = new THREE.Vector3(from.x + (target2.x - from.x) * 0.3, GEOM.TOP, z1);
        const sol = this.solver.solve({ from, target: b1, spin, speed, netClearance: -10 });
        if (!sol) continue;
        const pred = this.predictor.run({ p: from, v: sol.velocity, w: spin }, 2, 2, 2);
        const tableEv = pred.events.filter((e) => e.type === 'table');
        if (pred.events.some((e) => e.type === 'net')) continue;
        if (tableEv.length < 2 || tableEv[0].type !== 'table' || tableEv[0].side !== 'far') continue;
        const second = tableEv[1];
        if (second.type !== 'table' || second.side !== 'near') continue;
        const err = Math.hypot(second.point.x - target2.x, second.point.z - target2.z);
        if (!best || err < best.err) best = { v: sol.velocity, err };
      }
    }
    return best ? best.v : null;
  }
}

function pick<T>(opts: { k: T; weight: number }[], rng: () => number): T {
  const total = opts.reduce((a, o) => a + o.weight, 0);
  let r = rng() * total;
  for (const o of opts) {
    r -= o.weight;
    if (r <= 0) return o.k;
  }
  return opts[opts.length - 1].k;
}

export function mulberry32(seed: number): () => number {
  let a = seed >>> 0;
  return () => {
    a |= 0;
    a = (a + 0x6d2b79f5) | 0;
    let t = Math.imul(a ^ (a >>> 15), 1 | a);
    t = (t + Math.imul(t ^ (t >>> 7), 61 | t)) ^ t;
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}
