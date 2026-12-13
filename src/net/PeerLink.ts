import type { GameMsg, NetMsg, RoomMsg } from './protocol';
import type { SignalChannel } from './signal';

export type LinkMode = 'conectando' | 'direto' | 'servidor' | 'caiu';

/** O que a partida online precisa da conexão. */
export interface NetLink {
  readonly mode: LinkMode;
  send(msg: GameMsg, reliable: boolean): void;
  onMessage(cb: (msg: GameMsg) => void): () => void;
  /** Relógio do outro lado menos o daqui (s). */
  readonly offset: number;
  /** Ida e volta (s). */
  readonly rtt: number;
}

/** Sincronia de relógio por ida e volta (NTP simplificado: vale a amostra com menor atraso). */
export class ClockSync {
  private samples: { rtt: number; offset: number }[] = [];

  add(sentAt: number, remoteAt: number, now: number): void {
    const rtt = Math.max(0, now - sentAt);
    this.samples.push({ rtt, offset: remoteAt - (sentAt + rtt / 2) });
    if (this.samples.length > 12) this.samples.shift();
  }

  get ready(): boolean {
    return this.samples.length > 0;
  }

  get rtt(): number {
    if (!this.samples.length) return 0;
    const r = this.samples.map((s) => s.rtt).sort((a, b) => a - b);
    return r[Math.floor(r.length / 2)];
  }

  get offset(): number {
    if (!this.samples.length) return 0;
    let best = this.samples[0];
    for (const s of this.samples) if (s.rtt < best.rtt) best = s;
    return best.offset;
  }
}

export interface PeerLinkOptions {
  /** RTCPeerConnection do navegador; null = só pelo servidor. */
  rtc?: typeof RTCPeerConnection | null;
  clock?: () => number;
  /** Tempo para a conexão direta sair antes de usar o servidor (ms). */
  directTimeoutMs?: number;
  /** Silêncio do outro lado que conta como queda (s). */
  dropAfter?: number;
  iceServers?: RTCIceServer[];
  setInterval?: (fn: () => void, ms: number) => unknown;
  clearInterval?: (id: unknown) => void;
  setTimeout?: (fn: () => void, ms: number) => unknown;
}

export const DEFAULT_ICE: RTCIceServer[] = [{ urls: ['stun:stun.l.google.com:19302', 'stun:stun.cloudflare.com:3478'] }];

/**
 * Conexão entre os dois jogadores: tenta a conexão direta (WebRTC, canal de
 * dados) e, se ela não sair em alguns segundos (rede que bloqueia), passa a
 * partida pelo canal do servidor. Mede atraso e acerta os relógios.
 */
export class PeerLink implements NetLink {
  mode: LinkMode = 'conectando';
  readonly sync = new ClockSync();
  private pc: RTCPeerConnection | null = null;
  private ctl: RTCDataChannel | null = null;
  private fast: RTCDataChannel | null = null;
  private listeners = new Set<(m: GameMsg) => void>();
  private modeListeners = new Set<(m: LinkMode) => void>();
  private unsubSignal: (() => void) | null = null;
  private pingTimer: unknown = null;
  private lastHeard: number;
  private pendingIce: RTCIceCandidateInit[] = [];
  private closed = false;
  readonly clock: () => number;

  constructor(
    private readonly signal: SignalChannel,
    readonly myId: string,
    readonly peerId: string,
    private readonly initiator: boolean,
    private readonly opts: PeerLinkOptions = {},
  ) {
    this.clock = opts.clock ?? (() => performance.now() / 1000);
    this.lastHeard = this.clock();
  }

  get offset(): number {
    return this.sync.offset;
  }

  get rtt(): number {
    return this.sync.rtt;
  }

  onMessage(cb: (msg: GameMsg) => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  onMode(cb: (m: LinkMode) => void): () => void {
    this.modeListeners.add(cb);
    return () => this.modeListeners.delete(cb);
  }

  private setMode(m: LinkMode): void {
    if (this.mode === m || this.closed) return;
    this.mode = m;
    for (const l of this.modeListeners) l(m);
  }

  start(): void {
    this.unsubSignal = this.signal.onMessage((m) => this.onSignal(m));
    const setI = this.opts.setInterval ?? ((fn: () => void, ms: number) => setInterval(fn, ms));
    const setT = this.opts.setTimeout ?? ((fn: () => void, ms: number) => setTimeout(fn, ms));
    const RTC = this.opts.rtc === undefined ? (typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null) : this.opts.rtc;
    if (RTC) {
      try {
        this.setupPeer(RTC);
      } catch {
        this.pc = null;
      }
    }
    if (!this.pc) this.setMode('servidor');
    else
      setT(() => {
        if (this.mode === 'conectando') this.setMode('servidor');
      }, this.opts.directTimeoutMs ?? 6000);
    this.pingTimer = setI(() => this.tick(), 1000);
    this.ping();
  }

  private tick(): void {
    if (this.closed) return;
    if (this.clock() - this.lastHeard > (this.opts.dropAfter ?? 6)) {
      this.setMode('caiu');
      return;
    }
    this.ping();
  }

  private ping(): void {
    this.send({ t: 'ping', from: this.myId, a: this.clock() }, false);
  }

  // ---------------------------------------------------------------- WebRTC

  private setupPeer(RTC: typeof RTCPeerConnection): void {
    const pc = new RTC({ iceServers: this.opts.iceServers ?? DEFAULT_ICE });
    this.pc = pc;
    pc.onicecandidate = (e) => {
      this.signal.send({ t: 'ice', from: this.myId, to: this.peerId, c: e.candidate ? (e.candidate.toJSON() as { candidate: string }) : null });
    };
    pc.onconnectionstatechange = () => {
      if (pc.connectionState === 'failed' && this.mode !== 'caiu') {
        this.ctl = null;
        this.fast = null;
        this.setMode('servidor');
      }
    };
    if (this.initiator) {
      this.attach(pc.createDataChannel('ctl', { ordered: true }));
      this.attach(pc.createDataChannel('fast', { ordered: false, maxRetransmits: 0 }));
      void pc
        .createOffer()
        .then((o) => pc.setLocalDescription(o))
        .then(() => {
          const d = pc.localDescription;
          if (d) this.signal.send({ t: 'sdp', from: this.myId, to: this.peerId, sdp: { type: d.type, sdp: d.sdp } });
        })
        .catch(() => this.setMode('servidor'));
    } else {
      pc.ondatachannel = (e) => this.attach(e.channel);
    }
  }

  private attach(dc: RTCDataChannel): void {
    if (dc.label === 'ctl') this.ctl = dc;
    else this.fast = dc;
    dc.onopen = () => {
      if (this.ctl?.readyState === 'open') this.setMode('direto');
    };
    dc.onclose = () => {
      if (dc === this.ctl && this.mode === 'direto') this.setMode('servidor');
    };
    dc.onmessage = (e) => {
      let m: unknown;
      try {
        m = JSON.parse(String(e.data));
      } catch {
        return;
      }
      this.receive(m as GameMsg);
    };
  }

  private async onSdp(m: Extract<RoomMsg, { t: 'sdp' }>): Promise<void> {
    const pc = this.pc;
    if (!pc) return;
    try {
      await pc.setRemoteDescription(m.sdp as RTCSessionDescriptionInit);
      for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
      if (m.sdp.type === 'offer') {
        const a = await pc.createAnswer();
        await pc.setLocalDescription(a);
        const d = pc.localDescription;
        if (d) this.signal.send({ t: 'sdp', from: this.myId, to: this.peerId, sdp: { type: d.type, sdp: d.sdp } });
      }
    } catch {
      this.setMode('servidor');
    }
  }

  private onSignal(m: NetMsg): void {
    if (this.closed || m.from !== this.peerId) return;
    if (m.t === 'sdp') {
      if (m.to === this.myId) void this.onSdp(m);
      return;
    }
    if (m.t === 'ice') {
      if (m.to !== this.myId || !this.pc || !m.c) return;
      if (this.pc.remoteDescription) void this.pc.addIceCandidate(m.c as RTCIceCandidateInit).catch(() => undefined);
      else this.pendingIce.push(m.c as RTCIceCandidateInit);
      return;
    }
    if (isGameMsg(m)) this.receive(m);
  }

  // ---------------------------------------------------------------- mensagens

  private receive(m: GameMsg): void {
    if (this.closed || m.from !== this.peerId) return;
    this.lastHeard = this.clock();
    if (this.mode === 'caiu') this.setMode(this.ctl?.readyState === 'open' ? 'direto' : 'servidor');
    if (m.t === 'ping') {
      this.send({ t: 'pong', from: this.myId, a: m.a, b: this.clock() }, false);
      return;
    }
    if (m.t === 'pong') {
      this.sync.add(m.a, m.b, this.clock());
      return;
    }
    for (const l of [...this.listeners]) l(m);
  }

  send(msg: GameMsg, reliable: boolean): void {
    if (this.closed) return;
    if (this.mode === 'direto') {
      const ch = reliable || !this.fast || this.fast.readyState !== 'open' ? this.ctl : this.fast;
      if (ch && ch.readyState === 'open') {
        try {
          ch.send(JSON.stringify(msg));
          return;
        } catch {
          /* cai para o servidor */
        }
      }
    }
    this.signal.send(msg);
  }

  /** Manda também pelo servidor (resultado final: não depende só da conexão direta). */
  sendViaServer(msg: GameMsg): void {
    this.signal.send(msg);
  }

  close(): void {
    if (this.closed) return;
    this.send({ t: 'leave', from: this.myId }, true);
    this.closed = true;
    const clearI = this.opts.clearInterval ?? ((id: unknown) => clearInterval(id as ReturnType<typeof setInterval>));
    if (this.pingTimer) clearI(this.pingTimer);
    this.unsubSignal?.();
    try {
      this.ctl?.close();
      this.fast?.close();
      this.pc?.close();
    } catch {
      /* já fechado */
    }
    this.pc = null;
  }
}

const GAME_TYPES = new Set(['ping', 'pong', 'start', 'pose', 'toss', 'hit', 'point', 'result', 'quit', 'leave']);

export function isGameMsg(m: NetMsg): m is GameMsg {
  return GAME_TYPES.has(m.t);
}
