import { makeId, makeRoomCode, isValidCode, normalizeCode } from './codes';
import type { NetMsg, RoomMsg } from './protocol';
import type { SignalChannel } from './signal';
import { DEFAULT_ICE } from './PeerLink';

/**
 * Câmera do celular pelo próprio site. O PC mostra um QR code com um código;
 * o celular abre o jogo com ?celular=CÓDIGO, liga a câmera e manda o vídeo
 * direto para o PC pela rede (WebRTC, como o VDO.Ninja). O canal das salas
 * (Supabase Realtime) só apresenta os dois lados e troca os dados da conexão;
 * o vídeo nunca passa por servidor. Sem conexão direta (redes diferentes que
 * bloqueiam), não há vídeo: o jogo avisa em vez de esconder.
 *
 * Quem começa a conexão é sempre o celular (ele manda a oferta); o PC só
 * responde. Os dois mandam "oi" de tempos em tempos enquanto esperam, então
 * tanto faz quem abre primeiro, e depois de uma queda (ou de recarregar a
 * página de um dos dois) o vídeo volta sozinho.
 */

/** Versão do protocolo da câmera do celular. */
export const PHONE_PROTOCOL = 1;

/** Tópico do canal de um código. */
export function phoneTopic(code: string): string {
  return `cam-${code}`;
}

/** Endereço que o celular abre: o mesmo site, com ?celular=CÓDIGO (e o canal local nos testes). */
export function phoneCamUrl(code: string, loc: { origin: string; pathname: string; search: string } = location): string {
  const q = new URLSearchParams({ celular: code });
  if (new URLSearchParams(loc.search).get('sinal') === 'local') q.set('sinal', 'local');
  return `${loc.origin}${loc.pathname}?${q.toString()}`;
}

/** Código da câmera do celular guardado no PC (o link do celular continua valendo depois de recarregar). */
const CODE_KEY = 'tta.celular.codigo';

function savedCode(): string | null {
  try {
    const c = normalizeCode(localStorage.getItem(CODE_KEY) ?? '');
    return isValidCode(c) ? c : null;
  } catch {
    return null;
  }
}

function saveCode(code: string): void {
  try {
    localStorage.setItem(CODE_KEY, code);
  } catch {
    /* sem armazenamento: o código muda ao recarregar */
  }
}

/** O que o celular informa da própria câmera (o vídeo que chega pela rede não traz isso). */
export interface PhoneInfo {
  w: number;
  h: number;
  fps: number;
  facing: string;
  label: string;
}

export interface PhoneCamOptions {
  /** RTCPeerConnection do navegador (os testes passam um falso). */
  rtc?: typeof RTCPeerConnection | null;
  iceServers?: RTCIceServer[];
  rand?: () => number;
  /** Tempo para a conexão direta sair depois de combinada (ms). */
  connectTimeoutMs?: number;
  /** Tempo "desconectado" até contar como queda (ms). */
  dropAfterMs?: number;
  /** Intervalo dos "oi" enquanto espera o outro lado (ms). */
  helloMs?: number;
  /** Código fixo (testes); sem ele, o PC reaproveita o guardado ou sorteia um. */
  code?: string;
}

function rtcOf(opts: PhoneCamOptions): typeof RTCPeerConnection | null {
  if (opts.rtc !== undefined) return opts.rtc;
  return typeof RTCPeerConnection !== 'undefined' ? RTCPeerConnection : null;
}

const CONNECT_TIMEOUT = 15000;
const DROP_AFTER = 4000;
const HELLO_EVERY = 2000;

export const NO_DIRECT =
  'Não deu para ligar o celular direto ao PC. Deixe os dois no mesmo Wi-Fi (o celular fora dos dados móveis) e tente de novo no celular.';

type Sdp = Extract<RoomMsg, { t: 'sdp' }>;
type Ice = Extract<RoomMsg, { t: 'ice' }>;

function closeQuietly(pc: RTCPeerConnection | null): void {
  try {
    pc?.close();
  } catch {
    /* já fechada */
  }
}

// ===================================================================== PC

export type PhoneHostState = 'desligado' | 'aguardando' | 'conectando' | 'ao-vivo' | 'caiu' | 'erro';

/**
 * Lado do PC: espera o celular no canal do código, responde a oferta dele e
 * recebe o vídeo. Continua ouvindo depois de uma queda: se o celular voltar
 * (ou abrir o link de novo), o vídeo volta sozinho.
 */
export class PhoneCamHost {
  state: PhoneHostState = 'desligado';
  error: string | null = null;
  readonly code: string;
  readonly myId: string;
  stream: MediaStream | null = null;
  info: PhoneInfo | null = null;
  private signal: SignalChannel | null = null;
  private unsub: (() => void) | null = null;
  private pc: RTCPeerConnection | null = null;
  private phoneId: string | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private listeners = new Set<() => void>();
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private dropTimer: ReturnType<typeof setTimeout> | null = null;
  private helloTimer: ReturnType<typeof setInterval> | null = null;

  constructor(
    private readonly makeSignal: () => SignalChannel,
    private readonly opts: PhoneCamOptions = {},
  ) {
    const rand = opts.rand ?? Math.random;
    this.code = opts.code ?? savedCode() ?? makeRoomCode(rand);
    if (!opts.code) saveCode(this.code);
    this.myId = makeId(rand);
  }

  /** Link que o celular abre (o QR code mostra este endereço). */
  get url(): string {
    return phoneCamUrl(this.code);
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  private set(s: PhoneHostState, error: string | null = null): void {
    this.state = s;
    this.error = error;
    this.emit();
  }

  /** Abre o canal do código e espera o celular (não faz nada se já estiver aberto). */
  async open(): Promise<void> {
    if (this.signal && (this.signal.state === 'conectado' || this.signal.state === 'conectando')) return;
    this.signal?.close();
    this.unsub?.();
    const sig = this.makeSignal();
    this.signal = sig;
    this.unsub = sig.onMessage((m) => this.onSignal(m));
    if (this.state !== 'ao-vivo' && this.state !== 'conectando') this.set('aguardando');
    try {
      await sig.join(phoneTopic(this.code));
    } catch (err) {
      const msg = 'Não deu para falar com o servidor que apresenta o celular ao PC. ' + ((err as Error)?.message ?? '');
      if (this.signal === sig) this.set('erro', msg.trim());
      throw new Error(msg.trim());
    }
    this.hello();
    if (!this.helloTimer) this.helloTimer = setInterval(() => this.state === 'aguardando' && this.hello(), this.opts.helloMs ?? HELLO_EVERY);
  }

  private hello(to?: string): void {
    this.signal?.send({ t: 'cam-hello', from: this.myId, role: 'pc', to, v: PHONE_PROTOCOL });
  }

  /** Passa a ouvir este celular (novo, ou o mesmo recomeçando): descarta a conexão anterior. */
  private adopt(id: string): void {
    this.closePeer();
    this.pendingIce = [];
    this.phoneId = id;
    this.stream = null;
    this.info = null;
    this.set('conectando');
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.phoneId === id && this.state === 'conectando') this.fail();
    }, this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT);
  }

  private onSignal(m: NetMsg): void {
    if (m.from === this.myId) return;
    if (m.t === 'cam-hello') {
      if (m.role !== 'celular' || (m.to && m.to !== this.myId)) return;
      if (m.v !== PHONE_PROTOCOL) {
        this.set('erro', 'O celular está com outra versão do jogo. Recarregue a página no celular e no PC.');
        return;
      }
      if (m.from !== this.phoneId) {
        // Já recebendo de outro celular (ou de outra aba): este espera; se o atual cair, ele entra.
        if (this.state === 'ao-vivo') return;
        this.adopt(m.from);
      }
      this.hello(m.from);
      return;
    }
    if (m.t === 'sdp') {
      if (m.to !== this.myId || m.sdp.type !== 'offer') return;
      if (m.from !== this.phoneId && this.state === 'ao-vivo') return;
      // Oferta nova (celular novo ou o mesmo recomeçando depois de uma queda que só ele viu).
      this.adopt(m.from);
      void this.answer(m);
      return;
    }
    if (m.from !== this.phoneId) return;
    if (m.t === 'ice') {
      if (m.to !== this.myId || !m.c) return;
      const c = m.c as RTCIceCandidateInit;
      if (this.pc?.remoteDescription) void this.pc.addIceCandidate(c).catch(() => undefined);
      else this.pendingIce.push(c);
    } else if (m.t === 'cam-info') {
      if (m.to !== this.myId) return;
      this.info = { w: m.w, h: m.h, fps: m.fps, facing: m.facing, label: m.label };
      this.emit();
    } else if (m.t === 'cam-bye') {
      if (!m.to || m.to === this.myId) this.drop('O celular desligou a câmera. Toque em "Ligar câmera" no celular para voltar.');
    }
  }

  private async answer(m: Sdp): Promise<void> {
    const RTC = rtcOf(this.opts);
    if (!RTC) {
      this.set('erro', 'Este navegador não faz conexão direta (WebRTC). Use o Chrome ou o Edge atualizados no PC.');
      return;
    }
    const pc = new RTC({ iceServers: this.opts.iceServers ?? DEFAULT_ICE });
    this.pc = pc;
    const phone = m.from;
    let connected = false;
    pc.onicecandidate = (e) => {
      if (this.pc !== pc) return;
      this.signal?.send({ t: 'ice', from: this.myId, to: phone, c: e.candidate ? (e.candidate.toJSON() as Ice['c']) : null });
    };
    pc.ontrack = (e) => {
      if (this.pc !== pc) return;
      // Sem fila de espera no vídeo: cada quadro vai para a análise assim que chega.
      const r = e.receiver as RTCRtpReceiver & { jitterBufferTarget?: number | null; playoutDelayHint?: number | null };
      try {
        r.jitterBufferTarget = 0;
      } catch {
        /* navegador sem essa opção */
      }
      try {
        r.playoutDelayHint = 0;
      } catch {
        /* navegador sem essa opção */
      }
      this.stream = e.streams[0] ?? new MediaStream([e.track]);
      e.track.addEventListener('ended', () => this.pc === pc && this.drop('O vídeo do celular parou. Toque em "Ligar câmera" no celular para voltar.'));
      this.maybeLive();
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        connected = true;
        if (this.dropTimer) clearTimeout(this.dropTimer);
        this.dropTimer = null;
        this.maybeLive();
      } else if (st === 'failed') {
        if (connected) this.drop('A conexão com o celular caiu. Ele tenta voltar sozinho; se não voltar, veja o Wi-Fi do celular.');
        else this.fail();
      } else if (st === 'disconnected' && !this.dropTimer) {
        this.dropTimer = setTimeout(() => {
          this.dropTimer = null;
          if (this.pc === pc && pc.connectionState !== 'connected') this.drop('A conexão com o celular caiu. Ele tenta voltar sozinho; se não voltar, veja o Wi-Fi do celular.');
        }, this.opts.dropAfterMs ?? DROP_AFTER);
      }
    };
    try {
      await pc.setRemoteDescription(m.sdp as RTCSessionDescriptionInit);
      for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
      const a = await pc.createAnswer();
      await pc.setLocalDescription(a);
      const d = pc.localDescription;
      if (d && this.pc === pc) this.signal?.send({ t: 'sdp', from: this.myId, to: phone, sdp: { type: d.type, sdp: d.sdp } });
    } catch (err) {
      if (this.pc === pc) this.set('erro', 'Não deu para combinar o vídeo com o celular: ' + String((err as Error)?.message ?? err));
    }
  }

  private maybeLive(): void {
    if (!this.stream || this.pc?.connectionState !== 'connected' || this.state === 'ao-vivo') return;
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.connectTimer = null;
    this.set('ao-vivo');
  }

  private fail(): void {
    this.closePeer();
    this.stream = null;
    this.phoneId = null;
    this.set('erro', NO_DIRECT);
  }

  private drop(msg: string): void {
    this.closePeer();
    this.stream = null;
    this.phoneId = null;
    this.set('caiu', msg);
  }

  private closePeer(): void {
    if (this.connectTimer) clearTimeout(this.connectTimer);
    if (this.dropTimer) clearTimeout(this.dropTimer);
    this.connectTimer = this.dropTimer = null;
    const pc = this.pc;
    this.pc = null;
    closeQuietly(pc);
  }

  /**
   * Fecha tudo. `sayBye` avisa o celular para parar (o jogador trocou de
   * câmera); sem o aviso (página fechando), o celular fica esperando e volta
   * sozinho quando o jogo abrir de novo no PC.
   */
  close(sayBye = true): void {
    if (sayBye && this.phoneId && this.signal?.state === 'conectado') this.signal.send({ t: 'cam-bye', from: this.myId, to: this.phoneId });
    if (this.helloTimer) clearInterval(this.helloTimer);
    this.helloTimer = null;
    this.closePeer();
    this.unsub?.();
    this.unsub = null;
    this.signal?.close();
    this.signal = null;
    this.stream = null;
    this.info = null;
    this.phoneId = null;
    this.set('desligado');
  }
}

// ===================================================================== celular

export type PhoneSenderState = 'desligado' | 'abrindo-camera' | 'aguardando-pc' | 'conectando' | 'transmitindo' | 'caiu' | 'parado' | 'erro';
export type Facing = 'environment' | 'user';

export interface PhoneSenderOptions extends PhoneCamOptions {
  getUserMedia?: (c: MediaStreamConstraints) => Promise<MediaStream>;
  /** Para de chamar o PC depois deste tempo esperando (ms); padrão 10 minutos. */
  waitLimitMs?: number;
  now?: () => number;
}

/**
 * Pedidos da câmera do celular, do melhor para o mais simples: 1280x720 e até
 * 60 quadros, primeiro exigindo pelo menos 24 (o jogo prefere quadros a
 * pixels); se a câmera não tiver modo assim, sem o mínimo.
 */
export function phoneConstraints(facing: Facing): MediaStreamConstraints[] {
  const base = { facingMode: { ideal: facing }, width: { ideal: 1280 }, height: { ideal: 720 } };
  return [
    { audio: false, video: { ...base, frameRate: { min: 24, ideal: 60 } } },
    { audio: false, video: { ...base, frameRate: { ideal: 60 } } },
    { audio: false, video: { facingMode: { ideal: facing } } },
  ];
}

/** Prefere H.264 (codificado pelo próprio chip do celular), depois VP8. */
function preferH264(tr: RTCRtpTransceiver): void {
  const caps = typeof RTCRtpSender !== 'undefined' ? RTCRtpSender.getCapabilities?.('video') : null;
  if (!caps || typeof tr.setCodecPreferences !== 'function') return;
  const rank = (c: { mimeType: string }) => (/h264/i.test(c.mimeType) ? 0 : /vp8/i.test(c.mimeType) ? 1 : 2);
  try {
    tr.setCodecPreferences([...caps.codecs].sort((a, b) => rank(a) - rank(b)));
  } catch {
    /* fica a ordem do navegador */
  }
}

/**
 * Lado do celular: liga a câmera, entra no canal do código e manda o vídeo
 * para o PC que responder. Mantém a taxa de quadros quando a rede aperta
 * (baixa a resolução antes), porque para rastrear golpes quadros valem mais.
 */
export class PhoneCamSender {
  state: PhoneSenderState = 'desligado';
  error: string | null = null;
  stream: MediaStream | null = null;
  facing: Facing = 'environment';
  readonly myId: string;
  private signal: SignalChannel | null = null;
  private unsub: (() => void) | null = null;
  private pc: RTCPeerConnection | null = null;
  private sender: RTCRtpSender | null = null;
  private pcId: string | null = null;
  private pendingIce: RTCIceCandidateInit[] = [];
  private listeners = new Set<() => void>();
  private helloTimer: ReturnType<typeof setInterval> | null = null;
  private dropTimer: ReturnType<typeof setTimeout> | null = null;
  private connectTimer: ReturnType<typeof setTimeout> | null = null;
  private waitSince = 0;

  constructor(
    readonly code: string,
    private readonly makeSignal: () => SignalChannel,
    private readonly opts: PhoneSenderOptions = {},
  ) {
    this.myId = makeId(opts.rand ?? Math.random);
  }

  onChange(cb: () => void): () => void {
    this.listeners.add(cb);
    return () => this.listeners.delete(cb);
  }

  private emit(): void {
    for (const l of [...this.listeners]) l();
  }

  private set(s: PhoneSenderState, error: string | null = null): void {
    this.state = s;
    this.error = error;
    this.emit();
  }

  private now(): number {
    return (this.opts.now ?? Date.now)();
  }

  private async openCamera(facing: Facing): Promise<MediaStream> {
    const gum = this.opts.getUserMedia ?? ((c: MediaStreamConstraints) => navigator.mediaDevices.getUserMedia(c));
    const tries = phoneConstraints(facing);
    let s: MediaStream | null = null;
    for (let i = 0; i < tries.length && !s; i++) {
      try {
        s = await gum(tries[i]);
      } catch (err) {
        // Só tenta o próximo pedido se a câmera não tiver modo para este.
        if ((err as { name?: string }).name !== 'OverconstrainedError' || i === tries.length - 1) throw err;
      }
    }
    if (!s) throw new Error('Nenhuma câmera respondeu.');
    const t = s.getVideoTracks()[0] as (MediaStreamTrack & { contentHint?: string }) | undefined;
    if (t && 'contentHint' in t) t.contentHint = 'motion';
    return s;
  }

  private stopTracks(): void {
    this.stream?.getTracks().forEach((t) => t.stop());
  }

  /**
   * Liga a câmera (se ainda não estiver ligada) e chama o PC. Precisa de um
   * toque do jogador antes, por causa da permissão. Serve também para tentar
   * de novo depois de um erro ou de parar.
   */
  async start(): Promise<void> {
    const track = this.stream?.getVideoTracks()[0];
    if (!track || track.readyState === 'ended') {
      this.set('abrindo-camera');
      this.stopTracks();
      this.stream = null;
      try {
        this.stream = await this.openCamera(this.facing);
      } catch (err) {
        this.set('erro', cameraErrorText(err));
        throw err;
      }
    }
    if (!this.signal || (this.signal.state !== 'conectado' && this.signal.state !== 'conectando')) {
      this.signal?.close();
      this.unsub?.();
      const sig = this.makeSignal();
      this.signal = sig;
      this.unsub = sig.onMessage((m) => this.onSignal(m));
      try {
        await sig.join(phoneTopic(this.code));
      } catch (err) {
        const msg = 'Não deu para falar com o servidor que apresenta o celular ao PC. ' + ((err as Error)?.message ?? '');
        this.set('erro', msg.trim());
        throw new Error(msg.trim());
      }
    }
    this.closePeer();
    this.pcId = null;
    this.wait('aguardando-pc');
    if (!this.helloTimer) this.helloTimer = setInterval(() => this.tickHello(), this.opts.helloMs ?? HELLO_EVERY);
  }

  private wait(s: 'aguardando-pc' | 'caiu', msg: string | null = null): void {
    this.waitSince = this.now();
    this.set(s, msg);
    this.hello();
  }

  private tickHello(): void {
    if (this.state !== 'aguardando-pc' && this.state !== 'caiu') return;
    if (this.now() - this.waitSince > (this.opts.waitLimitMs ?? 10 * 60 * 1000)) {
      this.park('O PC não apareceu em 10 minutos, então a câmera foi desligada. Abra o jogo no PC e toque em "Ligar câmera".');
      return;
    }
    this.hello();
  }

  private hello(): void {
    this.signal?.send({ t: 'cam-hello', from: this.myId, role: 'celular', v: PHONE_PROTOCOL });
  }

  /** Para de chamar e desliga a câmera (economiza bateria), esperando um toque para voltar. */
  private park(msg: string): void {
    this.closePeer();
    this.pcId = null;
    this.stopTracks();
    this.stream = null;
    this.set('parado', msg);
  }

  private onSignal(m: NetMsg): void {
    if (m.from === this.myId) return;
    if (m.t === 'cam-hello') {
      if (m.role !== 'pc' || (m.to && m.to !== this.myId)) return;
      const waiting = this.state === 'aguardando-pc' || this.state === 'caiu';
      const busy = this.state === 'conectando' || this.state === 'transmitindo';
      if (!waiting && !(busy && m.from !== this.pcId)) return;
      if (m.v !== PHONE_PROTOCOL) {
        this.set('erro', 'O PC está com outra versão do jogo. Recarregue a página no PC e no celular.');
        return;
      }
      // PC esperando, ou um PC novo (a página do jogo recarregou): oferece o vídeo para ele.
      this.pcId = m.from;
      void this.offer();
      return;
    }
    if (m.from !== this.pcId) return;
    if (m.t === 'sdp') {
      if (m.to !== this.myId || m.sdp.type !== 'answer' || !this.pc) return;
      const pc = this.pc;
      void pc
        .setRemoteDescription(m.sdp as RTCSessionDescriptionInit)
        .then(async () => {
          for (const c of this.pendingIce.splice(0)) await pc.addIceCandidate(c).catch(() => undefined);
        })
        .catch((err: Error) => this.pc === pc && this.set('erro', 'O PC recusou o vídeo: ' + err.message));
    } else if (m.t === 'ice') {
      if (m.to !== this.myId || !m.c) return;
      const c = m.c as RTCIceCandidateInit;
      if (this.pc?.remoteDescription) void this.pc.addIceCandidate(c).catch(() => undefined);
      else this.pendingIce.push(c);
    } else if (m.t === 'cam-bye') {
      if (!m.to || m.to === this.myId) this.park('O PC parou de usar a câmera do celular (trocou de câmera ou saiu). Toque em "Ligar câmera" para voltar.');
    }
  }

  private async offer(): Promise<void> {
    const RTC = rtcOf(this.opts);
    const stream = this.stream;
    const track = stream?.getVideoTracks()[0];
    if (!RTC) {
      this.set('erro', 'Este navegador não faz conexão direta (WebRTC). Use o Chrome (Android) ou o Safari (iPhone) atualizados.');
      return;
    }
    if (!stream || !track || track.readyState === 'ended') {
      this.closePeer();
      this.set('erro', 'A câmera do celular desligou. Toque em "Ligar câmera" de novo.');
      return;
    }
    this.closePeer();
    this.pendingIce = [];
    const pc = new RTC({ iceServers: this.opts.iceServers ?? DEFAULT_ICE });
    this.pc = pc;
    const to = this.pcId!;
    let connected = false;
    const tr = pc.addTransceiver(track, { direction: 'sendonly', streams: [stream] });
    this.sender = tr.sender;
    preferH264(tr);
    pc.onicecandidate = (e) => {
      if (this.pc !== pc) return;
      this.signal?.send({ t: 'ice', from: this.myId, to, c: e.candidate ? (e.candidate.toJSON() as Ice['c']) : null });
    };
    pc.onconnectionstatechange = () => {
      if (this.pc !== pc) return;
      const st = pc.connectionState;
      if (st === 'connected') {
        connected = true;
        if (this.connectTimer) clearTimeout(this.connectTimer);
        if (this.dropTimer) clearTimeout(this.dropTimer);
        this.connectTimer = this.dropTimer = null;
        void this.tune();
        this.sendInfo();
        this.set('transmitindo');
      } else if (st === 'failed') {
        this.closePeer();
        if (connected) this.wait('caiu', 'A conexão com o PC caiu. Tentando de novo...');
        else this.set('erro', NO_DIRECT);
      } else if (st === 'disconnected' && !this.dropTimer) {
        this.dropTimer = setTimeout(() => {
          this.dropTimer = null;
          if (this.pc === pc && pc.connectionState !== 'connected') {
            this.closePeer();
            this.wait('caiu', 'A conexão com o PC caiu. Tentando de novo...');
          }
        }, this.opts.dropAfterMs ?? DROP_AFTER);
      }
    };
    this.set('conectando');
    this.connectTimer = setTimeout(() => {
      this.connectTimer = null;
      if (this.pc === pc && !connected) {
        this.closePeer();
        this.set('erro', NO_DIRECT);
      }
    }, this.opts.connectTimeoutMs ?? CONNECT_TIMEOUT);
    try {
      const o = await pc.createOffer();
      await pc.setLocalDescription(o);
      const d = pc.localDescription;
      if (d && this.pc === pc) this.signal?.send({ t: 'sdp', from: this.myId, to, sdp: { type: d.type, sdp: d.sdp } });
    } catch (err) {
      if (this.pc === pc) this.set('erro', 'Não deu para preparar o vídeo: ' + String((err as Error)?.message ?? err));
    }
  }

  /** Libera até 60 quadros e 6 Mbit/s e mantém os quadros quando a rede aperta (a resolução cai antes). */
  private async tune(): Promise<void> {
    const s = this.sender;
    if (!s || typeof s.getParameters !== 'function') return;
    try {
      const p = s.getParameters();
      if (!p.encodings?.length) p.encodings = [{}];
      p.encodings[0].maxFramerate = 60;
      p.encodings[0].maxBitrate = 6_000_000;
      await s.setParameters(p);
    } catch {
      /* fica o padrão do navegador */
    }
    try {
      const p = s.getParameters() as RTCRtpSendParameters & { degradationPreference?: string };
      p.degradationPreference = 'maintain-framerate';
      await s.setParameters(p);
    } catch {
      /* o "motion" da trilha já pede isso ao navegador */
    }
  }

  private sendInfo(): void {
    const t = this.stream?.getVideoTracks()[0];
    if (!t || !this.pcId) return;
    const st = t.getSettings();
    this.signal?.send({ t: 'cam-info', from: this.myId, to: this.pcId, w: st.width ?? 0, h: st.height ?? 0, fps: st.frameRate ?? 0, facing: this.facing, label: t.label || 'Câmera do celular' });
  }

  /** Troca entre a câmera de trás e a da frente sem derrubar a conexão. */
  async switchCamera(): Promise<void> {
    await this.reopen(this.facing === 'environment' ? 'user' : 'environment');
  }

  /**
   * A câmera parou sozinha (o celular desliga a câmera de páginas em segundo
   * plano)? Liga de novo e continua mandando pela mesma conexão.
   */
  async recoverCamera(): Promise<void> {
    if (this.state === 'desligado' || this.state === 'parado' || this.state === 'abrindo-camera') return;
    const t = this.stream?.getVideoTracks()[0];
    if (t && t.readyState !== 'ended') return;
    await this.reopen(this.facing);
  }

  private async reopen(facing: Facing): Promise<void> {
    let fresh: MediaStream;
    try {
      // Alguns celulares só abrem uma câmera por vez: solta a atual antes.
      this.stopTracks();
      fresh = await this.openCamera(facing);
    } catch (err) {
      this.set('erro', cameraErrorText(err));
      return;
    }
    this.facing = facing;
    this.stream = fresh;
    const track = fresh.getVideoTracks()[0];
    if (this.sender && track) await this.sender.replaceTrack(track).catch(() => undefined);
    this.sendInfo();
    this.emit();
  }

  /** O que está saindo de fato (resolução e quadros por segundo enviados), para mostrar no celular. */
  async sending(): Promise<{ w: number; h: number; fps: number; limit: string } | null> {
    if (!this.sender || typeof this.sender.getStats !== 'function') return null;
    try {
      const report = await this.sender.getStats();
      let out: { w: number; h: number; fps: number; limit: string } | null = null;
      report.forEach((r: { type?: string; kind?: string; frameWidth?: number; frameHeight?: number; framesPerSecond?: number; qualityLimitationReason?: string }) => {
        if (r.type === 'outbound-rtp' && r.kind === 'video') out = { w: r.frameWidth ?? 0, h: r.frameHeight ?? 0, fps: r.framesPerSecond ?? 0, limit: r.qualityLimitationReason ?? 'none' };
      });
      return out;
    } catch {
      return null;
    }
  }

  private closePeer(): void {
    if (this.dropTimer) clearTimeout(this.dropTimer);
    if (this.connectTimer) clearTimeout(this.connectTimer);
    this.dropTimer = this.connectTimer = null;
    const pc = this.pc;
    this.pc = null;
    this.sender = null;
    closeQuietly(pc);
  }

  /** Para de mandar, desliga a câmera e avisa o PC. */
  close(): void {
    if (this.signal?.state === 'conectado') this.signal.send({ t: 'cam-bye', from: this.myId, to: this.pcId ?? undefined });
    if (this.helloTimer) clearInterval(this.helloTimer);
    this.helloTimer = null;
    this.closePeer();
    this.unsub?.();
    this.unsub = null;
    this.signal?.close();
    this.signal = null;
    this.pcId = null;
    this.stopTracks();
    this.stream = null;
    this.set('desligado');
  }
}

/** Erro da câmera do celular em português (sem as dicas de webcam do PC). */
export function cameraErrorText(err: unknown): string {
  const name = (err as { name?: string })?.name ?? '';
  if (typeof window !== 'undefined' && window.isSecureContext === false) return 'A câmera só funciona em página segura (https). Abra o link do QR code.';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'O celular bloqueou a câmera. Permita a câmera para este site no navegador (cadeado ao lado do endereço) e toque em "Ligar câmera" de novo.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Nenhuma câmera encontrada neste aparelho.';
    case 'NotReadableError':
    case 'AbortError':
      return 'A câmera está sendo usada por outro app. Feche o outro app e tente de novo.';
    default:
      return 'Não foi possível ligar a câmera: ' + String((err as Error)?.message ?? err);
  }
}
