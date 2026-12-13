import type { GameEngine } from '../game/GameEngine';
import type { PaddleDriver } from '../game/types';
import type { RallyOutcome } from '../game/Referee';
import type { RemoteDriver } from '../game/drivers/RemoteDriver';
import { mirrorV3, packV3, resultHash, type GameMsg } from './protocol';
import type { NetLink } from './PeerLink';

type Pending = Extract<GameMsg, { t: 'toss' | 'hit' | 'point' }>;

/**
 * Liga o motor de jogo à conexão numa partida online. Cada jogador simula a
 * partida inteira com ele mesmo no lado "near":
 * - os toques e lançamentos de cada um vão para o outro com o instante e o
 *   estado da bola, e o outro aplica voltando no tempo (sem esperar);
 * - o ponto é decidido por quem recebe a bola (só ele sabe se a raquete dele
 *   chegou); o outro lado espera essa decisão;
 * - no fim os dois trocam um resumo do placar também pelo servidor, e o
 *   relatório diz se o resultado foi confirmado pelos dois.
 */
export class OnlineSync {
  private unsub: (() => void)[] = [];
  private poseTimer = 0;
  private pending: { msg: Pending; at: number }[] = [];
  localHash: string | null = null;
  /** O outro jogador saiu no meio da partida. */
  peerQuit = false;
  remoteHash: string | null = null;
  /** Pontos aplicados por decisão do outro lado / decididos aqui. */
  stats = { remotePoints: 0, localPoints: 0, remoteHits: 0, rejected: 0 };

  constructor(
    private readonly game: GameEngine,
    private readonly remote: RemoteDriver,
    private readonly local: PaddleDriver,
    private readonly link: NetLink & { sendViaServer?(m: GameMsg): void },
    private readonly me: string,
    private readonly opts: { role: 'host' | 'guest'; match: string; clock?: () => number },
  ) {
    game.online = {
      onDecided: (o, n) => {
        this.stats.localPoints++;
        this.link.send({ t: 'point', from: this.me, n, win: o.kind === 'point' ? o.winner : null, r: o.reason }, true);
      },
    };
    this.unsub.push(
      game.bus.on('game:toss', (e) => {
        if (e.side !== 'near') return;
        const b = game.ball;
        this.link.send({ t: 'toss', from: this.me, n: game.pointsPlayed + 1, w: this.toWall(e.time), p: packV3(b.p), v: packV3(b.v) }, true);
      }),
      game.bus.on('game:hit', (h) => {
        if (h.side !== 'near') return;
        const b = game.ball;
        this.link.send(
          {
            t: 'hit',
            from: this.me,
            n: game.pointsPlayed + 1,
            w: this.toWall(h.time),
            p: packV3(b.p),
            v: packV3(h.outVelocity),
            s: packV3(h.outSpin),
            k: h.kind,
            sk: h.spinKind,
            f: h.face,
            sc: h.scripted,
            as: h.assist,
          },
          true,
        );
      }),
      game.bus.on('game:match', () => this.sendResult()),
      link.onMessage((m) => this.onMessage(m)),
    );
  }

  private clock(): number {
    return this.opts.clock ? this.opts.clock() : performance.now() / 1000;
  }

  /** Instante de jogo daqui -> relógio daqui. */
  private toWall(tGame: number): number {
    return this.clock() - (this.game.time - tGame);
  }

  /** Relógio do outro lado -> instante de jogo daqui. */
  private toGame(wRemote: number): number {
    const wLocal = wRemote - this.link.offset;
    return this.game.time - (this.clock() - wLocal);
  }

  private onMessage(m: GameMsg): void {
    switch (m.t) {
      case 'pose':
        this.remote.push({
          t: this.toGame(m.w),
          root: { x: -m.r[0], z: -m.r[1] },
          center: mirrorV3(m.c),
          normal: mirrorV3(m.n),
          up: mirrorV3(m.u),
          hold: m.h ? mirrorV3(m.h) : null,
        });
        break;
      case 'toss':
      case 'hit':
      case 'point':
        if (!this.apply(m)) {
          if (m.n > this.game.pointsPlayed + 1 || (m.t !== 'point' && m.n === this.game.pointsPlayed + 1)) this.pending.push({ msg: m, at: this.clock() });
          else this.stats.rejected++;
        } else this.retryPending();
        break;
      case 'result':
        if (m.match === this.opts.match) this.remoteHash = m.hash;
        break;
      case 'quit':
        this.peerQuit = true;
        break;
    }
  }

  private apply(m: Pending): boolean {
    const g = this.game;
    if (m.t === 'toss') return g.applyRemoteToss('far', m.n, this.toGame(m.w), mirrorV3(m.p), mirrorV3(m.v));
    if (m.t === 'hit') {
      const ok = g.applyRemoteHit('far', m.n, this.toGame(m.w), { p: mirrorV3(m.p), v: mirrorV3(m.v), w: mirrorV3(m.s) }, { kind: m.k, spinKind: m.sk, face: m.f, scripted: m.sc, assist: m.as });
      if (ok) this.stats.remoteHits++;
      return ok;
    }
    const outcome: RallyOutcome = m.win ? { kind: 'point', winner: m.win === 'near' ? 'far' : 'near', reason: m.r } : { kind: 'let', reason: m.r };
    const ok = g.applyRemotePoint(m.n, outcome);
    if (ok) this.stats.remotePoints++;
    return ok;
  }

  private retryPending(): void {
    let progress = true;
    while (progress && this.pending.length) {
      progress = false;
      for (let i = 0; i < this.pending.length; i++) {
        if (this.apply(this.pending[i].msg)) {
          this.pending.splice(i, 1);
          progress = true;
          break;
        }
      }
    }
  }

  /** A cada quadro: manda a pose (30 por segundo direto, 10 pelo servidor) e tenta o que chegou adiantado. */
  tick(dt: number): void {
    const now = this.clock();
    this.pending = this.pending.filter((p) => now - p.at < 4);
    if (this.pending.length) this.retryPending();
    this.poseTimer -= dt;
    if (this.poseTimer > 0) return;
    this.poseTimer = this.link.mode === 'direto' ? 1 / 30 : 1 / 10;
    const g = this.game;
    const pose = this.local.renderPose(g.time);
    if (!pose) return;
    const root = this.local.bodyPosition?.() ?? { x: pose.center.x - 0.25, z: 1.9 };
    const serving = g.state === 'serve-wait' && g.server === 'near';
    this.link.send(
      {
        t: 'pose',
        from: this.me,
        w: now,
        r: [round3(root.x), round3(root.z)],
        c: packV3(pose.center),
        n: packV3(pose.normal),
        u: packV3(pose.up),
        h: serving ? packV3(this.local.holdPosition(g.time)) : null,
      },
      false,
    );
  }

  private sendResult(): void {
    const games = this.game.score.history.map((x) => ({ near: x.near, far: x.far }));
    this.localHash = resultHash(this.opts.match, games, this.opts.role);
    const msg: GameMsg = { t: 'result', from: this.me, match: this.opts.match, hash: this.localHash };
    this.link.send(msg, true);
    this.link.sendViaServer?.(msg);
  }

  /** null = ainda esperando; true = os dois chegaram no mesmo placar. */
  get confirmed(): boolean | null {
    if (!this.localHash || !this.remoteHash) return null;
    return this.localHash === this.remoteHash;
  }

  /** Avisa o outro lado que saímos no meio da partida. */
  quit(): void {
    this.link.send({ t: 'quit', from: this.me }, true);
  }

  dispose(): void {
    for (const u of this.unsub) u();
    this.game.online = null;
  }
}

function round3(x: number): number {
  return Math.round(x * 1000) / 1000;
}

