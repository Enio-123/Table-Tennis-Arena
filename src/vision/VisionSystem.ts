import { CameraManager } from './CameraManager';
import { HumanTrackingEngine, type BodyState } from './HumanTrackingEngine';
import { PaddleTrackingEngine, type PaddleState } from './PaddleTrackingEngine';
import { MotionAnalysisEngine, type StrokeEvent } from './MotionAnalysisEngine';
import { DEFAULT_PROFILE, loadProfile, type CalibrationProfile } from './profile';
import type { FrameRequest, FrameResult, FromWorker } from './protocol';

export interface TrackState {
  result: FrameResult;
  body: BodyState | null;
  paddle: PaddleState | null;
  stroke: StrokeEvent | null;
}

type Extra = Pick<FrameRequest, 'luma' | 'sample' | 'coverage'>;

/**
 * Junta câmera, worker de visão e os motores de rastreamento. Cada quadro da
 * câmera vai para o worker (se ele estiver livre; quadro velho é descartado),
 * e o resultado atualiza corpo, raquete e golpes.
 */
export class VisionSystem {
  readonly camera = new CameraManager();
  readonly human = new HumanTrackingEngine();
  readonly paddle = new PaddleTrackingEngine();
  readonly motion = new MotionAnalysisEngine();
  profile: CalibrationProfile;
  calibrated: boolean;
  workerState: 'off' | 'carregando' | 'pronto' | 'erro' = 'off';
  workerError: string | null = null;
  delegate: 'GPU' | 'CPU' | null = null;
  latest: TrackState | null = null;
  reach = 1;
  private worker: Worker | null = null;
  private ready: Promise<void> | null = null;
  private busy = false;
  private busySince = 0;
  private frameId = 0;
  private extras: { extra: Extra; resolve: (r: FrameResult) => void }[] = [];
  private resultTimes: number[] = [];
  private latencies: number[] = [];
  readonly listeners = new Set<(s: TrackState) => void>();
  lastError: string | null = null;

  constructor() {
    const p = loadProfile();
    this.profile = p ?? { ...DEFAULT_PROFILE };
    this.calibrated = !!p;
  }

  /** Quadros analisados por segundo (o que de fato chega ao jogo). */
  get processedFps(): number {
    const f = this.resultTimes;
    if (f.length < 2) return 0;
    return ((f.length - 1) * 1000) / (f[f.length - 1] - f[0]);
  }

  /** Atraso médio entre a captura e o resultado (ms). */
  get latencyMs(): number {
    const l = this.latencies;
    return l.length ? l.reduce((a, b) => a + b, 0) / l.length : 0;
  }

  private initWorker(): Promise<void> {
    if (this.ready) return this.ready;
    this.workerState = 'carregando';
    this.ready = new Promise<void>((resolve, reject) => {
      let w: Worker;
      try {
        w = new Worker(new URL('./vision.worker.ts', import.meta.url), { type: 'module' });
      } catch (err) {
        this.workerState = 'erro';
        this.workerError = 'O navegador não conseguiu iniciar a visão computacional: ' + String(err);
        reject(new Error(this.workerError));
        return;
      }
      this.worker = w;
      w.onmessage = (e: MessageEvent<FromWorker>) => {
        const m = e.data;
        if (m.type === 'ready') {
          this.workerState = 'pronto';
          this.delegate = m.delegate;
          resolve();
        } else if (m.type === 'error') {
          if (m.stage === 'init') {
            this.workerState = 'erro';
            this.workerError = 'Falha ao carregar os modelos de visão (MediaPipe): ' + m.message;
            reject(new Error(this.workerError));
          } else {
            this.lastError = m.message;
            this.busy = false;
          }
        } else this.onResult(m);
      };
      w.onerror = (e) => {
        this.workerState = 'erro';
        this.workerError = 'Erro no worker de visão: ' + (e.message || 'desconhecido');
        reject(new Error(this.workerError));
      };
      const forced = new URLSearchParams(location.search).get('visao');
      this.wantDelegate = forced === 'cpu' ? 'CPU' : 'GPU';
      this.autoDelegate = !forced;
      w.postMessage({ type: 'init', base: this.base(), delegate: this.wantDelegate });
    });
    return this.ready;
  }

  private base(): string {
    return new URL('./mediapipe/', document.baseURI).href;
  }

  private wantDelegate: 'GPU' | 'CPU' = 'GPU';
  private autoDelegate = true;
  private procMs: number[] = [];
  private gpuMedian = 0;
  private delegateTries = 0;

  /**
   * Placa de vídeo fraca (ou emulada) pode ser mais lenta que o processador:
   * mede os primeiros quadros e, se a análise passar de 120 ms, tenta o
   * processador; se ele for ainda pior, volta para a placa e fica.
   */
  private checkDelegate(ms: number): void {
    if (!this.autoDelegate || this.delegateTries >= 2 || this.workerState !== 'pronto') return;
    this.procMs.push(ms);
    if (this.procMs.length < 15) return;
    const sorted = [...this.procMs].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    this.procMs = [];
    if (this.delegate === 'GPU' && this.delegateTries === 0 && med > 120) {
      this.gpuMedian = med;
      this.switchDelegate('CPU');
    } else if (this.delegate === 'CPU' && this.delegateTries === 1 && this.gpuMedian && med > this.gpuMedian * 1.1) {
      this.switchDelegate('GPU');
    } else this.delegateTries = 2;
  }

  private switchDelegate(d: 'GPU' | 'CPU'): void {
    if (!this.worker) return;
    this.delegateTries++;
    // O worker cria os modelos novos antes de largar os antigos; se falhar, continua com os antigos.
    this.workerState = 'carregando';
    this.busy = false;
    this.worker.postMessage({ type: 'init', base: this.base(), delegate: d, strict: true });
  }

  async start(deviceId = ''): Promise<void> {
    await this.initWorker();
    if (this.camera.state !== 'ao-vivo' || (deviceId && this.camera.deviceId !== deviceId)) await this.camera.start(deviceId);
    this.camera.onFrame((t) => this.pump(t));
  }

  stop(): void {
    this.camera.onFrame(null);
    this.camera.stop();
    this.busy = false;
    this.latest = null;
    this.human.reset();
    this.paddle.reset();
    this.motion.reset();
  }

  setProfile(p: CalibrationProfile, calibrated: boolean): void {
    this.profile = p;
    this.calibrated = calibrated;
    this.human.reset();
    this.paddle.reset();
  }

  /** Pede medidas extras no próximo quadro (brilho, amostra de cor, cobertura). */
  request(extra: Extra): Promise<FrameResult> {
    return new Promise((resolve) => this.extras.push({ extra, resolve }));
  }

  private roi(): [number, number, number, number] | null {
    const r = this.latest?.result;
    const w = r?.pose?.image[this.profile.paddleWrist];
    if (!w || (w.v ?? 0) < 0.3) return null;
    return [w.x - 0.22, w.y - 0.3, w.x + 0.22, w.y + 0.22];
  }

  private async pump(t: number): Promise<void> {
    if (!this.worker || this.workerState !== 'pronto') return;
    if (this.busy && performance.now() - this.busySince < 1000) return;
    const v = this.camera.video;
    if (!v.videoWidth) return;
    this.busy = true;
    this.busySince = performance.now();
    const w = 640;
    const h = Math.round((w * v.videoHeight) / v.videoWidth);
    let bitmap: ImageBitmap;
    try {
      bitmap = await createImageBitmap(v, { resizeWidth: w, resizeHeight: h, resizeQuality: 'low' });
    } catch (err) {
      this.busy = false;
      this.lastError = String(err);
      return;
    }
    const pending = this.extras.splice(0, this.extras.length);
    const extra: Extra = {};
    for (const p of pending) Object.assign(extra, p.extra);
    this.pendingResolvers.set(this.frameId + 1, pending.map((p) => p.resolve));
    const req: FrameRequest = { type: 'frame', id: ++this.frameId, t, bitmap, models: { a: this.profile.red, b: this.profile.black }, roi: extra.sample || extra.coverage ? null : this.roi(), ...extra };
    this.worker.postMessage(req, [bitmap]);
  }
  private pendingResolvers = new Map<number, ((r: FrameResult) => void)[]>();

  private onResult(r: FrameResult): void {
    this.busy = false;
    const now = performance.now();
    this.resultTimes.push(now);
    while (this.resultTimes.length > 2 && now - this.resultTimes[0] > 2000) this.resultTimes.shift();
    this.latencies.push(now - r.t);
    if (this.latencies.length > 30) this.latencies.shift();
    this.checkDelegate(r.ms.total);
    const body = this.human.update(r, this.profile, this.reach);
    const paddle = this.paddle.update(r, body, this.profile);
    const stroke = this.motion.update(paddle, body);
    this.latest = { result: r, body, paddle, stroke };
    const res = this.pendingResolvers.get(r.id);
    if (res) {
      this.pendingResolvers.delete(r.id);
      for (const fn of res) fn(r);
    }
    for (const l of this.listeners) l(this.latest);
  }
}
