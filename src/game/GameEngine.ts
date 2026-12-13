import * as THREE from 'three';
import { EventBus } from '../core/EventBus';
import { createPaddleBody, PhysicsEngine, type BallState, type PaddleBody, type PhysicsEvent } from '../physics/PhysicsEngine';
import { Predictor } from '../ai/Predictor';
import { ShotSolver, spinFor } from '../ai/ShotSolver';
import type { PlayerModel, SpinKind, Zone } from '../ai/PlayerModel';
import { MatchScore } from './MatchScore';
import { other, Referee, type Player, type RallyOutcome, type RefereeSnapshot } from './Referee';
import { assistReturn } from './Assist';
import type { DriverContext, GameEvents, GameState, PaddleDriver, ScoreSnapshot, ScriptedHit, StrokeLabel } from './types';
import { FIXED_DT } from '../core/constants';

export type GameMode = 'match' | 'rally' | 'machine' | 'serve-practice';

export interface MachineConfig {
  spin: SpinKind | 'aleatorio';
  speed: 'lenta' | 'media' | 'rapida';
  placement: 'forehand' | 'meio' | 'backhand' | 'aleatorio';
}

export interface GameOptions {
  mode: GameMode;
  bestOf: number;
  pointsPerGame: number;
  firstServer: Player;
  machine?: MachineConfig;
  /** Lado do forehand do jogador near (para a máquina de bolas). */
  handedness?: 'destro' | 'canhoto';
}

/** Lado parado (treino de saque): não bate na bola. */
export class IdleDriver implements PaddleDriver {
  readonly kind = 'bot' as const;
  assist = 0;
  constructor(private readonly side: Player = 'far') {}
  step(body: PaddleBody): null {
    body.enabled = false;
    return null;
  }
  renderPose(): null {
    return null;
  }
  takeTossRequest(): null {
    return null;
  }
  holdPosition(): THREE.Vector3 {
    return new THREE.Vector3(0, 1, this.side === 'far' ? -1.6 : 1.6);
  }
}

/** Partida online: quem recebe a bola decide o resultado; o outro lado espera a decisão. */
export interface OnlineHooks {
  /** Um resultado decidido aqui (e já aplicado): mandar para o outro lado. */
  onDecided(outcome: RallyOutcome, pointNo: number): void;
}

export interface RemoteHitInfo {
  kind: StrokeLabel | null;
  spinKind: SpinKind | null;
  face: 'red' | 'black';
  /** Toque programado (mouse/robô) do outro lado; false = rastreado pela câmera. */
  scripted: boolean;
  assist: number;
}

interface JudgeEntry {
  time: number;
  ref: RefereeSnapshot;
  lastHit: { side: Player; time: number; serve: boolean } | null;
  rallyHits: number;
  state: GameState;
}

/** Histórico curto da bola (para julgar o toque remoto no instante certo). */
class BallHistory {
  private readonly data: Float64Array;
  private head = 0;
  private count = 0;
  constructor(private readonly size: number) {
    this.data = new Float64Array(size * 10);
  }
  push(t: number, b: BallState): void {
    const o = this.head * 10;
    const d = this.data;
    d[o] = t;
    d[o + 1] = b.p.x; d[o + 2] = b.p.y; d[o + 3] = b.p.z;
    d[o + 4] = b.v.x; d[o + 5] = b.v.y; d[o + 6] = b.v.z;
    d[o + 7] = b.w.x; d[o + 8] = b.w.y; d[o + 9] = b.w.z;
    this.head = (this.head + 1) % this.size;
    this.count = Math.min(this.size, this.count + 1);
  }
  /** Último estado com tempo <= t. */
  at(t: number): BallState | null {
    const d = this.data;
    for (let k = 1; k <= this.count; k++) {
      const i = (this.head - k + this.size) % this.size;
      const o = i * 10;
      if (d[o] <= t + 1e-9) {
        return { p: new THREE.Vector3(d[o + 1], d[o + 2], d[o + 3]), v: new THREE.Vector3(d[o + 4], d[o + 5], d[o + 6]), w: new THREE.Vector3(d[o + 7], d[o + 8], d[o + 9]) };
      }
    }
    return null;
  }
  clear(): void {
    this.count = 0;
  }
}

/** Quanto o jogo pode voltar no tempo para aplicar um toque remoto (s). */
export const MAX_REWIND = 0.5;
/** Sem a decisão do outro lado depois disso, o resultado local vale (e é avisado). */
const HOLD_TIMEOUT = 5;

const POINT_PAUSE = 1.7;
const GAME_PAUSE = 2.8;
const LET_PAUSE = 1.2;
const STALL_TIMEOUT = 8;

/**
 * Fluxo da partida: saque, rally, ponto, game e partida, a partir da física
 * (passo fixo) e do juiz. Os dois lados são "drivers" (câmera, mouse, IA,
 * rede ou robô de teste), então o mesmo motor serve para jogar contra a IA,
 * treinar, testar IA contra IA e hospedar partidas online.
 */
export class GameEngine {
  readonly bus = new EventBus<GameEvents>();
  readonly physics = new PhysicsEngine();
  readonly predictor = new Predictor();
  readonly solver = new ShotSolver();
  readonly referee: Referee;
  score: MatchScore;
  readonly bodies: Record<Player, PaddleBody> = { near: createPaddleBody('near'), far: createPaddleBody('far') };
  state: GameState = 'idle';
  paused = false;
  options: GameOptions;
  playerModel: PlayerModel | null = null;
  private stateUntil = 0;
  private lastEventTime = 0;
  private lastHit: { side: Player; time: number; serve: boolean } | null = null;
  private lastAiShot: { zone: Zone; spinKind: SpinKind; kind: string } | null = null;
  private machineRng = Math.random;
  private servingSide: Player = 'near';
  private afterPause: (() => void) | null = null;
  training = { returns: 0, inTable: 0, total: 0, last: '' };
  rallyHits = 0;
  pointsPlayed = 0;
  /** Partida online (null fora dela). */
  online: OnlineHooks | null = null;
  /** Resultado local esperando a decisão do outro lado (online). */
  held: { outcome: RallyOutcome; time: number } | null = null;
  private judgeLog: JudgeEntry[] = [];
  private readonly history = new BallHistory(200);

  constructor(public drivers: Record<Player, PaddleDriver>, options: GameOptions) {
    this.options = options;
    this.referee = new Referee((ball) => this.predictor.landing(ball));
    this.score = new MatchScore({ bestOf: options.bestOf, pointsPerGame: options.pointsPerGame, firstServer: options.firstServer });
    this.physics.paddles.push(this.bodies.near, this.bodies.far);
  }

  get time(): number {
    return this.physics.time;
  }

  get ball(): BallState {
    return this.physics.ball;
  }

  /** A bola está parada na mão de quem saca (antes do lançamento)? */
  get ballHeld(): boolean {
    return this.state === 'serve-wait';
  }

  get server(): Player {
    return this.servingSide;
  }

  snapshot(): ScoreSnapshot {
    return {
      points: { ...this.score.points },
      games: { ...this.score.games },
      server: this.score.server,
      gameNumber: this.score.gameNumber,
      bestOf: this.score.cfg.bestOf,
    };
  }

  private setState(s: GameState): void {
    this.state = s;
    this.bus.emit('game:state', { state: s });
  }

  start(): void {
    this.score = new MatchScore({ bestOf: this.options.bestOf, pointsPerGame: this.options.pointsPerGame, firstServer: this.options.firstServer });
    this.training = { returns: 0, inTable: 0, total: 0, last: '' };
    this.pointsPlayed = 0;
    this.beginPoint();
  }

  private beginPoint(): void {
    const mode = this.options.mode;
    this.servingSide = mode === 'serve-practice' ? 'near' : mode === 'machine' ? 'far' : this.score.server;
    this.lastHit = null;
    this.rallyHits = 0;
    this.lastEventTime = this.time;
    this.physics.active = false;
    this.held = null;
    this.judgeLog.length = 0;
    this.history.clear();
    for (const side of ['near', 'far'] as const) this.drivers[side].onPointStart?.(this.servingSide, this.time);
    this.bus.emit('game:pointStart', { server: this.servingSide, score: this.snapshot() });
    if (mode === 'machine') {
      this.launchMachineBall();
      return;
    }
    this.referee.startRally(this.servingSide);
    const hold = this.drivers[this.servingSide].holdPosition(this.time);
    this.physics.reset(hold);
    this.physics.active = false;
    this.setState('serve-wait');
  }

  /** Máquina de bolas: lança do fundo do lado far, com efeito, força e colocação escolhidos. */
  private launchMachineBall(): void {
    const cfg = this.options.machine ?? { spin: 'topspin', speed: 'media', placement: 'aleatorio' };
    const kinds: SpinKind[] = ['topspin', 'backspin', 'flat', 'sidespin'];
    const kind = cfg.spin === 'aleatorio' ? kinds[Math.floor(this.machineRng() * kinds.length)] : cfg.spin;
    const fh = (this.options.handedness ?? 'destro') === 'destro' ? 1 : -1;
    const places = { forehand: 0.45 * fh, meio: 0, backhand: -0.45 * fh };
    const placement = cfg.placement === 'aleatorio' ? (['forehand', 'meio', 'backhand'] as const)[Math.floor(this.machineRng() * 3)] : cfg.placement;
    const target = new THREE.Vector3(places[placement] + (this.machineRng() - 0.5) * 0.12, 0.76, 0.85 + (this.machineRng() - 0.5) * 0.3);
    const speed = { lenta: 6, media: 8.5, rapida: 11.5 }[cfg.speed];
    const from = new THREE.Vector3((this.machineRng() - 0.5) * 0.3, 1.0, -1.65);
    const spin = spinFor(kind, 1, 0.9);
    const sol = this.solver.solve({ from, target, spin, speed, netClearance: 0.04 });
    const v = sol ? sol.velocity : new THREE.Vector3(0, 1.2, 6);
    this.referee.startFromShot('far');
    this.physics.reset(from, v, spin);
    this.lastHit = { side: 'far', time: this.time, serve: false };
    this.lastAiShot = null;
    this.drivers.near.onOpponentHit?.(this.physics.cloneBall(), this.time, false);
    this.training.total++;
    this.setState('rally');
  }

  private ctx(side: Player): DriverContext {
    const st = this.state;
    const inPlay = st === 'toss' || st === 'rally';
    return {
      ball: this.physics.ball,
      ballInPlay: inPlay,
      state: st,
      serving: st === 'toss' && this.servingSide === side,
      receiving: inPlay && (this.lastHit ? this.lastHit.side !== side : this.servingSide !== side),
      time: this.time,
      opponentHitTime: this.lastHit && this.lastHit.side !== side ? this.lastHit.time : -1,
      opponentHitWasServe: !!(this.lastHit && this.lastHit.side !== side && this.lastHit.serve),
    };
  }

  /** Um passo fixo da simulação. */
  step(dt: number): void {
    if (this.paused || this.state === 'idle') return;
    const t = this.time;
    if (this.state === 'serve-wait') {
      const srv = this.servingSide;
      for (const side of ['near', 'far'] as const) this.drivers[side].step(this.bodies[side], this.ctx(side), dt);
      const hold = this.drivers[srv].holdPosition(t);
      this.physics.ball.p.copy(hold);
      this.physics.prevP.copy(hold);
      const toss = this.drivers[srv].takeTossRequest(this.ctx(srv));
      this.physics.step(dt);
      if (toss) {
        this.physics.reset(hold, toss, new THREE.Vector3());
        this.lastEventTime = this.time;
        this.setState('toss');
        this.bus.emit('game:toss', { side: srv, time: this.time });
      }
      return;
    }
    if (this.state === 'toss' || this.state === 'rally' || this.state === 'point' || this.state === 'game-over') {
      const before = this.physics.cloneBall();
      const live = this.state === 'toss' || this.state === 'rally';
      for (const side of ['near', 'far'] as const) {
        const hit = this.drivers[side].step(this.bodies[side], this.ctx(side), dt);
        if (hit && live) this.applyScripted(side, hit, before);
      }
      // Toque físico só para a raquete rastreada pela câmera (a do outro lado online chega pela rede).
      for (const side of ['near', 'far'] as const) this.bodies[side].enabled = live && this.drivers[side].kind === 'camera';
      this.physicsStep(dt);
      if (live && this.time - this.lastEventTime > STALL_TIMEOUT) this.endPoint({ kind: 'let', reason: 'Bola parada' });
      if (this.held && this.time - this.held.time > HOLD_TIMEOUT) {
        // O outro lado não respondeu: vale o resultado local (e ele é avisado).
        const o = this.held.outcome;
        this.held = null;
        this.endPoint(o, false, true);
      }
    }
    if ((this.state === 'point' || this.state === 'game-over') && this.time >= this.stateUntil) {
      const next = this.afterPause;
      this.afterPause = null;
      next?.();
    }
  }

  /** Física de um passo e os eventos que ela gerou. */
  private physicsStep(dt: number): void {
    const preStep = this.physics.cloneBall();
    this.physics.step(dt);
    if (this.physics.ball.p.y < 0.025 && this.physics.ball.v.lengthSq() < 0.05) this.physics.active = false;
    for (const ev of [...this.physics.events]) this.handleEvent(ev, preStep, false);
    if (this.online) this.history.push(this.time, this.physics.ball);
  }

  /** Juiz, guardando o estado anterior (online) para poder voltar no tempo. */
  private judge(ev: PhysicsEvent, before: BallState): RallyOutcome | null {
    if (this.online) {
      this.judgeLog.push({ time: ev.time, ref: this.referee.snapshot(), lastHit: this.lastHit ? { ...this.lastHit } : null, rallyHits: this.rallyHits, state: this.state });
      if (this.judgeLog.length > 64) this.judgeLog.shift();
    }
    return this.referee.onEvent(ev, before);
  }

  private applyScripted(side: Player, hit: ScriptedHit, before: BallState): void {
    const ev: PhysicsEvent = {
      type: 'paddle',
      paddle: side,
      point: hit.point.clone(),
      relSpeed: hit.velocity.clone().sub(this.physics.ball.v).length(),
      face: hit.face,
      time: this.time,
    };
    const wasToss = this.state === 'toss' && this.servingSide === side;
    const scripted = !hit.tracked;
    const assist = hit.tracked ? (hit.assist ?? 0) : 0;
    if (wasToss && this.physics.ball.v.y > 0.05) {
      this.emitHit(side, hit, scripted, assist, ev);
      this.endPoint({ kind: 'point', winner: other(side), reason: 'Saque: a bola precisa ser batida na descida' });
      return;
    }
    this.physics.ball.v.copy(hit.velocity);
    this.physics.ball.w.copy(hit.spin);
    this.physics.active = true;
    if (side === 'far' && hit.zone) this.lastAiShot = { zone: hit.zone, spinKind: hit.spinKind, kind: hit.kind };
    this.emitHit(side, hit, scripted, assist, ev);
    this.afterHit(side, wasToss, before, ev);
  }

  private emitHit(side: Player, hit: ScriptedHit | null, scripted: boolean, assist: number, ev: Extract<PhysicsEvent, { type: 'paddle' }>): void {
    const b = this.physics.ball;
    this.bus.emit('game:hit', {
      side,
      kind: hit ? hit.kind : null,
      spinKind: hit ? hit.spinKind : null,
      speed: b.v.length(),
      spin: b.w.length(),
      point: ev.point.clone(),
      face: ev.face,
      scripted,
      assist,
      time: this.time,
      serve: this.state === 'toss' && this.servingSide === side,
      outVelocity: b.v.clone(),
      outSpin: b.w.clone(),
    });
  }

  private afterHit(side: Player, wasToss: boolean, before: BallState, ev: PhysicsEvent): void {
    this.lastEventTime = this.time;
    const outcome = this.judge(ev, before);
    if (wasToss && !outcome) this.setState('rally');
    if (outcome) {
      this.endPoint(outcome);
      return;
    }
    this.rallyHits++;
    this.lastHit = { side, time: this.time, serve: wasToss };
    if (side === 'near' && this.lastAiShot && this.playerModel) {
      this.playerModel.recordPlayerResponse(this.lastAiShot.zone, this.lastAiShot.spinKind, false);
    }
    this.drivers[other(side)].onOpponentHit?.(this.physics.cloneBall(), this.time, wasToss);
  }

  private handleEvent(ev: PhysicsEvent, before: BallState, scripted: boolean): void {
    if (ev.type === 'table') this.bus.emit('game:bounce', { side: ev.side, point: ev.point, speed: ev.speed, time: ev.time });
    else if (ev.type === 'net') this.bus.emit('game:net', { point: ev.point, cord: ev.cord, speed: ev.speed, time: ev.time });
    else if (ev.type === 'floor') this.bus.emit('game:floor', { point: ev.point, speed: ev.speed, time: ev.time });
    const live = this.state === 'toss' || this.state === 'rally';
    if (!live) return;
    this.lastEventTime = this.time;
    if (ev.type === 'paddle' && !scripted) {
      const side = ev.paddle as Player;
      const wasToss = this.state === 'toss' && this.servingSide === side;
      if (wasToss && before.v.y > 0.05) {
        this.emitHit(side, null, false, 0, ev);
        this.endPoint({ kind: 'point', winner: other(side), reason: 'Saque: a bola precisa ser batida na descida' });
        return;
      }
      const amount = this.drivers[side].assist;
      if (amount > 0) {
        const v = assistReturn(this.physics.ball, side, amount, wasToss, this.predictor, this.solver);
        if (v) this.physics.ball.v.copy(v);
      }
      this.emitHit(side, null, false, amount, ev);
      this.afterHit(side, wasToss, before, ev);
      return;
    }
    if (ev.type === 'table' && ev.side === 'far' && this.lastHit?.side === 'near' && this.playerModel) {
      this.playerModel.recordReturnSide(-ev.point.x);
    }
    if (ev.type === 'table' && this.options.mode === 'machine' && this.lastHit?.side === 'near' && ev.side === 'far') {
      this.training.inTable++;
    }
    const outcome = this.judge(ev, before);
    if (outcome) this.endPoint(outcome);
  }

  /** Online: quem decide agora é quem recebe a bola (ou quem saca, antes do primeiro toque). */
  private decidesHere(): boolean {
    const auth = this.lastHit ? other(this.lastHit.side) : this.servingSide;
    return auth === 'near';
  }

  private endPoint(outcome: RallyOutcome, remote = false, forceLocal = false): void {
    if (this.online && !remote && !forceLocal && !this.decidesHere()) {
      if (!this.held) this.held = { outcome, time: this.time };
      return;
    }
    this.held = null;
    this.judgeLog.length = 0;
    this.pointsPlayed++;
    if (this.online && !remote) this.online.onDecided(outcome, this.pointsPlayed);
    if (outcome.kind === 'let') {
      this.bus.emit('game:let', { reason: outcome.reason });
      this.pause(LET_PAUSE, 'point', () => this.beginPoint());
      return;
    }
    const mode = this.options.mode;
    const winner = outcome.winner;
    this.learn(winner);
    if (mode === 'machine' || mode === 'serve-practice') {
      if (mode === 'machine' && this.lastHit?.side === 'near') this.training.returns++;
      if (mode === 'serve-practice') {
        this.training.total++;
        if (winner === 'near') this.training.inTable++;
      }
      this.training.last = outcome.reason;
      this.bus.emit('game:training', { ...this.training });
      this.bus.emit('game:point', { winner, reason: outcome.reason, score: this.snapshot(), rallyHits: this.rallyHits, time: this.time });
      this.pause(mode === 'machine' ? 1.0 : 1.4, 'point', () => this.beginPoint());
      return;
    }
    if (mode === 'rally') {
      this.bus.emit('game:point', { winner, reason: outcome.reason, score: this.snapshot(), rallyHits: this.rallyHits, time: this.time });
      // Sem placar: o saque alterna a cada ponto.
      this.score.gameFirstServer = other(this.score.gameFirstServer);
      this.pause(POINT_PAUSE, 'point', () => this.beginPoint());
      return;
    }
    const res = this.score.award(winner);
    this.bus.emit('game:point', { winner, reason: outcome.reason, score: this.snapshot(), rallyHits: this.rallyHits, time: this.time });
    if (res === 'match') {
      this.playerModel?.save();
      this.pause(POINT_PAUSE, 'point', () => {
        this.setState('match-over');
        this.bus.emit('game:match', { winner, score: this.snapshot(), history: [...this.score.history] });
      });
      return;
    }
    if (res === 'game') {
      const last = this.score.history[this.score.history.length - 1];
      const snap = this.snapshot();
      this.pause(POINT_PAUSE, 'point', () => {
        this.bus.emit('game:game', { winner, score: { ...snap, points: { near: last.near, far: last.far } } });
        this.pause(GAME_PAUSE, 'game-over', () => this.beginPoint());
      });
      return;
    }
    this.pause(POINT_PAUSE, 'point', () => this.beginPoint());
  }

  /** O que a IA aprende com o ponto (só quando o lado far é a IA). */
  private learn(winner: Player): void {
    const pm = this.playerModel;
    const shot = this.lastAiShot;
    if (!pm || !shot) return;
    if (this.lastHit?.side === 'far') {
      // O último toque foi da IA: ou o jogador não devolveu, ou a IA errou.
      if (winner === 'far') pm.recordPlayerResponse(shot.zone, shot.spinKind, true);
      pm.recordAiShot(shot.kind, winner === 'far');
    } else if (winner === 'near') {
      pm.recordAiShot(shot.kind, false);
    }
    this.lastAiShot = null;
  }

  private pause(seconds: number, state: GameState, then: () => void): void {
    this.stateUntil = this.time + seconds;
    this.afterPause = then;
    this.setState(state);
  }

  // ---------------------------------------------------------------- online

  private get inPause(): boolean {
    return (this.state === 'point' || this.state === 'game-over') && !!this.afterPause;
  }

  /** O outro lado já começou o próximo ponto: termina a pausa daqui na hora. */
  private skipPause(): void {
    for (let i = 0; i < 3 && this.inPause; i++) {
      const next = this.afterPause;
      this.afterPause = null;
      next?.();
    }
  }

  /** Desfaz o que o juiz viu depois de `t0` (o toque remoto aconteceu antes). */
  private rewindTo(t0: number): void {
    const i = this.judgeLog.findIndex((j) => j.time > t0);
    if (i >= 0) {
      const j = this.judgeLog[i];
      this.referee.restore(j.ref);
      this.lastHit = j.lastHit ? { ...j.lastHit } : null;
      this.rallyHits = j.rallyHits;
      if (j.state !== this.state && (j.state === 'toss' || j.state === 'rally')) this.setState(j.state);
      this.judgeLog.length = i;
    }
    this.held = null;
  }

  /** Refaz a física de agora há pouco até `until`, sem raquetes (só bola, mesa, rede e juiz). */
  private replay(until: number): void {
    const n = Math.max(0, Math.round((until - this.time) / FIXED_DT));
    this.bodies.near.enabled = false;
    this.bodies.far.enabled = false;
    for (let i = 0; i < n; i++) this.physicsStep(FIXED_DT);
    this.physics.time = until;
  }

  /** Lançamento do saque do outro lado, no instante em que aconteceu lá. */
  applyRemoteToss(side: Player, pointNo: number, tToss: number, p: THREE.Vector3, v: THREE.Vector3): boolean {
    if (pointNo === this.pointsPlayed + 1 && this.inPause) this.skipPause();
    if (pointNo !== this.pointsPlayed + 1 || this.state !== 'serve-wait' || this.servingSide !== side) return false;
    const now = this.time;
    const t0 = THREE.MathUtils.clamp(tToss, now - MAX_REWIND, now);
    this.physics.reset(p, v, new THREE.Vector3());
    this.physics.time = t0;
    this.lastEventTime = t0;
    this.setState('toss');
    this.bus.emit('game:toss', { side, time: t0 });
    this.replay(now);
    return true;
  }

  /**
   * Toque do outro lado: volta ao instante do toque, aplica o estado da bola
   * que ele mediu, julga e refaz a física até agora.
   */
  applyRemoteHit(side: Player, pointNo: number, tHit: number, st: BallState, info: RemoteHitInfo): boolean {
    if (pointNo === this.pointsPlayed + 1 && this.inPause) this.skipPause();
    if (pointNo !== this.pointsPlayed + 1) return false;
    if (this.state === 'serve-wait' && this.servingSide === side) {
      // O lançamento não chegou (ou chegou depois): começa daqui.
      this.physics.reset(st.p, new THREE.Vector3(0, -0.5, 0), new THREE.Vector3());
      this.setState('toss');
      this.bus.emit('game:toss', { side, time: this.time });
    }
    if (this.state !== 'toss' && this.state !== 'rally') return false;
    const now = this.time;
    const t0 = THREE.MathUtils.clamp(tHit, now - MAX_REWIND, now);
    this.rewindTo(t0);
    const incoming = this.history.at(t0) ?? { p: st.p.clone(), v: new THREE.Vector3(0, -0.5, 0), w: new THREE.Vector3() };
    const wasToss = this.state === 'toss' && this.servingSide === side;
    const b = this.physics.ball;
    b.p.copy(st.p);
    b.v.copy(st.v);
    b.w.copy(st.w);
    this.physics.prevP.copy(st.p);
    this.physics.active = true;
    this.physics.time = t0;
    const ev: PhysicsEvent = { type: 'paddle', paddle: side, point: st.p.clone(), relSpeed: st.v.clone().sub(incoming.v).length(), face: info.face, time: t0 };
    const pseudo: ScriptedHit = { velocity: st.v.clone(), spin: st.w.clone(), point: st.p.clone(), face: info.face, kind: info.kind ?? 'flat', spinKind: info.spinKind ?? 'flat', offCenter: 0 };
    this.emitHit(side, info.kind ? pseudo : null, info.scripted, info.assist, ev);
    if (wasToss && incoming.v.y > 0.05) {
      this.endPoint({ kind: 'point', winner: other(side), reason: 'Saque: a bola precisa ser batida na descida' });
    } else {
      this.afterHit(side, wasToss, incoming, ev);
    }
    this.replay(now);
    return true;
  }

  /** Resultado decidido pelo outro lado. */
  applyRemotePoint(pointNo: number, outcome: RallyOutcome): boolean {
    if (pointNo !== this.pointsPlayed + 1) return false;
    this.held = null;
    this.endPoint(outcome, true);
    return true;
  }


  /** Para a partida (sair para o menu). */
  stop(): void {
    this.afterPause = null;
    this.physics.active = false;
    this.setState('idle');
  }
}
