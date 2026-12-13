import type { BallState, PhysicsEvent, Side } from '../physics/PhysicsEngine';

export type Player = Side;
export const other = (p: Player): Player => (p === 'near' ? 'far' : 'near');

export type RallyOutcome =
  | { kind: 'point'; winner: Player; reason: string }
  | { kind: 'let'; reason: string };

type Phase = 'toss' | 'serve-own' | 'serve-cross' | 'rally' | 'over';

export interface RefereeSnapshot {
  phase: Phase;
  serverP: Player;
  lastHitter: Player | null;
  bounces: Record<Player, number>;
  netOnServe: boolean;
  hits: number;
}

/** Onde a bola cairia se ninguém tocasse nela (usado só para julgar voleio). */
export type LandingPredictor = (ball: BallState) => Side | 'out';

/**
 * Juiz de um ponto, seguindo as regras da ITTF (seções 2.5 a 2.10) para o que
 * o jogo consegue observar: saque (quica primeiro do lado de quem saca, depois
 * do outro lado), let na rede durante o saque, um quique por lado, dois toques,
 * voleio (obstrução) e bola fora.
 */
export class Referee {
  private phase: Phase = 'over';
  private serverP: Player = 'near';
  private lastHitter: Player | null = null;
  private bounces: Record<Player, number> = { near: 0, far: 0 };
  private netOnServe = false;
  hits = 0;

  constructor(private readonly predictLanding: LandingPredictor) {}

  get server(): Player {
    return this.serverP;
  }

  get state(): Phase {
    return this.phase;
  }

  get lastHit(): Player | null {
    return this.lastHitter;
  }

  /** Estado completo do juiz (para voltar no tempo na partida online). */
  snapshot(): RefereeSnapshot {
    return { phase: this.phase, serverP: this.serverP, lastHitter: this.lastHitter, bounces: { ...this.bounces }, netOnServe: this.netOnServe, hits: this.hits };
  }

  restore(s: RefereeSnapshot): void {
    this.phase = s.phase;
    this.serverP = s.serverP;
    this.lastHitter = s.lastHitter;
    this.bounces = { ...s.bounces };
    this.netOnServe = s.netOnServe;
    this.hits = s.hits;
  }

  /** Bola pronta para o saque (antes do lançamento). */
  startRally(server: Player): void {
    this.serverP = server;
    this.phase = 'toss';
    this.lastHitter = null;
    this.bounces = { near: 0, far: 0 };
    this.netOnServe = false;
    this.hits = 0;
  }

  /**
   * Começa direto num rally, como se `hitter` tivesse acabado de bater
   * (máquina de bolas no treino).
   */
  startFromShot(hitter: Player): void {
    this.serverP = hitter;
    this.phase = 'rally';
    this.lastHitter = hitter;
    this.bounces = { near: 0, far: 0 };
    this.netOnServe = false;
    this.hits = 1;
  }

  /** Processa um evento da física. Retorna o resultado quando o ponto acaba. */
  onEvent(ev: PhysicsEvent, ball: BallState): RallyOutcome | null {
    if (this.phase === 'over') return null;
    const out = this.handle(ev, ball);
    if (out) this.phase = 'over';
    return out;
  }

  private win(winner: Player, reason: string): RallyOutcome {
    return { kind: 'point', winner, reason };
  }

  private handle(ev: PhysicsEvent, ball: BallState): RallyOutcome | null {
    const srv = this.serverP;
    const rcv = other(srv);
    switch (ev.type) {
      case 'paddle': {
        const p = ev.paddle as Player;
        if (this.phase === 'toss') {
          if (p !== srv) return this.win(srv, 'Recebedor tocou na bola antes do saque');
          this.phase = 'serve-own';
          this.lastHitter = p;
          this.hits = 1;
          return null;
        }
        if (p === this.lastHitter) return this.win(other(p), 'Dois toques seguidos');
        if (this.phase === 'serve-own' || this.phase === 'serve-cross') {
          // Recebedor tocou antes do saque quicar do lado dele.
          const landing = this.predictLanding(ball);
          if (this.phase === 'serve-cross' && landing === rcv) return this.win(srv, 'Voleio na devolução do saque');
          return this.win(rcv, 'Saque inválido');
        }
        // Rally: a bola precisa ter quicado uma vez do lado de quem bate.
        if (this.bounces[p] === 0) {
          const landing = this.predictLanding(ball);
          if (landing === p) return this.win(other(p), 'Voleio sobre a mesa (obstrução)');
          return this.win(p, 'Bola ia para fora');
        }
        this.lastHitter = p;
        this.hits++;
        this.bounces = { near: 0, far: 0 };
        return null;
      }
      case 'table': {
        const s = ev.side as Player;
        if (this.phase === 'toss') return this.win(rcv, 'Saque perdido (bola caiu antes do toque)');
        if (this.phase === 'serve-own') {
          if (s !== srv) return this.win(rcv, 'Saque não quicou do lado de quem sacou');
          this.phase = 'serve-cross';
          return null;
        }
        if (this.phase === 'serve-cross') {
          if (s === srv) return this.win(rcv, 'Saque quicou duas vezes do lado de quem sacou');
          if (this.netOnServe) return { kind: 'let', reason: 'Let: o saque tocou a rede' };
          this.phase = 'rally';
          this.bounces = { near: 0, far: 0 };
          this.bounces[s] = 1;
          return null;
        }
        // Rally
        const h = this.lastHitter!;
        if (s === h) return this.win(other(h), 'Bola quicou do próprio lado');
        this.bounces[s]++;
        if (this.bounces[s] >= 2) return this.win(h, 'Dois quiques sem devolução');
        return null;
      }
      case 'net': {
        if (this.phase === 'serve-own' || this.phase === 'serve-cross') this.netOnServe = true;
        return null;
      }
      case 'floor': {
        if (this.phase === 'toss') return this.win(rcv, 'Saque perdido (bola caiu antes do toque)');
        if (this.phase === 'serve-own' || this.phase === 'serve-cross') return this.win(rcv, 'Saque fora');
        const h = this.lastHitter!;
        if (this.bounces[other(h)] >= 1) return this.win(h, 'Adversário não devolveu');
        return this.win(other(h), 'Bola fora');
      }
    }
    return null;
  }
}
