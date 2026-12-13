/// <reference lib="webworker" />
// Visão computacional fora da thread principal: MediaPipe Pose + Hands
// (modelos e wasm servidos pelo próprio site) e segmentação da cor da raquete.
import { FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import { coverage, findBlob, lumaStats, sampleStats } from './ColorSegmenter';
import type { FromWorker, HandResult, Lm, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let pose: PoseLandmarker | null = null;
let hands: HandLandmarker | null = null;
let lastTs = 0;
const SEG_W = 320;
const SEG_H = 180;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;

function post(msg: FromWorker): void {
  self.postMessage(msg);
}

type FactoryScope = { ModuleFactory?: unknown };

let factory: unknown = null;
let wasmBinaryPath = '';
let current: 'GPU' | 'CPU' = 'GPU';

async function make(base: string, delegate: 'GPU' | 'CPU'): Promise<{ p: PoseLandmarker; h: HandLandmarker }> {
  const fileset = { wasmLoaderPath: '', wasmBinaryPath };
  const arm = () => {
    (self as unknown as FactoryScope).ModuleFactory = factory;
  };
  arm();
  const p = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: base + 'pose_landmarker_lite.task', delegate },
    runningMode: 'VIDEO',
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    minTrackingConfidence: 0.5,
  });
  arm();
  const h = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: base + 'hand_landmarker.task', delegate },
    runningMode: 'VIDEO',
    numHands: 2,
    minHandDetectionConfidence: 0.45,
    minHandPresenceConfidence: 0.45,
    minTrackingConfidence: 0.45,
  });
  return { p, h };
}

async function init(base: string, want: 'GPU' | 'CPU', strict: boolean): Promise<void> {
  if (!factory) {
    // Num worker de módulo o MediaPipe carrega o wasm com import(), que só roda o
    // arquivo uma vez, e ele apaga self.ModuleFactory depois de cada modelo.
    // Então carregamos a fábrica uma vez e devolvemos antes de criar cada modelo.
    const resolved = await FilesetResolver.forVisionTasks(base + 'wasm', true);
    const mod = (await import(/* @vite-ignore */ resolved.wasmLoaderPath)) as { default?: unknown };
    factory = mod.default ?? (self as unknown as FactoryScope).ModuleFactory;
    if (typeof factory !== 'function') throw new Error('o carregador do MediaPipe não expôs a fábrica do wasm');
    wasmBinaryPath = resolved.wasmBinaryPath;
  }
  let r: { p: PoseLandmarker; h: HandLandmarker } | null = null;
  let used: 'GPU' | 'CPU' = want;
  try {
    r = await make(base, want);
  } catch (err) {
    if (strict && pose && hands) {
      // Troca pedida falhou: continua com os modelos que já funcionam.
      post({ type: 'ready', delegate: current });
      return;
    }
    if (want === 'CPU') throw err;
    used = 'CPU';
    r = await make(base, 'CPU');
  }
  pose?.close();
  hands?.close();
  pose = r.p;
  hands = r.h;
  current = used;
  lastTs = 0;
  canvas ??= new OffscreenCanvas(SEG_W, SEG_H);
  ctx ??= canvas.getContext('2d', { willReadFrequently: true });
  post({ type: 'ready', delegate: used });
}

const toLm = (a: { x: number; y: number; z: number; visibility?: number }[]): Lm[] => a.map((p) => ({ x: p.x, y: p.y, z: p.z, v: p.visibility }));

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  if (msg.type === 'init') {
    try {
      await init(msg.base, msg.delegate, !!msg.strict);
    } catch (err) {
      post({ type: 'error', stage: 'init', message: String((err as Error)?.message ?? err) });
    }
    return;
  }
  if (msg.type !== 'frame') return;
  const bitmap = msg.bitmap;
  const t0 = performance.now();
  try {
    if (!pose || !hands || !ctx) throw new Error('visão ainda não iniciada');
    // O MediaPipe exige carimbos de tempo estritamente crescentes no modo vídeo.
    const ts = Math.max(lastTs + 1, Math.round(msg.t));
    lastTs = ts;
    const pr = pose.detectForVideo(bitmap, ts);
    const t1 = performance.now();
    const hr = hands.detectForVideo(bitmap, ts);
    const t2 = performance.now();
    ctx.drawImage(bitmap, 0, 0, SEG_W, SEG_H);
    const img = ctx.getImageData(0, 0, SEG_W, SEG_H);
    const data = img.data;
    let blobs: { a: ReturnType<typeof findBlob>; b: ReturnType<typeof findBlob> } = { a: null, b: null };
    if (msg.models) {
      const roi = msg.roi ?? [0, 0, 1, 1];
      blobs = { a: findBlob(data, SEG_W, SEG_H, msg.models.a, roi, 24), b: findBlob(data, SEG_W, SEG_H, msg.models.b, roi, 24) };
    }
    const handsOut: HandResult[] = (hr.landmarks ?? []).map((lm, i) => ({
      image: toLm(lm),
      world: toLm(hr.worldLandmarks?.[i] ?? []),
      label: hr.handedness?.[i]?.[0]?.categoryName ?? '',
      score: hr.handedness?.[i]?.[0]?.score ?? 0,
    }));
    const p0 = pr.landmarks?.[0];
    const res: FromWorker = {
      type: 'result',
      id: msg.id,
      t: msg.t,
      width: bitmap.width,
      height: bitmap.height,
      pose: p0 ? { image: toLm(p0), world: toLm(pr.worldLandmarks?.[0] ?? []) } : null,
      hands: handsOut,
      blobs,
      ms: { pose: t1 - t0, hand: t2 - t1, seg: performance.now() - t2, total: performance.now() - t0 },
    };
    if (msg.luma) res.luma = lumaStats(data, SEG_W, SEG_H);
    if (msg.sample) res.sample = sampleStats(data, SEG_W, SEG_H, msg.sample);
    if (msg.coverage && msg.models) res.coverage = { a: coverage(data, SEG_W, SEG_H, msg.models.a), b: coverage(data, SEG_W, SEG_H, msg.models.b) };
    post(res);
  } catch (err) {
    post({ type: 'error', stage: 'frame', message: String((err as Error)?.message ?? err) });
  } finally {
    bitmap.close();
  }
};
