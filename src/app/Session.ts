import * as THREE from 'three';
import { GameEngine, IdleDriver, type GameMode, type MachineConfig } from '../game/GameEngine';
import { AIDriver } from '../game/drivers/AIDriver';
import { MouseDriver } from '../game/drivers/MouseDriver';
import { AIEngine, type Difficulty } from '../ai/AIEngine';
import type { PlayerModel } from '../ai/PlayerModel';
import { readyPose } from '../ai/StrokeAnimator';
import type { PaddleDriver } from '../game/types';
import type { Player } from '../game/Referee';
import { PerformanceAnalyzer } from '../analysis/PerformanceAnalyzer';
import { newMatchId, type MatchKind, type MatchRecord } from '../analysis/History';
import type { RenderingEngine } from '../rendering/RenderingEngine';
import type { AudioEngine } from '../audio/AudioEngine';
import { Hud } from '../ui/Hud';
import { DIFF_LABEL } from '../ui/screens';
import { ASSIST_AMOUNT, type AssistLevel, type ControlMode, type Settings } from './Settings';
import { FIXED_DT } from '../core/constants';
import { RemoteDriver } from '../game/drivers/RemoteDriver';
import { OnlineSync } from '../net/OnlineSync';
import type { Room, StartInfo } from '../net/Room';

export interface SessionConfig {
  kind: MatchKind;
  control: ControlMode;
  difficulty: Difficulty;
  bestOf: number;
  firstServer: Player;
  machine?: MachineConfig;
  assist: AssistLevel;
}

/** Driver local extra que o modo câmera fornece (rastreamento real). */
export interface LocalDriverFactory {
  (game: GameEngine): PaddleDriver & {
    headOffset?(): { x: number; y: number } | null;
    trackingTick?(session: Session, dt: number): void;
    dispose?(): void;
  };
}

const ASSIST_LABEL: Record<AssistLevel, string> = { nenhuma: 'nenhuma', leve: 'leve', media: 'média', alta: 'alta' };

const MODE_OF: Record<MatchKind, GameMode> = { ia: 'match', online: 'match', maquina: 'machine', saque: 'serve-practice', rally: 'rally' };

/**
 * Uma partida ou treino em andamento: motor de jogo, os dois lados, o
 * analisador de desempenho, o HUD e a ponte com a cena e o som.
 */
export class Session {
  readonly game: GameEngine;
  readonly near: ReturnType<LocalDriverFactory> | MouseDriver;
  readonly far: PaddleDriver;
  readonly analyzer: PerformanceAnalyzer;
  readonly hud: Hud;
  private tossTime = -10;
  private pointer = new THREE.Vector2(0.3, -0.35);
  private raycaster = new THREE.Raycaster();
  private startedAt = performance.now();
  private finished = false;
  private unsub: (() => void)[] = [];
  private keyHandler: (e: KeyboardEvent) => void;
  private pointerMove: (e: PointerEvent) => void;
  private pointerDown: (e: PointerEvent) => void;
  paused = false;
  /** Partida online (sincronia com o outro jogador). */
  readonly online: OnlineSync | null = null;
  private readonly room: Room | null = null;
  private netTimer = 0;
  private lostFor = 0;
  private aborted = false;

  constructor(
    readonly cfg: SessionConfig,
    private readonly rendering: RenderingEngine,
    private readonly audio: AudioEngine,
    private readonly settings: Settings,
    playerModel: PlayerModel,
    private readonly canvas: HTMLCanvasElement,
    private readonly events: { onFinish: (rec: MatchRecord) => void; onPause: () => void; onAbort?: (reason: string) => void },
    cameraFactory: LocalDriverFactory | null,
    online: { room: Room; info: StartInfo } | null = null,
  ) {
    const mode = MODE_OF[cfg.kind];
    // Lado far: IA, máquina (sem raquete), parceiro parado ou o outro jogador (online).
    let far: PaddleDriver;
    if (online) far = new RemoteDriver();
    else if (mode === 'machine' || mode === 'serve-practice') far = new IdleDriver('far');
    else {
      const ai = new AIEngine(cfg.difficulty, playerModel, (Date.now() & 0xffff) + 17);
      far = new AIDriver(ai, 'far');
    }
    this.far = far;
    // O motor é criado com um driver provisório e recebe o lado near logo abaixo.
    const placeholder = new IdleDriver('near');
    this.game = new GameEngine({ near: placeholder, far }, { mode, bestOf: cfg.bestOf, pointsPerGame: 11, firstServer: cfg.firstServer, machine: cfg.machine, handedness: settings.handedness });
    if (cfg.kind === 'ia') this.game.playerModel = playerModel;
    if (cfg.control === 'camera' && cameraFactory) {
      this.near = cameraFactory(this.game);
      this.near.assist = ASSIST_AMOUNT[cfg.assist];
    } else {
      const m = new MouseDriver(this.game.predictor, this.game.solver, settings.handedness, Date.now() & 0xffff);
      this.near = m;
    }
    this.game.drivers.near = this.near;
    // A raquete da câmera para antes da linha de fundo: a IA não manda bola que morre na mesa.
    if (far instanceof AIDriver && this.near.kind === 'camera') far.ai.reachLimited = true;
    this.analyzer = new PerformanceAnalyzer('near', cfg.control);
    this.analyzer.attach(this.game.bus);
    if (online && online.room.link) {
      this.room = online.room;
      this.online = new OnlineSync(this.game, far as RemoteDriver, this.near, online.room.link, online.room.myId, { role: online.room.role, match: online.info.match });
    }

    const peerName = this.room?.peer?.name ?? 'Adversário';
    const farName = online ? peerName : cfg.kind === 'ia' ? `IA ${DIFF_LABEL[cfg.difficulty]}` : cfg.kind === 'rally' ? 'Parceiro IA' : cfg.kind === 'maquina' ? 'Máquina' : 'Saques';
    const pill = online
      ? `Online · sala ${online.room.code} · Melhor de ${cfg.bestOf}`
      : cfg.kind === 'ia'
        ? `Contra a IA · ${DIFF_LABEL[cfg.difficulty]} · Melhor de ${cfg.bestOf}`
        : cfg.kind === 'maquina'
          ? 'Treino · Máquina de bolas'
          : cfg.kind === 'saque'
            ? 'Treino · Saque'
            : 'Treino · Rally livre';
    const assistLabel =
      this.near instanceof MouseDriver
        ? 'Mouse (assistido)'
        : this.near.kind === 'camera' && (this.near as { mode?: string }).mode === '2d'
          ? `Câmera 2D · direção assistida (${ASSIST_LABEL[cfg.assist]})`
          : ASSIST_AMOUNT[cfg.assist] > 0
            ? `Câmera · assistência ${ASSIST_LABEL[cfg.assist]}`
            : 'Câmera · sem assistência';
    this.hud = new Hud({ near: settings.playerName || 'Você', far: farName }, pill, assistLabel);
    this.hud.pauseBtn.addEventListener('click', () => this.events.onPause());
    this.wireGameEvents();

    this.keyHandler = (e) => {
      if (e.key === 'Escape') {
        e.preventDefault();
        this.events.onPause();
      } else if (e.key === ' ' && !this.paused) {
        const d = this.near as { requestToss?: () => void };
        if (d.requestToss) {
          e.preventDefault();
          d.requestToss();
        }
      } else if ((e.key === 'c' || e.key === 'C') && !this.paused && this.recenter()) {
        e.preventDefault();
      }
    };
    this.pointerMove = (e) => {
      const r = this.canvas.getBoundingClientRect();
      this.pointer.set(((e.clientX - r.left) / r.width) * 2 - 1, -((e.clientY - r.top) / r.height) * 2 + 1);
    };
    this.pointerDown = (e) => {
      this.audio.unlock();
      this.pointerMove(e);
      if (this.near instanceof MouseDriver && !this.paused) this.near.requestToss();
    };
    window.addEventListener('keydown', this.keyHandler);
    this.canvas.addEventListener('pointermove', this.pointerMove);
    this.canvas.addEventListener('pointerdown', this.pointerDown);
    this.canvas.style.cursor = this.near instanceof MouseDriver ? 'crosshair' : '';
  }

  private wireGameEvents(): void {
    const bus = this.game.bus;
    const isTraining = this.cfg.kind === 'maquina' || this.cfg.kind === 'saque';
    this.unsub.push(
      bus.on('game:pointStart', (e) => {
        if (!isTraining) this.hud.setScore(e.score, this.cfg.kind !== 'rally');
        this.updateServeHint(e.server);
      }),
      bus.on('game:toss', (e) => {
        this.tossTime = e.time;
        this.hud.setHint(null);
        this.audio.play('toss');
      }),
      bus.on('game:hit', (e) => {
        this.audio.paddle(Math.max(4, e.speed), e.point.x / 1.2);
        this.hud.setHint(null);
      }),
      bus.on('game:bounce', (e) => this.audio.table(e.speed, e.point.x / 1.2)),
      bus.on('game:net', (e) => this.audio.net(e.speed)),
      bus.on('game:floor', (e) => this.audio.floor(e.speed)),
      bus.on('game:let', (e) => this.hud.flash('Let', e.reason, 1200)),
      bus.on('game:point', (e) => {
        if (isTraining) return;
        const mine = e.winner === 'near';
        this.audio.play(mine ? 'point-win' : 'point-lose');
        const who = this.cfg.kind === 'ia' || this.cfg.kind === 'rally' ? 'da IA' : `de ${this.room?.peer?.name ?? 'adversário'}`;
        this.hud.flash(mine ? 'Ponto seu' : `Ponto ${who}`, e.reason);
        if (this.cfg.kind !== 'rally') this.hud.setScore(e.score);
      }),
      bus.on('game:training', (e) => {
        if (this.cfg.kind === 'maquina') this.hud.setTraining('Na mesa', e.inTable, e.total);
        else this.hud.setTraining('Saques válidos', e.inTable, e.total);
        this.hud.flash(e.last.includes('Saque') && this.cfg.kind === 'saque' ? 'Saque' : 'Bola', e.last, 1100);
      }),
      bus.on('game:game', (e) => {
        this.audio.play('game');
        const w = e.winner === 'near' ? 'Game seu' : 'Game do adversário';
        this.hud.flash(w, `${e.score.points.near} a ${e.score.points.far}`, 2400);
        this.hud.setScore(e.score);
      }),
      bus.on('game:match', (e) => {
        this.audio.play(e.winner === 'near' ? 'match-win' : 'match-lose');
        this.hud.flash(e.winner === 'near' ? 'Vitória' : 'Derrota', `${e.score.games.near} a ${e.score.games.far} em games`, 2600);
        if (!this.online) {
          window.setTimeout(() => this.finish('done'), 2200);
          return;
        }
        // Online: espera o placar do outro lado (até 5 s) para confirmar o resultado.
        const t0 = performance.now();
        const wait = () => {
          if (this.finished) return;
          if (this.online!.confirmed !== null || performance.now() - t0 > 5000) this.finish('done');
          else window.setTimeout(wait, 200);
        };
        window.setTimeout(wait, 2200);
      }),
    );
    if (isTraining) this.hud.setTraining(this.cfg.kind === 'maquina' ? 'Na mesa' : 'Saques válidos', 0, 0);
  }

  private updateServeHint(server: Player): void {
    if (server !== 'near' || this.cfg.kind === 'maquina') {
      this.hud.setHint(null);
      return;
    }
    this.audio.play('serve-ready');
    this.hud.setHint(this.near instanceof MouseDriver ? 'Seu saque: clique (ou espaço) para lançar a bola e bata na descida' : 'Seu saque: jogue a bola para cima com a mão livre (ou aperte espaço) e bata na descida');
  }

  /** Partida com câmera esperando o jogador segurar a raquete parada (centralizar). */
  private waitingReady = false;

  start(): void {
    this.rendering.setView('arena');
    this.rendering.ball.clearTrail();
    const d = this.near as { isReady?: () => boolean };
    // Online o outro jogador já está jogando: lá a centralização acontece sem esperar.
    if (!this.online && d.isReady && !d.isReady()) {
      this.waitingReady = true;
      this.hud.setHint('Para começar: fique na posição de jogo com a raquete parada na sua frente. A tecla C centraliza de novo quando quiser.');
      return;
    }
    this.game.start();
  }

  /** Centraliza de novo a raquete da câmera (tecla C ou botão da pausa). */
  recenter(): boolean {
    const d = this.near as { recenter?: () => void };
    if (!d.recenter) return false;
    d.recenter();
    return true;
  }

  /** Passo fixo (240 Hz). */
  step(dt: number): void {
    if (this.paused || this.finished) return;
    this.game.step(dt);
  }

  /** Estado da conexão no HUD e queda do outro lado (online). */
  private netTick(dt: number): void {
    const o = this.online;
    const room = this.room;
    if (!o || !room || this.finished) return;
    o.tick(dt);
    const link = room.link;
    const mode = link?.mode ?? 'caiu';
    this.lostFor = mode === 'caiu' || !room.peer ? this.lostFor + dt : 0;
    this.netTimer -= dt;
    if (this.netTimer <= 0) {
      this.netTimer = 0.5;
      const ms = link ? Math.round(link.rtt * 1000) : 0;
      if (mode === 'direto') this.hud.setConnection(ms > 180 ? 'warn' : 'ok', `Direto · ${ms} ms`);
      else if (mode === 'servidor') this.hud.setConnection(ms > 250 ? 'warn' : 'ok', `Servidor · ${ms} ms`);
      else this.hud.setConnection('bad', 'Sem resposta do adversário');
    }
    if (this.aborted) return;
    if (o.peerQuit) {
      this.aborted = true;
      this.hud.flash('Fim', `${room.peer?.name ?? 'O adversário'} saiu da partida`, 2400);
      window.setTimeout(() => this.events.onAbort?.(`${room.peer?.name ?? 'O adversário'} saiu da partida.`), 2200);
    } else if (this.lostFor > 8) {
      this.aborted = true;
      this.events.onAbort?.('Conexão perdida com o adversário.');
    }
  }

  /** Quadro de desenho. */
  frame(dt: number, alpha: number): void {
    const g = this.game;
    const t = g.time;
    this.netTick(dt);
    if (this.near instanceof MouseDriver) {
      // Projeta o ponteiro no plano de contato atual.
      this.raycaster.setFromCamera(this.pointer, this.rendering.camera);
      const ray = this.raycaster.ray;
      const z = this.near.contactPlaneZ;
      const k = (z - ray.origin.z) / (ray.direction.z || -1e-6);
      if (k > 0) {
        const p = ray.origin.clone().addScaledVector(ray.direction, k);
        this.near.setAim(p.x, p.y);
      }
      this.rendering.setHeadOffset(this.near.bodyX * 0.55, 0);
      this.analyzer.onPaddleMotion(t, this.near.speed);
    } else {
      this.near.trackingTick?.(this, dt);
      const off = this.near.headOffset?.();
      if (off) this.rendering.setHeadOffset(off.x, off.y);
      if (this.waitingReady && (this.near as { isReady?: () => boolean }).isReady?.()) {
        this.waitingReady = false;
        this.hud.setHint(null);
        this.game.start();
      }
    }
    const farRoot = this.far.bodyPosition?.() ?? { x: 0, z: -2.15 };
    const farPose = this.far.renderPose(t) ?? readyPose(farRoot.x, farRoot.z, 1);
    const ball = g.ball;
    const pos = g.physics.prevP.clone().lerp(ball.p, alpha);
    const showBall = g.state !== 'idle' && !(this.cfg.kind === 'maquina' && g.state === 'point' && ball.p.y < 0.05);
    this.rendering.updateArena({
      dt,
      opponent:
        this.cfg.kind === 'maquina'
          ? null
          : {
              t,
              dt,
              root: farRoot,
              velX: this.far instanceof AIDriver ? this.far.ai.velocityX : 0,
              paddle: farPose,
              ball: pos,
              holdingBall: g.ballHeld && g.server === 'far',
              tossTime: this.tossTime,
              facing: 1,
            },
      playerPaddle: this.near.renderPose(t),
      ball: { pos, vel: ball.v.clone(), visible: showBall },
      trail: this.settings.ballTrail,
    });
  }

  pause(on: boolean): void {
    // Online não pausa: o outro jogador continua (o menu fica por cima).
    if (this.online) return;
    this.paused = on;
    this.game.paused = on;
  }

  /** Termina e monta o registro (também quando o jogador sai no meio). */
  finish(how: 'done' | 'quit'): MatchRecord | null {
    if (this.finished) return null;
    this.finished = true;
    const g = this.game;
    const report = this.analyzer.report();
    const training = this.cfg.kind === 'maquina' || this.cfg.kind === 'saque' || this.cfg.kind === 'rally';
    const history = g.score.history.map((x) => ({ near: x.near, far: x.far }));
    if (!training && how === 'quit' && (g.score.points.near || g.score.points.far)) history.push({ near: g.score.points.near, far: g.score.points.far });
    let result: MatchRecord['result'] = 'treino';
    if (!training) result = how === 'quit' ? 'abandonada' : g.score.winner === 'near' ? 'vitoria' : 'derrota';
    const enough = training ? report.accuracy.hits + g.training.total >= 3 : g.pointsPlayed >= 1;
    const rec: MatchRecord = {
      id: newMatchId(),
      date: new Date().toISOString(),
      kind: this.cfg.kind,
      opponent: this.online ? (this.room?.peer?.name ?? 'Adversário') : this.cfg.kind === 'ia' || this.cfg.kind === 'rally' ? `IA ${DIFF_LABEL[this.cfg.difficulty]}` : this.cfg.kind === 'maquina' ? 'Máquina' : 'Treino de saque',
      control: this.cfg.control,
      assist: this.cfg.control === 'mouse' ? 'mouse' : this.cfg.assist,
      bestOf: this.cfg.bestOf,
      result,
      games: training ? [] : history,
      gamesWon: { ...g.score.games },
      durationSec: (performance.now() - this.startedAt) / 1000,
      report,
    };
    if (this.online) rec.confirmed = this.online.confirmed === true;
    if (this.near.kind === 'camera') rec.cameraMode = (this.near as { mode?: string }).mode === '2d' ? '2d' : '3d';
    if (this.cfg.kind === 'saque' || this.cfg.kind === 'maquina') {
      rec.report.accuracy = { hits: g.training.total, inTable: g.training.inTable, pct: g.training.total ? Math.round((g.training.inTable / g.training.total) * 100) : 0 };
    }
    if (how === 'done') this.events.onFinish(rec);
    return enough || how === 'done' ? rec : null;
  }

  dispose(): void {
    this.online?.dispose();
    this.analyzer.detach();
    for (const u of this.unsub) u();
    window.removeEventListener('keydown', this.keyHandler);
    this.canvas.removeEventListener('pointermove', this.pointerMove);
    this.canvas.removeEventListener('pointerdown', this.pointerDown);
    this.canvas.style.cursor = '';
    if (!(this.near instanceof MouseDriver)) this.near.dispose?.();
    this.game.stop();
  }
}

export { FIXED_DT };
