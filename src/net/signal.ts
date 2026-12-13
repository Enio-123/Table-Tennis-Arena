import type { NetMsg } from './protocol';

export type SignalState = 'desligado' | 'conectando' | 'conectado' | 'erro';

/**
 * Canal da sala: todos que entram no mesmo tópico recebem as mensagens dos
 * outros (nunca as próprias). Serve para achar o outro jogador, trocar os
 * dados da conexão direta e, quando ela não sai, retransmitir a partida.
 */
export interface SignalChannel {
  readonly kind: 'servidor' | 'local' | 'memoria';
  state: SignalState;
  error: string | null;
  join(topic: string): Promise<void>;
  send(msg: NetMsg): void;
  onMessage(cb: (msg: NetMsg) => void): () => void;
  onState(cb: (s: SignalState) => void): () => void;
  close(): void;
}

abstract class BaseSignal {
  state: SignalState = 'desligado';
  error: string | null = null;
  protected readonly msgListeners = new Set<(m: NetMsg) => void>();
  protected readonly stateListeners = new Set<(s: SignalState) => void>();

  onMessage(cb: (msg: NetMsg) => void): () => void {
    this.msgListeners.add(cb);
    return () => this.msgListeners.delete(cb);
  }

  onState(cb: (s: SignalState) => void): () => void {
    this.stateListeners.add(cb);
    return () => this.stateListeners.delete(cb);
  }

  protected setState(s: SignalState, error: string | null = null): void {
    this.state = s;
    this.error = error;
    for (const l of this.stateListeners) l(s);
  }

  protected deliver(m: unknown): void {
    if (!m || typeof m !== 'object' || typeof (m as { t?: unknown }).t !== 'string') return;
    for (const l of [...this.msgListeners]) l(m as NetMsg);
  }
}

/** Limite de envio por segundo (o plano gratuito do Supabase conta mensagens enviadas e entregues). */
const MAX_SENDS_PER_SECOND = 30;

/**
 * Supabase Realtime (canal público, só "broadcast", sem tabelas), falando o
 * protocolo Phoenix direto pelo WebSocket. Nada fica gravado no servidor.
 */
export class SupabaseSignal extends BaseSignal implements SignalChannel {
  readonly kind = 'servidor' as const;
  private ws: WebSocket | null = null;
  private ref = 0;
  private joinRef = '';
  private topic = '';
  private heartbeat: ReturnType<typeof setInterval> | null = null;
  private queue: NetMsg[] = [];
  private sends: number[] = [];
  dropped = 0;

  constructor(
    private readonly url: string,
    private readonly key: string,
    private readonly WS: typeof WebSocket = WebSocket,
  ) {
    super();
  }

  join(topic: string): Promise<void> {
    this.topic = `realtime:${topic}`;
    this.setState('conectando');
    return new Promise<void>((resolve, reject) => {
      let settled = false;
      const fail = (msg: string) => {
        if (settled) return;
        settled = true;
        clearTimeout(timer);
        this.cleanup();
        this.setState('erro', msg);
        reject(new Error(msg));
      };
      const timer = setTimeout(() => fail('O servidor das salas não respondeu. Verifique a internet e tente de novo.'), 12000);
      const wsUrl = `${this.url.replace(/^http/, 'ws')}/realtime/v1/websocket?apikey=${encodeURIComponent(this.key)}&vsn=1.0.0`;
      let ws: WebSocket;
      try {
        ws = new this.WS(wsUrl);
      } catch (err) {
        fail('Não foi possível abrir a conexão com o servidor das salas: ' + String(err));
        return;
      }
      this.ws = ws;
      ws.onopen = () => {
        this.joinRef = String(++this.ref);
        this.raw({
          topic: this.topic,
          event: 'phx_join',
          payload: { config: { broadcast: { ack: false, self: false }, presence: { key: '' }, private: false }, access_token: this.key },
          ref: this.joinRef,
          join_ref: this.joinRef,
        });
        this.heartbeat = setInterval(() => this.raw({ topic: 'phoenix', event: 'heartbeat', payload: {}, ref: String(++this.ref) }), 25000);
      };
      ws.onmessage = (e: MessageEvent) => {
        let m: { topic?: string; event?: string; ref?: string | null; payload?: { status?: string; response?: { reason?: string }; payload?: unknown; message?: string } };
        try {
          m = JSON.parse(String(e.data));
        } catch {
          return;
        }
        if (m.topic !== this.topic) return;
        if (m.event === 'phx_reply' && m.ref === this.joinRef) {
          if (m.payload?.status === 'ok') {
            if (settled) return;
            settled = true;
            clearTimeout(timer);
            this.setState('conectado');
            const q = this.queue.splice(0);
            for (const msg of q) this.send(msg);
            resolve();
          } else fail('O servidor recusou a sala: ' + (m.payload?.response?.reason ?? 'erro desconhecido'));
        } else if (m.event === 'broadcast') {
          this.deliver(m.payload?.payload);
        } else if (m.event === 'phx_close' || m.event === 'phx_error' || (m.event === 'system' && m.payload?.status === 'error')) {
          const why = m.payload?.message ?? 'canal fechado';
          if (!settled) fail('O servidor fechou a sala: ' + why);
          else this.setState('erro', 'O servidor das salas fechou o canal (' + why + ').');
        }
      };
      ws.onerror = () => {
        if (!settled) fail('Não foi possível conectar ao servidor das salas.');
      };
      ws.onclose = () => {
        if (!settled) fail('A conexão com o servidor das salas foi fechada.');
        else if (this.state === 'conectado') this.setState('erro', 'A conexão com o servidor das salas caiu.');
        this.cleanup();
      };
    });
  }

  private raw(frame: object): void {
    if (this.ws && this.ws.readyState === 1) this.ws.send(JSON.stringify(frame));
  }

  send(msg: NetMsg): void {
    if (this.state === 'conectando') {
      this.queue.push(msg);
      return;
    }
    if (this.state !== 'conectado') return;
    const now = Date.now();
    while (this.sends.length && now - this.sends[0] > 1000) this.sends.shift();
    if (this.sends.length >= MAX_SENDS_PER_SECOND) {
      this.dropped++;
      return;
    }
    this.sends.push(now);
    this.raw({ topic: this.topic, event: 'broadcast', payload: { type: 'broadcast', event: 'm', payload: msg }, ref: String(++this.ref), join_ref: this.joinRef });
  }

  private cleanup(): void {
    if (this.heartbeat) clearInterval(this.heartbeat);
    this.heartbeat = null;
  }

  close(): void {
    this.cleanup();
    if (this.ws && this.ws.readyState <= 1) {
      this.raw({ topic: this.topic, event: 'phx_leave', payload: {}, ref: String(++this.ref), join_ref: this.joinRef });
      this.ws.close();
    }
    this.ws = null;
    this.setState('desligado');
  }
}

/** Duas abas do mesmo navegador (teste local, sem internet). */
export class BroadcastSignal extends BaseSignal implements SignalChannel {
  readonly kind = 'local' as const;
  private bc: BroadcastChannel | null = null;

  join(topic: string): Promise<void> {
    this.bc = new BroadcastChannel(`tta-${topic}`);
    this.bc.onmessage = (e) => this.deliver(e.data);
    this.setState('conectado');
    return Promise.resolve();
  }

  send(msg: NetMsg): void {
    this.bc?.postMessage(msg);
  }

  close(): void {
    this.bc?.close();
    this.bc = null;
    this.setState('desligado');
  }
}

/** Agendador usado pela rede em memória (os testes controlam o relógio). */
export type Scheduler = (fn: () => void, delayMs: number) => void;

/** Rede em memória para os testes automáticos (com atraso e perda opcionais). */
export class MemoryHub {
  private topics = new Map<string, Set<MemorySignal>>();
  latencyMs = 0;
  loss = 0;
  constructor(public schedule: Scheduler = (fn, ms) => void setTimeout(fn, ms), private rand: () => number = Math.random) {}

  add(topic: string, s: MemorySignal): void {
    if (!this.topics.has(topic)) this.topics.set(topic, new Set());
    this.topics.get(topic)!.add(s);
  }

  remove(topic: string, s: MemorySignal): void {
    this.topics.get(topic)?.delete(s);
  }

  post(topic: string, from: MemorySignal, msg: NetMsg): void {
    const copy = JSON.parse(JSON.stringify(msg)) as NetMsg;
    for (const s of this.topics.get(topic) ?? []) {
      if (s === from) continue;
      if (this.loss > 0 && this.rand() < this.loss) continue;
      this.schedule(() => s.receive(copy), this.latencyMs);
    }
  }
}

export class MemorySignal extends BaseSignal implements SignalChannel {
  readonly kind = 'memoria' as const;
  private topic = '';
  constructor(private readonly hub: MemoryHub) {
    super();
  }

  join(topic: string): Promise<void> {
    this.topic = topic;
    this.hub.add(topic, this);
    this.setState('conectado');
    return Promise.resolve();
  }

  send(msg: NetMsg): void {
    if (this.state === 'conectado') this.hub.post(this.topic, this, msg);
  }

  receive(msg: NetMsg): void {
    if (this.state === 'conectado') this.deliver(msg);
  }

  close(): void {
    this.hub.remove(this.topic, this);
    this.setState('desligado');
  }
}
