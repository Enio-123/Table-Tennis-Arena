/**
 * WebRTC falso para testar a câmera do celular sem navegador: liga o PC
 * (quem responde) ao celular (quem oferece) pela descrição combinada, com
 * atraso de conexão, queda de rede e "redes que não se enxergam".
 */
export class FakeTrack {
  readyState: 'live' | 'ended' = 'live';
  contentHint = '';
  private ended: (() => void)[] = [];
  constructor(
    public label = 'camera 0, facing back',
    public settings = { width: 1280, height: 720, frameRate: 30 },
  ) {}
  getSettings() {
    return this.settings;
  }
  stop(): void {
    if (this.readyState === 'ended') return;
    this.readyState = 'ended';
  }
  /** O navegador encerrou a trilha (aparelho desligou a câmera). */
  end(): void {
    this.readyState = 'ended';
    for (const fn of this.ended.splice(0)) fn();
  }
  addEventListener(type: string, fn: () => void): void {
    if (type === 'ended') this.ended.push(fn);
  }
}

export class FakeStream {
  constructor(public tracks: FakeTrack[]) {}
  getVideoTracks() {
    return this.tracks;
  }
  getTracks() {
    return this.tracks;
  }
}

type Desc = { type: string; sdp: string };

export class FakeNet {
  /** false = os dois lados nunca se enxergam (redes diferentes). */
  reachable = true;
  connectDelayMs = 40;
  /** Quanto o outro lado demora para notar que a conexão fechou. */
  noticeMs = 1500;
  /** Sem caminho direto: quanto tempo até a conexão "falhar". */
  failAfterMs = 30000;
  readonly all: FakePC[] = [];
  readonly byId = new Map<string, FakePC>();

  /** Corta a rede: as conexões ao vivo ficam "desconectadas" (sem voltar). */
  cut(): void {
    for (const pc of this.all) if (pc.connectionState === 'connected') pc.setState('disconnected');
  }

  live(): FakePC[] {
    return this.all.filter((p) => p.connectionState === 'connected');
  }
}

let seq = 0;

export class FakePC {
  connectionState: RTCPeerConnectionState = 'new';
  localDescription: Desc | null = null;
  remoteDescription: Desc | null = null;
  onicecandidate: ((e: { candidate: { toJSON(): object } | null }) => void) | null = null;
  ontrack: ((e: { track: FakeTrack; streams: FakeStream[]; receiver: object }) => void) | null = null;
  onconnectionstatechange: (() => void) | null = null;
  readonly id = `pc${++seq}`;
  sent: FakeTrack | null = null;
  other: FakePC | null = null;
  closed = false;
  params: { encodings: { maxFramerate?: number; maxBitrate?: number }[]; degradationPreference?: string } = { encodings: [{}] };
  /** Trilha que chega do outro lado (a cópia "remota"). */
  remoteTrack: FakeTrack | null = null;

  constructor(
    private readonly net: FakeNet,
    public readonly config: RTCConfiguration,
  ) {
    net.all.push(this);
  }

  addTransceiver(track: FakeTrack, _init: { direction: string; streams: FakeStream[] }) {
    this.sent = track;
    const pc = this;
    return {
      sender: {
        getParameters: () => JSON.parse(JSON.stringify(pc.params)),
        setParameters: async (p: FakePC['params']) => {
          pc.params = p;
        },
        replaceTrack: async (t: FakeTrack) => {
          pc.sent = t;
        },
        getStats: async () => new Map([['o', { type: 'outbound-rtp', kind: 'video', frameWidth: 1280, frameHeight: 720, framesPerSecond: 30, qualityLimitationReason: 'none' }]]),
      },
      setCodecPreferences: () => undefined,
    };
  }

  async createOffer(): Promise<Desc> {
    this.net.byId.set(this.id, this);
    return { type: 'offer', sdp: `offer ${this.id}` };
  }

  async createAnswer(): Promise<Desc> {
    this.net.byId.set(this.id, this);
    return { type: 'answer', sdp: `answer ${this.id}` };
  }

  async setLocalDescription(d: Desc): Promise<void> {
    this.localDescription = d;
    setTimeout(() => {
      if (this.closed) return;
      this.onicecandidate?.({ candidate: { toJSON: () => ({ candidate: `candidate ${this.id}`, sdpMid: '0', sdpMLineIndex: 0 }) } });
      this.onicecandidate?.({ candidate: null });
    }, 1);
  }

  async setRemoteDescription(d: Desc): Promise<void> {
    this.remoteDescription = d;
    const peer = this.net.byId.get(d.sdp.split(' ')[1]);
    if (!peer) return;
    this.other = peer;
    peer.other = this;
    if (d.type === 'offer') {
      // Quem responde recebe a trilha já na oferta (sem imagem até conectar), como no navegador.
      const src = peer.sent!;
      this.remoteTrack = new FakeTrack(src.label, src.settings);
      const t = this.remoteTrack;
      this.ontrack?.({ track: t, streams: [new FakeStream([t])], receiver: {} });
      return;
    }
    // Resposta chegou ao celular: os dois tentam se ligar.
    const ans = peer;
    if (!this.net.reachable) {
      this.setState('connecting');
      ans.setState('connecting');
      setTimeout(() => {
        if (!this.closed) this.setState('failed');
        if (!ans.closed) ans.setState('failed');
      }, this.net.failAfterMs);
      return;
    }
    setTimeout(() => {
      if (this.closed || ans.closed) return;
      this.setState('connected');
      ans.setState('connected');
    }, this.net.connectDelayMs);
  }

  async addIceCandidate(): Promise<void> {}

  setState(s: RTCPeerConnectionState): void {
    if (this.closed && s !== 'closed') return;
    this.connectionState = s;
    this.onconnectionstatechange?.();
  }

  close(): void {
    if (this.closed) return;
    this.closed = true;
    this.connectionState = 'closed';
    this.remoteTrack?.stop();
    const o = this.other;
    if (o && !o.closed && o.connectionState === 'connected') setTimeout(() => o.setState('disconnected'), this.net.noticeMs);
  }
}

/** Construtor no formato do RTCPeerConnection, preso a uma rede falsa. */
export function fakeRtc(net: FakeNet): typeof RTCPeerConnection {
  return class extends FakePC {
    constructor(config: RTCConfiguration) {
      super(net, config);
    }
  } as unknown as typeof RTCPeerConnection;
}

/** getUserMedia falso: registra os pedidos e devolve uma câmera de 1280x720 a 30. */
export function fakeCamera(opts: { fail?: (c: MediaStreamConstraints, i: number) => Error | null } = {}) {
  const calls: MediaStreamConstraints[] = [];
  const tracks: FakeTrack[] = [];
  const getUserMedia = async (c: MediaStreamConstraints) => {
    calls.push(c);
    const err = opts.fail?.(c, calls.length - 1);
    if (err) throw err;
    const facing = ((c.video as MediaTrackConstraints).facingMode as { ideal: string }).ideal;
    const t = new FakeTrack(facing === 'user' ? 'camera 1, facing front' : 'camera 0, facing back');
    tracks.push(t);
    return new FakeStream([t]) as unknown as MediaStream;
  };
  return { calls, tracks, getUserMedia };
}

export function namedError(name: string, message = name): Error {
  const e = new Error(message);
  e.name = name;
  return e;
}
