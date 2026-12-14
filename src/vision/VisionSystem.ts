import * as THREE from 'three';
import { CameraManager, PHONE_CAMERA_ID, type CameraMode } from './CameraManager';
import { HumanTrackingEngine, type BodyState } from './HumanTrackingEngine';
import { PaddleTrackingEngine, type PaddleState } from './PaddleTrackingEngine';
import { MotionAnalysisEngine, type StrokeEvent } from './MotionAnalysisEngine';
import { DEFAULT_PROFILE, loadProfile, type CalibrationProfile } from './profile';
import type { FrameRequest, FrameResult, FromWorker, PoseModel } from './protocol';
import { decodeLut, type Rect } from './ColorLearner';
import { pickHand } from './GripModel';
import { Keep30 } from './Keep30';

export interface TrackState {
  result: FrameResult;
  body: BodyState | null;
  paddle: PaddleState | null;
  stroke: StrokeEvent | null;
}

type Extra = Pick<FrameRequest, 'luma' | 'sample' | 'coverage' | 'hist'>;

/** Quadro já copiado da câmera, pronto para ir ao worker. */
interface Grabbed {
  t: number;
  bitmap: ImageBitmap;
  crop: FrameRequest['crop'];
}

/** Vídeo da câmera do celular, pronto para usar (o aplicativo faz o pareamento pelo QR code). */
export interface PhoneVideo {
  stream: MediaStream;
  /** Nome para mostrar (o celular informa a câmera dele logo depois de conectar). */
  label: () => string;
  mode: () => CameraMode | null;
}

/** Quem conecta a câmera do celular: mostra o QR code e resolve quando o vídeo chega. */
export interface PhoneSource {
  connect(): Promise<PhoneVideo>;
}

/** Lado (px) do recorte ampliado em volta do punho que vai para o MediaPipe Hands. */
const CROP_PX = 320;

/**
 * Como o quadro sai do vídeo para a análise: 'direto' (createImageBitmap do
 * vídeo, o normal) ou 'canvas' (desenha o vídeo num canvas, o mesmo caminho da
 * imagem que aparece na tela, e copia dele). Algumas câmeras virtuais (apps
 * de webcam do celular) entregam quadros que a cópia direta lê escuros ou
 * pretos, enquanto a imagem na tela fica perfeita.
 */
export type GrabMode = 'direto' | 'canvas';

/** Brilho médio (0-255) abaixo do qual vale testar o outro jeito de copiar o quadro. */
export const GRAB_DARK = 45;
/** Câmeras que só funcionam copiando pelo canvas (lembrado no navegador, pelo nome da câmera). */
const GRAB_KEY = 'tta.camera.copia';

function rememberedGrab(label: string): GrabMode | null {
  try {
    const m = JSON.parse(localStorage.getItem(GRAB_KEY) ?? '{}') as Record<string, GrabMode>;
    return m[label] === 'canvas' || m[label] === 'direto' ? m[label] : null;
  } catch {
    return null;
  }
}

function rememberGrab(label: string, mode: GrabMode): void {
  try {
    const m = JSON.parse(localStorage.getItem(GRAB_KEY) ?? '{}') as Record<string, GrabMode>;
    if (mode === 'direto') delete m[label];
    else m[label] = mode;
    localStorage.setItem(GRAB_KEY, JSON.stringify(m));
  } catch {
    /* sem armazenamento: testa de novo na próxima vez */
  }
}

/**
 * Junta câmera, worker de visão e os motores de rastreamento. Cada quadro da
 * câmera vai para o worker; se ele ainda estiver ocupado, o quadro mais novo
 * fica guardado e vai assim que a análise anterior termina (em vez de esperar
 * o próximo quadro). O resultado atualiza corpo, raquete e golpes.
 */
export class VisionSystem {
  readonly camera = new CameraManager();
  /** Opção "Manter 30 quadros com pouca luz" (trava a exposição só quando ajuda, medindo). */
  readonly keep30 = new Keep30(this.camera);
  readonly human = new HumanTrackingEngine();
  readonly paddle = new PaddleTrackingEngine();
  readonly motion = new MotionAnalysisEngine();
  profile: CalibrationProfile;
  calibrated: boolean;
  workerState: 'off' | 'carregando' | 'pronto' | 'erro' = 'off';
  workerError: string | null = null;
  delegate: 'GPU' | 'CPU' | null = null;
  /** Modelo do corpo em uso: 'full' (mais preciso) ou 'lite' (mais leve, para computador lento). */
  poseModel: PoseModel | null = null;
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
  /** Quadro que chegou com a análise ocupada (o mais novo), esperando a vez. */
  private held: Grabbed | null = null;
  private grabbing = false;
  /** Quanto tempo cada análise ocupa o worker (ms), para saber se vale guardar quadro. */
  private busyMs: number[] = [];
  /** Instante do último quadro mandado: nunca manda um quadro mais velho depois de um mais novo. */
  private lastSentT = -Infinity;
  private keepTick = 0;
  private lastLuma: { t: number; mean: number } | null = null;
  readonly listeners = new Set<(s: TrackState) => void>();
  lastError: string | null = null;
  /** Câmera do celular (o aplicativo liga; sem ela, escolher o celular dá erro claro). */
  phone: PhoneSource | null = null;
  /** Jeito de copiar os quadros para a análise (troca sozinho se a cópia direta enxergar a imagem escura). */
  grabMode: GrabMode = 'direto';
  /** Último teste dos dois jeitos de copiar: brilho que a análise recebeu em cada um. */
  grabTest: { direto: number | null; canvas: number | null; kept: GrabMode } | null = null;
  private grabCanvas: { full: HTMLCanvasElement; crop: HTMLCanvasElement } | null = null;
  private grabTesting = false;
  private grabNextAt = 0;
  private cameraSince = 0;
  private grabToken = 0;
  /** `?copia=canvas` ou `?copia=direto` na URL: jeito fixo, sem teste automático. */
  private grabForced = false;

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
          this.poseModel = m.pose;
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
      const params = new URLSearchParams(location.search);
      const forced = params.get('visao');
      this.wantDelegate = forced === 'cpu' ? 'CPU' : 'GPU';
      this.autoDelegate = !forced;
      const forcedPose = params.get('corpo');
      this.wantPose = forcedPose === 'leve' ? 'lite' : 'full';
      this.autoPose = !forcedPose;
      w.postMessage({ type: 'init', base: this.base(), delegate: this.wantDelegate, pose: this.wantPose });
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
  private wantPose: PoseModel = 'full';
  private autoPose = true;
  private poseMs: number[] = [];
  private poseDecided = false;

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
    this.worker.postMessage({ type: 'init', base: this.base(), delegate: d, pose: this.poseModel ?? this.wantPose, strict: true });
  }

  /**
   * Depois de escolher placa ou processador: se a análise completa ainda
   * passar de 55 ms (menos de ~18 por segundo), troca o modelo do corpo pelo
   * leve. Preciso e lento perde golpes; leve e rápido acompanha melhor.
   */
  private checkPoseModel(ms: number): void {
    if (!this.autoPose || this.poseDecided || this.workerState !== 'pronto' || this.poseModel !== 'full') return;
    if (this.autoDelegate && this.delegateTries < 2) return;
    this.poseMs.push(ms);
    if (this.poseMs.length < 20) return;
    const sorted = [...this.poseMs].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    this.poseMs = [];
    this.poseDecided = true;
    if (med > 55 && this.worker) {
      this.workerState = 'carregando';
      this.busy = false;
      this.worker.postMessage({ type: 'init', base: this.base(), delegate: this.delegate ?? this.wantDelegate, pose: 'lite', strict: true });
    }
  }

  async start(deviceId = ''): Promise<void> {
    if (deviceId === PHONE_CAMERA_ID) {
      // O QR code aparece enquanto os modelos de visão carregam.
      const ready = this.initWorker();
      ready.catch(() => undefined);
      if (!(this.camera.isExternal && this.camera.state === 'ao-vivo')) {
        if (!this.phone) throw new Error('A câmera do celular não está disponível nesta tela.');
        const v = await this.phone.connect();
        await this.camera.startExternal(v.stream, v.label, v.mode);
        this.keep30.reset();
        this.resetGrab();
      }
      await ready;
    } else {
      await this.initWorker();
      if (this.camera.state !== 'ao-vivo' || this.camera.isExternal || (deviceId && this.camera.deviceId !== deviceId)) {
        await this.camera.start(deviceId);
        this.keep30.reset();
        this.resetGrab();
      }
    }
    this.camera.onFrame((t) => void this.pump(t));
  }

  /** O celular reconectou (ou trocou de câmera): passa a analisar o vídeo novo sem parar a partida. */
  async attachPhone(v: PhoneVideo): Promise<void> {
    if (!this.camera.isExternal) return;
    this.dropHeld();
    this.busy = false;
    this.lastSentT = -Infinity;
    await this.camera.startExternal(v.stream, v.label, v.mode);
    this.keep30.reset();
    this.resetGrab();
  }

  /** Câmera nova: copia do jeito que funcionou com ela antes (ou direto) e testa de novo nos primeiros segundos. */
  private resetGrab(): void {
    const forced = typeof location !== 'undefined' ? new URLSearchParams(location.search).get('copia') : null;
    this.grabForced = forced === 'canvas' || forced === 'direto';
    this.grabMode = this.grabForced ? (forced as GrabMode) : (rememberedGrab(this.camera.label) ?? 'direto');
    this.grabTest = null;
    this.grabTesting = false;
    this.grabToken++;
    this.grabNextAt = 0;
    this.cameraSince = performance.now() / 1000;
  }

  stop(): void {
    this.camera.onFrame(null);
    this.camera.stop();
    this.keep30.reset();
    this.grabTesting = false;
    this.grabToken++;
    this.dropHeld();
    this.lastSentT = -Infinity;
    this.busy = false;
    this.latest = null;
    this.human.reset();
    this.paddle.reset();
    this.motion.reset();
    this.cropState = null;
    this.cropMiss = 0;
    this.prevWrist = null;
  }

  setProfile(p: CalibrationProfile, calibrated: boolean): void {
    this.profile = p;
    this.calibrated = calibrated;
    this.human.reset();
    this.paddle.reset();
    this.cropState = null;
  }

  private lutA = '';
  private lutB = '';
  private luts: { a: Uint8Array; b: Uint8Array } | null = null;

  /** Detector de cor treinado na calibração (decodificado uma vez por perfil). */
  private currentLuts(): { a: Uint8Array; b: Uint8Array } | null {
    const c = this.profile.colorLut;
    if (!c) {
      this.lutA = this.lutB = '';
      this.luts = null;
      return null;
    }
    if (c.a !== this.lutA || c.b !== this.lutB) {
      this.lutA = c.a;
      this.lutB = c.b;
      const a = decodeLut(c.a), b = decodeLut(c.b);
      this.luts = a && b ? { a, b } : null;
    }
    return this.luts;
  }

  private cropState: { cx: number; cy: number; side: number } | null = null;
  private cropMiss = 0;
  private prevWrist: { x: number; y: number; t: number } | null = null;

  /**
   * Recorte ampliado em volta do punho da raquete (na imagem da câmera em
   * resolução cheia): de longe a mão ocupa poucos pixels e o detector de mãos
   * falha; no recorte ela aparece 2 a 3 vezes maior. Segue o punho com uma
   * pequena antecipação do movimento. Se a mão some do recorte por 3 quadros,
   * um quadro procura na imagem inteira para reencontrar.
   */
  private cropRect(aspect: number, now: number): Rect | null {
    const st = this.latest;
    const body = st?.body;
    const w = body?.img.paddleWrist;
    if (!body?.present || !w || (w.v ?? 0) < 0.3) {
      this.cropState = null;
      return null;
    }
    if (this.cropMiss >= 3) {
      this.cropMiss = 0;
      this.cropState = null;
      return null;
    }
    const maxSide = Math.min(0.6, aspect);
    const side = THREE.MathUtils.clamp(2.2 * body.img.shoulderW, 0.2, maxSide);
    // Centro entre o punho e a lâmina prevista, adiantado pelo movimento do punho.
    let cx = w.x, cy = w.y;
    const pred = st?.paddle?.present ? st.paddle.predicted : null;
    if (pred) {
      cx = (w.x + pred.x) / 2;
      cy = (w.y + pred.y) / 2;
    }
    const pw = this.prevWrist;
    const tw = (st?.result.t ?? now) / 1000;
    if (pw && tw > pw.t && tw - pw.t < 0.2) {
      const lead = THREE.MathUtils.clamp(now / 1000 - tw, 0, 0.1);
      cx += THREE.MathUtils.clamp(((w.x - pw.x) / (tw - pw.t)) * lead, -0.08, 0.08);
      cy += THREE.MathUtils.clamp(((w.y - pw.y) / (tw - pw.t)) * lead, -0.08, 0.08);
    }
    const prev = this.cropState;
    const cs = prev
      ? { cx: prev.cx + (cx - prev.cx) * 0.7, cy: prev.cy + (cy - prev.cy) * 0.7, side: prev.side + (side - prev.side) * 0.15 }
      : { cx, cy, side };
    this.cropState = cs;
    const sw = cs.side, sh = cs.side / aspect;
    const x0 = THREE.MathUtils.clamp(cs.cx - sw / 2, 0, 1 - sw);
    const y0 = THREE.MathUtils.clamp(cs.cy - sh / 2, 0, 1 - sh);
    return [x0, y0, x0 + sw, y0 + sh];
  }

  /** Pede medidas extras no próximo quadro (brilho, amostra de cor, cobertura). */
  request(extra: Extra): Promise<FrameResult> {
    return new Promise((resolve) => this.extras.push({ extra, resolve }));
  }

  private roi(): [number, number, number, number] | null {
    const w = this.latest?.body?.img.paddleWrist ?? this.latest?.result.pose?.image[this.profile.paddleWrist];
    if (!w || (w.v ?? 0) < 0.3) return null;
    return [w.x - 0.22, w.y - 0.3, w.x + 0.22, w.y + 0.22];
  }

  /** Vale guardar o quadro que chega com a análise ocupada? Só se a análise durar menos de ~2 quadros (senão só aumenta o atraso). */
  private holdWorthIt(): boolean {
    if (this.busyMs.length < 5) return true;
    const sorted = [...this.busyMs].sort((a, b) => a - b);
    const med = sorted[Math.floor(sorted.length / 2)];
    const frame = 1000 / Math.max(5, this.camera.sourceFps || 30);
    return med < frame * 2.2;
  }

  private dropHeld(): void {
    if (!this.held) return;
    this.held.bitmap.close();
    this.held.crop?.bitmap.close();
    this.held = null;
  }

  private async pump(t: number): Promise<void> {
    if (!this.worker || this.workerState !== 'pronto') return;
    const v = this.camera.video;
    if (!v.videoWidth) return;
    if (this.busy && performance.now() - this.busySince < 1000) {
      // Análise ocupada: copia este quadro agora (o mais novo) para mandar logo que ela terminar.
      if (this.grabbing || !this.holdWorthIt()) return;
      this.grabbing = true;
      const g = await this.grab(t);
      this.grabbing = false;
      if (!g) return;
      if (!this.busy && this.workerState === 'pronto') {
        this.send(g);
        return;
      }
      this.dropHeld();
      this.held = g;
      return;
    }
    this.busy = true;
    this.busySince = performance.now();
    this.dropHeld();
    const g = await this.grab(t);
    if (!g || !this.send(g)) this.busy = false;
  }

  /** Copia o quadro atual do vídeo: imagem inteira (640 de largura) e o recorte ampliado em volta do punho. */
  private async grab(t: number): Promise<Grabbed | null> {
    const v = this.camera.video;
    const vw = v.videoWidth, vh = v.videoHeight;
    if (!vw) return null;
    const w = 640;
    const h = Math.round((w * vh) / vw);
    const rect = this.cropRect(vh / vw, performance.now());
    try {
      if (this.grabMode === 'canvas') {
        // Desenha o vídeo num canvas (como a imagem da tela) e copia do canvas.
        const g = (this.grabCanvas ??= { full: document.createElement('canvas'), crop: document.createElement('canvas') });
        if (g.full.width !== w || g.full.height !== h) {
          g.full.width = w;
          g.full.height = h;
        }
        g.full.getContext('2d')!.drawImage(v, 0, 0, w, h);
        const full = createImageBitmap(g.full);
        let part: Promise<ImageBitmap | null> = Promise.resolve(null);
        if (rect) {
          if (g.crop.width !== CROP_PX) g.crop.width = g.crop.height = CROP_PX;
          g.crop.getContext('2d')!.drawImage(v, rect[0] * vw, rect[1] * vh, (rect[2] - rect[0]) * vw, (rect[3] - rect[1]) * vh, 0, 0, CROP_PX, CROP_PX);
          part = createImageBitmap(g.crop).catch(() => null);
        }
        const [b, c] = await Promise.all([full, part]);
        return { t, bitmap: b, crop: c && rect ? { bitmap: c, rect } : null };
      }
      // Os dois começam na mesma tarefa: o mesmo quadro do vídeo vai para a imagem inteira e para o recorte.
      const full = createImageBitmap(v, { resizeWidth: w, resizeHeight: h, resizeQuality: 'low' });
      const part = rect
        ? createImageBitmap(v, rect[0] * vw, rect[1] * vh, (rect[2] - rect[0]) * vw, (rect[3] - rect[1]) * vh, { resizeWidth: CROP_PX, resizeHeight: CROP_PX, resizeQuality: 'medium' }).catch(() => null)
        : Promise.resolve(null);
      const [b, c] = await Promise.all([full, part]);
      return { t, bitmap: b, crop: c && rect ? { bitmap: c, rect } : null };
    } catch (err) {
      this.lastError = String(err);
      return null;
    }
  }

  /** Manda o quadro ao worker (false se ele foi descartado por ser mais velho que o último mandado). */
  private send(g: Grabbed): boolean {
    if (!this.worker || g.t <= this.lastSentT) {
      g.bitmap.close();
      g.crop?.bitmap.close();
      return false;
    }
    this.lastSentT = g.t;
    this.busy = true;
    this.busySince = performance.now();
    const pending = this.extras.splice(0, this.extras.length);
    const extra: Extra = {};
    for (const p of pending) Object.assign(extra, p.extra);
    this.pendingResolvers.set(this.frameId + 1, pending.map((p) => p.resolve));
    const req: FrameRequest = {
      type: 'frame',
      id: ++this.frameId,
      t: g.t,
      bitmap: g.bitmap,
      models: { a: this.profile.red, b: this.profile.black },
      luts: this.currentLuts(),
      roi: extra.sample || extra.coverage ? null : this.roi(),
      crop: g.crop,
      ...extra,
    };
    this.worker.postMessage(req, g.crop ? [g.bitmap, g.crop.bitmap] : [g.bitmap]);
    return true;
  }
  private pendingResolvers = new Map<number, ((r: FrameResult) => void)[]>();

  private onResult(r: FrameResult): void {
    this.busy = false;
    const now = performance.now();
    this.busyMs.push(now - this.busySince);
    if (this.busyMs.length > 15) this.busyMs.shift();
    // O quadro guardado (chegou com a análise ocupada) vai agora, antes de processar este resultado.
    const held = this.held;
    this.held = null;
    if (held && this.workerState === 'pronto' && this.camera.state === 'ao-vivo') this.send(held);
    else if (held) {
      held.bitmap.close();
      held.crop?.bitmap.close();
    }
    if (r.luma) this.lastLuma = { t: now / 1000, mean: r.luma.mean };
    this.resultTimes.push(now);
    while (this.resultTimes.length > 2 && now - this.resultTimes[0] > 2000) this.resultTimes.shift();
    this.latencies.push(now - r.t);
    if (this.latencies.length > 30) this.latencies.shift();
    this.checkDelegate(r.ms.total);
    this.checkPoseModel(r.ms.total);
    if (r.handCrop) {
      // A mão sumiu do recorte? Depois de 3 quadros procura na imagem inteira.
      const wImg = r.pose?.image[this.profile.paddleWrist];
      this.cropMiss = pickHand(r.hands, wImg, 0.14) ? 0 : this.cropMiss + 1;
    }
    const body = this.human.update(r, this.profile, this.reach);
    const bw = body?.present ? body.img.paddleWrist : null;
    if (bw) this.prevWrist = { x: bw.x, y: bw.y, t: r.t / 1000 };
    const paddle = this.paddle.update(r, body, this.profile);
    const stroke = this.motion.update(paddle, body);
    this.latest = { result: r, body, paddle, stroke };
    const res = this.pendingResolvers.get(r.id);
    if (res) {
      this.pendingResolvers.delete(r.id);
      for (const fn of res) fn(r);
    }
    for (const l of this.listeners) l(this.latest);
    this.tickKeep30(now / 1000);
    this.tickGrab(now / 1000);
  }

  /** Brilho (0-255) do próximo quadro analisado, ou null se não vier em 2 s. */
  private async analysisLuma(): Promise<number | null> {
    let timer: ReturnType<typeof setTimeout> | undefined;
    const r = await Promise.race([this.request({ luma: true }), new Promise<null>((res) => (timer = setTimeout(() => res(null), 2000)))]);
    clearTimeout(timer);
    return r?.luma ? r.luma.mean : null;
  }

  /**
   * Confere se a análise está enxergando a imagem: se o quadro analisado vier
   * escuro, testa o outro jeito de copiar o quadro e fica com ele só se a
   * análise passar a enxergar a imagem bem mais clara (senão a imagem é escura
   * mesmo, e o aviso de luz continua valendo). A cada 2 s nos primeiros 20 s
   * da câmera, depois a cada 15 s; sem melhora, só testa de novo em 30 s.
   */
  private tickGrab(now: number): void {
    if (this.grabForced || this.grabTesting || this.camera.state !== 'ao-vivo' || this.workerState !== 'pronto' || now < this.grabNextAt) return;
    this.grabNextAt = now + (now - this.cameraSince < 20 ? 2 : 15);
    void this.checkGrab();
  }

  async checkGrab(): Promise<void> {
    if (this.grabTesting) return;
    this.grabTesting = true;
    const token = this.grabToken;
    try {
      const before = await this.analysisLuma();
      if (token !== this.grabToken || before === null || before >= GRAB_DARK) return;
      const was = this.grabMode;
      const other: GrabMode = was === 'direto' ? 'canvas' : 'direto';
      this.grabMode = other;
      await new Promise((r) => setTimeout(r, 300));
      const a = await this.analysisLuma();
      const b = await this.analysisLuma();
      if (token !== this.grabToken) return;
      const after = Math.max(a ?? 0, b ?? 0);
      const better = after >= Math.max(GRAB_DARK, before * 2 + 10);
      this.grabMode = better ? other : was;
      this.grabTest = { [was]: before, [other]: after, kept: this.grabMode } as { direto: number | null; canvas: number | null; kept: GrabMode };
      if (better) rememberGrab(this.camera.label, this.grabMode);
      else this.grabNextAt = performance.now() / 1000 + 30;
    } finally {
      if (token === this.grabToken) this.grabTesting = false;
    }
  }

  /** Confere a opção "Manter 30 quadros" a cada meio segundo (e pede uma medida de brilho quando ela precisa). */
  private tickKeep30(now: number): void {
    if (now - this.keepTick < 0.5) return;
    this.keepTick = now;
    if (this.keep30.wantsLuma(now) && !(this.lastLuma && this.lastLuma.t > now - 0.6)) void this.request({ luma: true });
    void this.keep30.tick(now, this.lastLuma);
  }
}
