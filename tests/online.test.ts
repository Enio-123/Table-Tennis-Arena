import { describe, expect, it } from 'vitest';
import { GameEngine } from '../src/game/GameEngine';
import { AIDriver } from '../src/game/drivers/AIDriver';
import { RemoteDriver } from '../src/game/drivers/RemoteDriver';
import { AIEngine } from '../src/ai/AIEngine';
import { PlayerModel } from '../src/ai/PlayerModel';
import { OnlineSync } from '../src/net/OnlineSync';
import type { NetLink, LinkMode } from '../src/net/PeerLink';
import type { GameMsg } from '../src/net/protocol';
import { FIXED_DT } from '../src/core/constants';

/** Rede falsa com atraso fixo e relógios com origens diferentes. */
class Wire {
  t = 0;
  queue: { at: number; to: FakeLink; msg: GameMsg }[] = [];
  latency: number;
  constructor(latency: number) {
    this.latency = latency;
  }
  flush(): void {
    const due = this.queue.filter((q) => q.at <= this.t);
    this.queue = this.queue.filter((q) => q.at > this.t);
    for (const q of due) q.to.deliver(q.msg);
  }
}

class FakeLink implements NetLink {
  mode: LinkMode = 'direto';
  peer!: FakeLink;
  private listeners = new Set<(m: GameMsg) => void>();
  sent = 0;
  constructor(private wire: Wire, readonly offset: number) {}
  get rtt(): number {
    return this.wire.latency * 2;
  }
  send(msg: GameMsg): void {
    this.sent++;
    this.wire.queue.push({ at: this.wire.t + this.wire.latency, to: this.peer, msg: JSON.parse(JSON.stringify(msg)) });
  }
  sendViaServer(msg: GameMsg): void {
    this.send(msg);
  }
  onMessage(cb: (m: GameMsg) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }
  deliver(m: GameMsg): void {
    for (const l of this.listeners) l(m);
  }
}

function side(wire: Wire, link: FakeLink, clockOffset: number, seed: number, hostServes: boolean, role: 'host' | 'guest') {
  const near = new AIDriver(new AIEngine('avancado', new PlayerModel(), seed), 'near');
  const remote = new RemoteDriver();
  const firstServer = (role === 'host') === hostServes ? 'near' : 'far';
  const game = new GameEngine({ near, far: remote }, { mode: 'match', bestOf: 1, pointsPerGame: 11, firstServer });
  const sync = new OnlineSync(game, remote, near, link, role, { role, match: 'teste', clock: () => wire.t + clockOffset });
  return { game, sync, remote };
}

function playOnline(latency: number, seed: number) {
  const wire = new Wire(latency);
  // Relógio do convidado começa 37,5 s depois: o offset (outro - daqui) precisa ser usado certo.
  const la = new FakeLink(wire, 37.5);
  const lb = new FakeLink(wire, -37.5);
  la.peer = lb;
  lb.peer = la;
  const A = side(wire, la, 0, seed, true, 'host');
  const B = side(wire, lb, 37.5, seed + 100, true, 'guest');
  let doneA = false, doneB = false;
  A.game.bus.on('game:match', () => (doneA = true));
  B.game.bus.on('game:match', () => (doneB = true));
  const reasonsA: string[] = [];
  A.game.bus.on('game:point', (p) => reasonsA.push(p.reason));
  let hitsA = 0;
  A.game.bus.on('game:hit', () => hitsA++);
  A.game.start();
  B.game.start();
  const frame = 4;
  for (let i = 0; i < 240 * 60 * 15 && !(doneA && doneB && A.sync.confirmed !== null && B.sync.confirmed !== null); i++) {
    wire.t += FIXED_DT;
    wire.flush();
    A.game.step(FIXED_DT);
    B.game.step(FIXED_DT);
    if (i % frame === 0) {
      A.sync.tick(FIXED_DT * frame);
      B.sync.tick(FIXED_DT * frame);
    }
  }
  return { A, B, doneA, doneB, reasonsA, hitsA, la, lb };
}

describe('Partida online (dois motores ligados por uma rede com atraso)', () => {
  it('os dois lados terminam com o mesmo placar e confirmam o resultado (60 ms de atraso)', () => {
    const r = playOnline(0.06, 3);
    expect(r.doneA).toBe(true);
    expect(r.doneB).toBe(true);
    const ha = r.A.game.score.history, hb = r.B.game.score.history;
    expect(ha.length).toBe(1);
    expect(hb.length).toBe(1);
    expect(ha[0].near).toBe(hb[0].far);
    expect(ha[0].far).toBe(hb[0].near);
    expect(Math.max(ha[0].near, ha[0].far)).toBeGreaterThanOrEqual(11);
    expect(r.A.sync.confirmed).toBe(true);
    expect(r.B.sync.confirmed).toBe(true);
    // Houve rally de verdade (toques dos dois lados aplicados pela rede).
    expect(r.A.sync.stats.remoteHits).toBeGreaterThan(20);
    expect(r.B.sync.stats.remoteHits).toBeGreaterThan(20);
    // Cada ponto foi decidido de um lado só: o que um decidiu, o outro aplicou.
    expect(r.A.sync.stats.localPoints).toBe(r.B.sync.stats.remotePoints);
    expect(r.B.sync.stats.localPoints).toBe(r.A.sync.stats.remotePoints);
  }, 60000);

  it('aguenta atraso alto (180 ms) sem divergir', () => {
    const r = playOnline(0.18, 9);
    expect(r.doneA && r.doneB).toBe(true);
    const ha = r.A.game.score.history[0], hb = r.B.game.score.history[0];
    expect(ha.near).toBe(hb.far);
    expect(ha.far).toBe(hb.near);
    expect(r.A.sync.confirmed).toBe(true);
  }, 60000);
});
