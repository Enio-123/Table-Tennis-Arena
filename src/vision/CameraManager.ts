/**
 * Webcam: permissão, escolha do dispositivo, resolução e taxa de quadros
 * medidas de verdade. Os erros são traduzidos para mensagens claras e nunca
 * escondidos.
 */
export type CameraState = 'parada' | 'iniciando' | 'ao-vivo' | 'erro';

/** Id da câmera do celular (pelo QR code), no lugar do deviceId de uma webcam. */
export const PHONE_CAMERA_ID = 'celular';

export interface CameraDevice {
  id: string;
  label: string;
}

/** Modo combinado entre o navegador e a câmera (resolução e quadros por segundo prometidos). */
export interface CameraMode {
  width: number;
  height: number;
  frameRate: number;
}

/** Faixa do tempo de exposição manual que a câmera aceita (unidade do navegador: 100 µs). */
export interface ExposureRange {
  min: number;
  max: number;
  step: number;
}

/**
 * Pedidos à câmera, do melhor para o mais simples. Primeiro exige pelo menos
 * 24 quadros/s (muita webcam tem 1280x720 só a 15 e 30 em resolução menor; o
 * jogo prefere 30 quadros a mais pixels). Se a câmera não tiver nenhum modo
 * assim, volta ao pedido antigo e, por fim, ao padrão do navegador.
 */
export const CAMERA_REQUESTS: MediaTrackConstraints[] = [
  { width: { min: 640, ideal: 1280 }, height: { min: 360, ideal: 720 }, frameRate: { min: 24, ideal: 60 } },
  { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } },
  {},
];

/** Tempo de exposição que ainda cabe em um quadro a `fps` (o maior permitido, um pouco abaixo do limite). */
export function exposureFor(fps: number, r: ExposureRange): number {
  let v = Math.min(r.max, (10000 / Math.max(1, fps)) * 0.95);
  if (r.step > 0) v = r.min + Math.floor((v - r.min) / r.step + 1e-6) * r.step;
  return Math.max(r.min, v);
}

/** Marca (no navegador) que a exposição foi travada pelo jogo: se a página fechar travada, a próxima abertura destrava. */
const LOCK_KEY = 'tta.camera.exposicaoTravada';

function lockMark(on: boolean): void {
  try {
    if (on) localStorage.setItem(LOCK_KEY, '1');
    else localStorage.removeItem(LOCK_KEY);
  } catch {
    /* sem armazenamento: só não lembra */
  }
}

function lockMarked(): boolean {
  try {
    return localStorage.getItem(LOCK_KEY) === '1';
  } catch {
    return false;
  }
}

export function describeCameraError(err: unknown): string {
  const name = (err as { name?: string })?.name ?? '';
  if (typeof window !== 'undefined' && !window.isSecureContext) return 'A câmera só funciona em página segura (https). Abra o jogo pelo endereço https.';
  switch (name) {
    case 'NotAllowedError':
    case 'SecurityError':
      return 'O navegador bloqueou a câmera. Clique no ícone de câmera na barra de endereço, permita o acesso e tente de novo.';
    case 'NotFoundError':
    case 'OverconstrainedError':
      return 'Nenhuma câmera foi encontrada neste PC. Conecte uma webcam ou use o celular como câmera (QR code).';
    case 'NotReadableError':
    case 'AbortError':
      return 'A câmera está sendo usada por outro programa (Discord, OBS, outra aba). Feche o outro programa e tente de novo.';
    default:
      return 'Não foi possível abrir a câmera: ' + String((err as Error)?.message ?? err);
  }
}

export class CameraManager {
  readonly video: HTMLVideoElement;
  stream: MediaStream | null = null;
  state: CameraState = 'parada';
  error: string | null = null;
  private frameTimes: number[] = [];
  /** Contador de quadros que a câmera entregou ao vídeo (presentedFrames), com a hora: mede a câmera mesmo quando a página não pega todos. */
  private presented: { t: number; n: number }[] = [];
  private frameCb: ((t: number) => void) | null = null;
  private rafId = 0;
  private lastVideoTime = -1;
  /** Pedido que a câmera aceitou (reusado ao mudar a exposição, para não trocar de modo). */
  private constraints: MediaTrackConstraints = {};
  /** O jogo travou a exposição nesta abertura da câmera. */
  exposureLocked = false;
  /**
   * A câmera pedida (a salva na calibração ou nas Configurações) não estava
   * ligada e o jogo abriu a padrão do sistema: o id que faltou, para avisar.
   */
  missingId: string | null = null;
  /** Vídeo que chega de fora (câmera do celular pela rede), com o que o celular informa dele. */
  private external: { label: () => string; mode: () => CameraMode | null } | null = null;
  /** Hora (performance.now) do último quadro novo, para notar quando o vídeo para de chegar. */
  private lastFrameAt = 0;
  private lastPushT = -Infinity;

  constructor() {
    this.video = document.createElement('video');
    this.video.playsInline = true;
    this.video.muted = true;
    this.video.autoplay = true;
  }

  get width(): number {
    return this.video.videoWidth;
  }

  get height(): number {
    return this.video.videoHeight;
  }

  /** Quadros por segundo que chegam à página (um aviso por quadro novo), nos últimos ~2 s. */
  get fps(): number {
    const f = this.frameTimes;
    if (f.length < 2) return 0;
    return ((f.length - 1) * 1000) / (f[f.length - 1] - f[0]);
  }

  /**
   * Quadros por segundo que a câmera de fato entrega ao navegador. Usa o
   * contador de quadros do vídeo, que conta até os quadros que chegaram entre
   * dois avisos (quando a página está ocupada desenhando). Sem o contador, é o
   * mesmo que `fps`.
   */
  get sourceFps(): number {
    const p = this.presented;
    if (p.length < 2) return this.fps;
    const dt = (p[p.length - 1].t - p[0].t) / 1000;
    return dt >= 0.4 ? (p[p.length - 1].n - p[0].n) / dt : this.fps;
  }

  /** O vídeo vem do celular (pela rede), não de uma webcam ligada ao PC. */
  get isExternal(): boolean {
    return this.external !== null;
  }

  /** Há quanto tempo (ms) não chega quadro novo (0 se a câmera não está ao vivo). */
  get frameAgeMs(): number {
    if (this.state !== 'ao-vivo' || !this.lastFrameAt) return 0;
    return performance.now() - this.lastFrameAt;
  }

  /** Modo que o navegador combinou com a câmera (o que ela promete). */
  get mode(): CameraMode | null {
    if (this.external) return this.external.mode();
    const s = this.stream?.getVideoTracks()[0]?.getSettings?.();
    if (!s) return null;
    return { width: s.width ?? this.width, height: s.height ?? this.height, frameRate: s.frameRate ?? 0 };
  }

  /** Modo de exposição atual que a câmera informa ('continuous' = automática, 'manual'), ou null. */
  get exposureMode(): string | null {
    if (this.external) return null;
    const s = this.stream?.getVideoTracks()[0]?.getSettings?.() as (MediaTrackSettings & { exposureMode?: string }) | undefined;
    return s?.exposureMode ?? null;
  }

  /** Recomeça as medidas de quadros por segundo (depois de mudar algo na câmera). */
  resetRates(): void {
    this.frameTimes = [];
    this.presented = [];
  }

  /** Faixa da exposição manual, se a câmera deixa o navegador controlar; senão null. */
  exposureRange(): ExposureRange | null {
    // A exposição do celular é dele: o PC não mexe.
    if (this.external) return null;
    const track = this.stream?.getVideoTracks()[0];
    const caps = track?.getCapabilities?.() as (MediaTrackCapabilities & { exposureMode?: string[]; exposureTime?: { min?: number; max?: number; step?: number } }) | undefined;
    const r = caps?.exposureTime;
    if (!caps?.exposureMode?.includes('manual') || !caps.exposureMode.includes('continuous') || !r || !(Number(r.max) > 0)) return null;
    return { min: Number(r.min) || 0, max: Number(r.max), step: Number(r.step) || 0 };
  }

  /**
   * Trava a exposição no maior tempo que ainda cabe em um quadro a `fps`: com
   * pouca luz a webcam alonga cada foto e cai para metade dos quadros; travada,
   * ela mantém os quadros (a imagem fica mais escura). Devolve o tempo usado.
   */
  async lockExposure(fps: number): Promise<number> {
    const track = this.stream?.getVideoTracks()[0];
    const range = this.exposureRange();
    if (!track || !range) throw new Error('A câmera não deixa o navegador controlar a exposição.');
    const value = exposureFor(fps, range);
    lockMark(true);
    try {
      await track.applyConstraints({ ...this.constraints, advanced: [{ exposureMode: 'manual', exposureTime: value } as MediaTrackConstraintSet] });
    } catch (err) {
      lockMark(false);
      throw err;
    }
    this.exposureLocked = true;
    this.resetRates();
    return value;
  }

  /**
   * Volta a exposição para automática (como a câmera estava). Confere o que a
   * câmera informa depois; se ela continuar no manual, tenta de novo do jeito
   * obrigatório e, se ainda assim não mudar, deixa a marca para a próxima
   * abertura tentar outra vez.
   */
  async unlockExposure(): Promise<void> {
    const track = this.stream?.getVideoTracks()[0];
    if (!track) return;
    await track.applyConstraints({ ...this.constraints, advanced: [{ exposureMode: 'continuous' } as MediaTrackConstraintSet] });
    if (this.exposureMode === 'manual') {
      await track.applyConstraints({ ...this.constraints, exposureMode: 'continuous' } as MediaTrackConstraints).catch(() => undefined);
    }
    this.exposureLocked = false;
    lockMark(this.exposureMode === 'manual');
    this.resetRates();
  }

  get deviceId(): string {
    if (this.external) return PHONE_CAMERA_ID;
    return this.stream?.getVideoTracks()[0]?.getSettings().deviceId ?? '';
  }

  get label(): string {
    if (this.external) return this.external.label();
    return this.stream?.getVideoTracks()[0]?.label ?? '';
  }

  async listDevices(): Promise<CameraDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Câmera ${i + 1}` }));
  }

  /** Abre a câmera pelos pedidos, do melhor para o mais simples. */
  private async open(deviceId: string): Promise<void> {
    for (let i = 0; i < CAMERA_REQUESTS.length; i++) {
      const c: MediaTrackConstraints = { ...CAMERA_REQUESTS[i] };
      if (deviceId) c.deviceId = { exact: deviceId };
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: Object.keys(c).length ? c : true, audio: false });
        this.constraints = c;
        return;
      } catch (err) {
        // Só tenta o próximo pedido se a câmera não tiver modo para este.
        if ((err as { name?: string }).name !== 'OverconstrainedError' || i === CAMERA_REQUESTS.length - 1) throw err;
      }
    }
  }

  async start(deviceId = ''): Promise<void> {
    this.stop();
    this.state = 'iniciando';
    this.error = null;
    this.missingId = null;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.state = 'erro';
      this.error = 'Este navegador não permite usar a câmera. Use o Chrome, o Edge ou o Firefox atualizados.';
      throw new Error(this.error);
    }
    try {
      try {
        await this.open(deviceId);
      } catch (err) {
        // A câmera salva não está ligada (webcam desconectada, câmera do app do celular desligada):
        // abre a padrão do sistema em vez de dizer que não existe câmera nenhuma.
        const name = (err as { name?: string }).name;
        if (!deviceId || (name !== 'OverconstrainedError' && name !== 'NotFoundError')) throw err;
        await this.open('');
        this.missingId = deviceId;
      }
      if (!this.stream) throw new Error('Nenhuma câmera respondeu.');
      // A página fechou da última vez com a exposição travada pelo jogo: destrava (sem mexer no que outro programa ajustou).
      if (lockMarked()) {
        this.exposureLocked = true;
        await this.unlockExposure().catch(() => {
          lockMark(false);
          this.exposureLocked = false;
        });
      }
      this.video.srcObject = this.stream;
      await this.video.play();
      if (!this.video.videoWidth) await new Promise((r) => this.video.addEventListener('loadedmetadata', () => r(null), { once: true }));
      this.state = 'ao-vivo';
      this.watchFrames();
      this.stream.getVideoTracks()[0]?.addEventListener('ended', () => {
        this.state = 'erro';
        this.error = 'A câmera foi desconectada.';
      });
    } catch (err) {
      this.state = 'erro';
      this.error = describeCameraError(err);
      this.stream?.getTracks().forEach((t) => t.stop());
      this.stream = null;
      throw new Error(this.error);
    }
  }

  /**
   * Usa um vídeo que chega de fora (a câmera do celular pela rede) como se
   * fosse a webcam. `mode` informa o que a câmera do celular prometeu (o vídeo
   * da rede não traz isso). As trilhas não são paradas ao trocar: são do
   * celular, e a conexão continua para a próxima partida.
   */
  async startExternal(stream: MediaStream, label: () => string, mode: () => CameraMode | null): Promise<void> {
    this.stop();
    this.state = 'iniciando';
    this.error = null;
    this.missingId = null;
    this.external = { label, mode };
    this.stream = stream;
    this.constraints = {};
    try {
      this.video.srcObject = stream;
      await this.video.play();
      if (!this.video.videoWidth) await new Promise((r) => this.video.addEventListener('loadedmetadata', () => r(null), { once: true }));
      if (this.stream !== stream) return;
      this.state = 'ao-vivo';
      this.watchFrames();
    } catch (err) {
      if (this.stream !== stream) return;
      this.state = 'erro';
      this.error = 'Não deu para mostrar o vídeo do celular: ' + String((err as Error)?.message ?? err);
      this.stream = null;
      this.video.srcObject = null;
      throw new Error(this.error);
    }
  }

  /** O vídeo do celular caiu: mostra o motivo (continua como câmera do celular, para voltar sozinho quando ele reconectar). */
  failExternal(message: string): void {
    if (!this.external) return;
    cancelAnimationFrame(this.rafId);
    this.state = 'erro';
    this.error = message;
    this.stream = null;
    this.video.srcObject = null;
    this.resetRates();
  }

  /** Chama `cb` a cada quadro novo da câmera (requestVideoFrameCallback quando existe). */
  onFrame(cb: ((t: number) => void) | null): void {
    this.frameCb = cb;
  }

  private watchFrames(): void {
    const v = this.video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: { captureTime?: number; presentationTime?: number; presentedFrames?: number }) => void) => number };
    this.lastPushT = -Infinity;
    this.lastFrameAt = performance.now();
    const push = (t: number) => {
      // Nunca volta no tempo (a hora de captura do vídeo da rede é estimada e pode oscilar).
      if (t <= this.lastPushT) t = this.lastPushT + 0.01;
      this.lastPushT = t;
      this.lastFrameAt = performance.now();
      this.frameTimes.push(t);
      while (this.frameTimes.length > 2 && t - this.frameTimes[0] > 2000) this.frameTimes.shift();
      this.frameCb?.(t);
    };
    if (v.requestVideoFrameCallback) {
      const loop = (now: number, meta: { captureTime?: number; presentedFrames?: number }) => {
        if (this.state !== 'ao-vivo') return;
        if (typeof meta.presentedFrames === 'number') {
          this.presented.push({ t: now, n: meta.presentedFrames });
          while (this.presented.length > 2 && now - this.presented[0].t > 2000) this.presented.shift();
        }
        // captureTime (quando existe) mede o atraso real desde o sensor.
        push(meta.captureTime && meta.captureTime > 0 && meta.captureTime <= now ? meta.captureTime : now);
        v.requestVideoFrameCallback!(loop);
      };
      v.requestVideoFrameCallback(loop);
    } else {
      const poll = () => {
        if (this.state !== 'ao-vivo') return;
        if (this.video.currentTime !== this.lastVideoTime) {
          this.lastVideoTime = this.video.currentTime;
          push(performance.now());
        }
        this.rafId = requestAnimationFrame(poll);
      };
      poll();
    }
  }

  stop(): void {
    cancelAnimationFrame(this.rafId);
    const stream = this.stream;
    if (this.external) {
      // Vídeo do celular: só solta (a conexão continua para a próxima vez).
      this.external = null;
    } else if (stream && this.exposureLocked) {
      // Devolve a exposição automática antes de soltar a câmera (outros programas a recebem como estava).
      const track = stream.getVideoTracks()[0];
      const c = this.constraints;
      this.exposureLocked = false;
      track
        ?.applyConstraints({ ...c, advanced: [{ exposureMode: 'continuous' } as MediaTrackConstraintSet] })
        .then(() => lockMark(false))
        .catch(() => undefined)
        .finally(() => stream.getTracks().forEach((t) => t.stop()));
    } else stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.resetRates();
    if (this.state !== 'erro') this.state = 'parada';
  }

  /** Ao fechar a página: tenta devolver a exposição automática (a próxima abertura confere de novo). */
  releaseOnUnload(): void {
    const track = this.stream?.getVideoTracks()[0];
    if (track && this.exposureLocked) void track.applyConstraints({ ...this.constraints, advanced: [{ exposureMode: 'continuous' } as MediaTrackConstraintSet] }).then(() => lockMark(false)).catch(() => undefined);
  }
}
