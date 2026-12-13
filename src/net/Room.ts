import { makeId, makeRoomCode, PROTOCOL_VERSION, type GameMsg, type NetMsg } from './protocol';
import { PeerLink, type LinkMode, type PeerLinkOptions } from './PeerLink';
import type { SignalChannel } from './signal';

export type RoomPhase = 'conectando' | 'aguardando' | 'pareando' | 'pronto' | 'caiu' | 'erro' | 'fechada';

export interface StartInfo {
  match: string;
  bestOf: number;
  /** O anfitrião saca primeiro? */
  hostServes: boolean;
}

export interface RoomOptions extends PeerLinkOptions {
  /** Quanto o convidado espera o anfitrião responder (ms). */
  joinTimeoutMs?: number;
  rand?: () => number;
}

/**
 * Sala privada 1 contra 1 por código. O anfitrião cria (código de 5
 * letras) e espera; o convidado entra com o código. Depois do pareamento os
 * dois abrem a conexão (direta ou pelo servidor) e o anfitrião começa a
 * partida com as regras escolhidas.
 */
export class Room {
  phase: RoomPhase = 'conectando';
  error: string | null = null;
  peer: { id: string; name: string } | null = null;
  link: PeerLink | null = null;
  readonly myId: string;
  private listeners = new Set<() => void>();
  private startListeners = new Set<(s: StartInfo) => void>();
  private gameUnsub: (() => void) | null = null;
  private unsubSignal: (() => void) | null = null;
  private timers: ReturnType<typeof setInterval>[] = [];
  private joinDeadline = 0;

  private constructor(
    readonly code: string,
    readonly role: 'host' | 'guest',
    public myName: string,
    private readonly signal: SignalChannel,
    private readonly opts: RoomOptions,
  ) {
    this.myId = makeId(opts.rand);
  }

  static async create(signal: SignalChannel, name: string, opts: RoomOptions = {}): Promise<Room> {
    const r = new Room(makeRoomCode(opts.rand), 'host', name, signal, opts);
    await r.connect();
    return r;
  }

  static async join(signal: SignalChannel, code: string, name: string, opts: RoomOptions = {}): Promise<Room> {
    const r = new Room(code, 'guest', name, signal, opts);
    await r.connect();
    return r;
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onStart(cb: (s: StartInfo) => void): () => void {
    this.startListeners.add(cb);
    return () => this.startListeners.delete(cb);
  }

  private set(phase: RoomPhase, error: string | null = null): void {
    this.phase = phase;
    this.error = error;
    for (const l of [...this.listeners]) l();
  }

  get linkMode(): LinkMode | null {
    return this.link?.mode ?? null;
  }

  private async connect(): Promise<void> {
    this.set('conectando');
    try {
      await this.signal.join(`tta-${this.code}`);
    } catch (err) {
      this.set('erro', (err as Error).message);
      throw err;
    }
    this.unsubSignal = this.signal.onMessage((m) => this.onSignal(m));
    this.signal.onState((s) => {
      if (s === 'erro' && this.phase !== 'fechada') {
        // Sem o servidor a conexão direta pode continuar; sem as duas, cai.
        if (this.link?.mode !== 'direto') this.set('erro', this.signal.error ?? 'A conexão com o servidor das salas caiu.');
      }
    });
    this.set('aguardando');
    if (this.role === 'host') {
      const hello = () => {
        if (!this.peer) this.signal.send({ t: 'hello', from: this.myId, name: this.myName, v: PROTOCOL_VERSION });
      };
      hello();
      this.timers.push(setInterval(hello, 1500));
    } else {
      this.joinDeadline = Date.now() + (this.opts.joinTimeoutMs ?? 12000);
      const join = () => {
        if (this.peer || this.phase === 'erro' || this.phase === 'fechada') return;
        if (Date.now() > this.joinDeadline) {
          this.set('erro', 'Sala não encontrada. Confira o código ou peça para o anfitrião criar a sala de novo.');
          return;
        }
        this.signal.send({ t: 'join', from: this.myId, name: this.myName, v: PROTOCOL_VERSION });
      };
      join();
      this.timers.push(setInterval(join, 1000));
    }
  }

  private onSignal(m: NetMsg): void {
    if (this.phase === 'fechada' || m.from === this.myId) return;
    switch (m.t) {
      case 'hello':
        if (this.role === 'guest' && !this.peer) this.signal.send({ t: 'join', from: this.myId, name: this.myName, v: PROTOCOL_VERSION });
        break;
      case 'join':
        if (this.role !== 'host') break;
        if (m.v !== PROTOCOL_VERSION) {
          this.signal.send({ t: 'version', from: this.myId, to: m.from, v: PROTOCOL_VERSION });
          break;
        }
        if (!this.peer) {
          this.peer = { id: m.from, name: cleanName(m.name) };
          this.signal.send({ t: 'welcome', from: this.myId, to: m.from, name: this.myName, v: PROTOCOL_VERSION });
          this.startLink(true);
        } else if (this.peer.id === m.from) {
          this.signal.send({ t: 'welcome', from: this.myId, to: m.from, name: this.myName, v: PROTOCOL_VERSION });
        } else {
          this.signal.send({ t: 'full', from: this.myId, to: m.from });
        }
        break;
      case 'welcome':
        if (this.role !== 'guest' || m.to !== this.myId || this.peer) break;
        if (m.v !== PROTOCOL_VERSION) {
          this.set('erro', 'Vocês estão com versões diferentes do jogo. Recarreguem a página (Ctrl+F5) nos dois aparelhos.');
          break;
        }
        this.peer = { id: m.from, name: cleanName(m.name) };
        this.startLink(false);
        break;
      case 'full':
        if (m.to === this.myId && !this.peer) this.set('erro', 'Essa sala já tem dois jogadores.');
        break;
      case 'version':
        if (m.to === this.myId) this.set('erro', 'Vocês estão com versões diferentes do jogo. Recarreguem a página (Ctrl+F5) nos dois aparelhos.');
        break;
      case 'bye':
        if (this.peer && m.from === this.peer.id) this.peerLeft();
        break;
    }
  }

  private startLink(initiator: boolean): void {
    const peer = this.peer!;
    this.set('pareando');
    const link = new PeerLink(this.signal, this.myId, peer.id, initiator, this.opts);
    this.link = link;
    link.onMode((mode) => {
      if (mode === 'direto' || mode === 'servidor') this.set('pronto');
      else if (mode === 'caiu') this.set('caiu', 'O outro jogador parou de responder.');
    });
    this.gameUnsub = link.onMessage((m) => this.onGame(m));
    link.start();
  }

  private onGame(m: GameMsg): void {
    if (m.t === 'start' && this.role === 'guest') {
      for (const l of [...this.startListeners]) l({ match: m.match, bestOf: m.bestOf, hostServes: m.hostServes });
    } else if (m.t === 'leave') {
      this.peerLeft();
    }
  }

  private peerLeft(): void {
    this.gameUnsub?.();
    this.link?.close();
    this.link = null;
    const name = this.peer?.name ?? 'O outro jogador';
    this.peer = null;
    if (this.role === 'host') this.set('aguardando', `${name} saiu da sala.`);
    else this.set('erro', `${name} fechou a sala.`);
  }

  /** Anfitrião: começa a partida (os dois recebem as mesmas regras). */
  start(bestOf: number, first: 'eu' | 'adversario' | 'sorteio'): StartInfo | null {
    if (this.role !== 'host' || !this.link || this.phase !== 'pronto') return null;
    const rand = this.opts.rand ?? Math.random;
    const hostServes = first === 'eu' ? true : first === 'adversario' ? false : rand() < 0.5;
    const info: StartInfo = { match: makeId(rand), bestOf, hostServes };
    this.link.send({ t: 'start', from: this.myId, ...info }, true);
    for (const l of [...this.startListeners]) l(info);
    return info;
  }

  leave(): void {
    if (this.phase === 'fechada') return;
    this.signal.send({ t: 'bye', from: this.myId });
    this.link?.close();
    this.link = null;
    this.gameUnsub?.();
    this.unsubSignal?.();
    for (const t of this.timers) clearInterval(t);
    this.timers = [];
    this.set('fechada');
    this.signal.close();
  }
}

function cleanName(raw: string): string {
  const s = String(raw ?? '').replace(/[\u0000-\u001f<>]/g, '').trim().slice(0, 20);
  return s || 'Adversário';
}
