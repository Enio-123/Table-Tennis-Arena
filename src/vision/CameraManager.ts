/**
 * Webcam: permissão, escolha do dispositivo, resolução e taxa de quadros
 * medidas de verdade. Os erros são traduzidos para mensagens claras e nunca
 * escondidos.
 */
export type CameraState = 'parada' | 'iniciando' | 'ao-vivo' | 'erro';

export interface CameraDevice {
  id: string;
  label: string;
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
      return 'Nenhuma câmera compatível foi encontrada. Conecte uma webcam e tente de novo.';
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
  private frameCb: ((t: number) => void) | null = null;
  private rafId = 0;
  private lastVideoTime = -1;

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

  /** Quadros por segundo medidos nos últimos ~2 s. */
  get fps(): number {
    const f = this.frameTimes;
    if (f.length < 2) return 0;
    return ((f.length - 1) * 1000) / (f[f.length - 1] - f[0]);
  }

  get deviceId(): string {
    return this.stream?.getVideoTracks()[0]?.getSettings().deviceId ?? '';
  }

  get label(): string {
    return this.stream?.getVideoTracks()[0]?.label ?? '';
  }

  async listDevices(): Promise<CameraDevice[]> {
    if (!navigator.mediaDevices?.enumerateDevices) return [];
    const all = await navigator.mediaDevices.enumerateDevices();
    return all.filter((d) => d.kind === 'videoinput').map((d, i) => ({ id: d.deviceId, label: d.label || `Câmera ${i + 1}` }));
  }

  async start(deviceId = ''): Promise<void> {
    this.stop();
    this.state = 'iniciando';
    this.error = null;
    if (!navigator.mediaDevices?.getUserMedia) {
      this.state = 'erro';
      this.error = 'Este navegador não permite usar a câmera. Use o Chrome, o Edge ou o Firefox atualizados.';
      throw new Error(this.error);
    }
    const base: MediaTrackConstraints = { width: { ideal: 1280 }, height: { ideal: 720 }, frameRate: { ideal: 60 } };
    if (deviceId) base.deviceId = { exact: deviceId };
    try {
      try {
        this.stream = await navigator.mediaDevices.getUserMedia({ video: base, audio: false });
      } catch (err) {
        if ((err as { name?: string }).name !== 'OverconstrainedError') throw err;
        this.stream = await navigator.mediaDevices.getUserMedia({ video: deviceId ? { deviceId: { exact: deviceId } } : true, audio: false });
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

  /** Chama `cb` a cada quadro novo da câmera (requestVideoFrameCallback quando existe). */
  onFrame(cb: ((t: number) => void) | null): void {
    this.frameCb = cb;
  }

  private watchFrames(): void {
    const v = this.video as HTMLVideoElement & { requestVideoFrameCallback?: (cb: (now: number, meta: { captureTime?: number; presentationTime?: number }) => void) => number };
    const push = (t: number) => {
      this.frameTimes.push(t);
      while (this.frameTimes.length > 2 && t - this.frameTimes[0] > 2000) this.frameTimes.shift();
      this.frameCb?.(t);
    };
    if (v.requestVideoFrameCallback) {
      const loop = (now: number, meta: { captureTime?: number }) => {
        if (this.state !== 'ao-vivo') return;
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
    this.stream?.getTracks().forEach((t) => t.stop());
    this.stream = null;
    this.video.srcObject = null;
    this.frameTimes = [];
    if (this.state !== 'erro') this.state = 'parada';
  }
}
