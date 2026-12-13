/// <reference lib="webworker" />
// Visão computacional fora da thread principal: MediaPipe Pose + Hands
// (modelos e wasm servidos pelo próprio site) e segmentação da cor da raquete.
import { FilesetResolver, HandLandmarker, PoseLandmarker } from '@mediapipe/tasks-vision';
import { coverage, findBlobs, hsvTest, lumaStats, lutTest, sampleStats, type Blob, type PixelTest } from './ColorSegmenter';
import { accumulate, NBINS, type Rect } from './ColorLearner';
import type { FromWorker, HandResult, Lm, PoseModel, ToWorker } from './protocol';

declare const self: DedicatedWorkerGlobalScope;

let pose: PoseLandmarker | null = null;
let hands: HandLandmarker | null = null;
let lastTs = 0;
const SEG_W = 320;
const SEG_H = 180;
/** Lado do recorte em volta do punho usado para a cor (px). */
const CROP_SEG = 160;
let canvas: OffscreenCanvas | null = null;
let ctx: OffscreenCanvasRenderingContext2D | null = null;
let cropCanvas: OffscreenCanvas | null = null;
let cropCtx: OffscreenCanvasRenderingContext2D | null = null;

function post(msg: FromWorker): void {
  self.postMessage(msg);
}

type FactoryScope = { ModuleFactory?: unknown };

let factory: unknown = null;
let wasmBinaryPath = '';
let current: 'GPU' | 'CPU' = 'GPU';
let currentPose: PoseModel = 'full';

async function make(base: string, delegate: 'GPU' | 'CPU', poseModel: PoseModel): Promise<{ p: PoseLandmarker; h: HandLandmarker }> {
  const fileset = { wasmLoaderPath: '', wasmBinaryPath };
  const arm = () => {
    (self as unknown as FactoryScope).ModuleFactory = factory;
  };
  arm();
  const p = await PoseLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: base + `pose_landmarker_${poseModel}.task`, delegate },
    runningMode: 'VIDEO',
    numPoses: 1,
    minPoseDetectionConfidence: 0.5,
    minPosePresenceConfidence: 0.5,
    // Segue o corpo mesmo com borrão de movimento (re-detecta só quando perde de vez).
    minTrackingConfidence: 0.4,
  });
  arm();
  const h = await HandLandmarker.createFromOptions(fileset, {
    baseOptions: { modelAssetPath: base + 'hand_landmarker.task', delegate },
    runningMode: 'VIDEO',
    numHands: 2,
    // A mão segura a raquete (parte dos dedos fica escondida): limiares um pouco mais baixos.
    minHandDetectionConfidence: 0.4,
    minHandPresenceConfidence: 0.4,
    minTrackingConfidence: 0.4,
  });
  return { p, h };
}

async function init(base: string, want: 'GPU' | 'CPU', strict: boolean, poseModel: PoseModel): Promise<void> {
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
    r = await make(base, want, poseModel);
  } catch (err) {
    if (strict && pose && hands) {
      // Troca pedida falhou: continua com os modelos que já funcionam.
      post({ type: 'ready', delegate: current, pose: currentPose });
      return;
    }
    if (want === 'CPU') throw err;
    used = 'CPU';
    r = await make(base, 'CPU', poseModel);
  }
  pose?.close();
  hands?.close();
  pose = r.p;
  hands = r.h;
  current = used;
  currentPose = poseModel;
  lastTs = 0;
  canvas ??= new OffscreenCanvas(SEG_W, SEG_H);
  ctx ??= canvas.getContext('2d', { willReadFrequently: true });
  cropCanvas ??= new OffscreenCanvas(CROP_SEG, CROP_SEG);
  cropCtx ??= cropCanvas.getContext('2d', { willReadFrequently: true });
  post({ type: 'ready', delegate: used, pose: poseModel });
}

const toLm = (a: { x: number; y: number; z: number; visibility?: number }[]): Lm[] => a.map((p) => ({ x: p.x, y: p.y, z: p.z, v: p.visibility }));

/** Ponto do recorte (0..1) para a imagem inteira; z vem na escala da largura do recorte. */
function fromCrop(p: Lm, r: Rect): Lm {
  const sw = r[2] - r[0], sh = r[3] - r[1];
  return { x: r[0] + p.x * sw, y: r[1] + p.y * sh, z: p.z * sw, v: p.v };
}

/** Mancha achada no recorte, em coordenadas e pixels (320 de largura) da imagem inteira. */
function mapBlob(b: Blob, r: Rect): Blob {
  const sw = r[2] - r[0], sh = r[3] - r[1];
  const kx = (sw * SEG_W) / CROP_SEG;
  const ky = (sh * SEG_H) / CROP_SEG;
  const k = Math.sqrt(kx * ky);
  return {
    ...b,
    cx: r[0] + b.cx * sw,
    cy: r[1] + b.cy * sh,
    area: b.area * kx * ky,
    major: b.major * k,
    minor: b.minor * k,
    bbox: [r[0] + b.bbox[0] * sw, r[1] + b.bbox[1] * sh, r[0] + b.bbox[2] * sw, r[1] + b.bbox[3] * sh],
  };
}

self.onmessage = async (e: MessageEvent<ToWorker>) => {
  const msg = e.data;
  if (msg.type === 'init') {
    try {
      await init(msg.base, msg.delegate, !!msg.strict, msg.pose ?? 'full');
    } catch (err) {
      post({ type: 'error', stage: 'init', message: String((err as Error)?.message ?? err) });
    }
    return;
  }
  if (msg.type !== 'frame') return;
  const bitmap = msg.bitmap;
  const crop = msg.crop ?? null;
  const t0 = performance.now();
  try {
    if (!pose || !hands || !ctx || !cropCtx) throw new Error('visão ainda não iniciada');
    // O MediaPipe exige carimbos de tempo estritamente crescentes no modo vídeo.
    const ts = Math.max(lastTs + 1, Math.round(msg.t));
    lastTs = ts;
    const pr = pose.detectForVideo(bitmap, ts);
    const t1 = performance.now();
    // A mão no recorte ampliado em volta do punho: de longe ela fica pequena demais na imagem inteira.
    const hr = hands.detectForVideo(crop ? crop.bitmap : bitmap, ts);
    const t2 = performance.now();
    ctx.drawImage(bitmap, 0, 0, SEG_W, SEG_H);
    const img = ctx.getImageData(0, 0, SEG_W, SEG_H);
    const data = img.data;
    const tests: { a: PixelTest; b: PixelTest } | null = msg.luts
      ? { a: lutTest(msg.luts.a), b: lutTest(msg.luts.b) }
      : msg.models
        ? { a: hsvTest(msg.models.a), b: hsvTest(msg.models.b) }
        : null;
    let cands: { a: Blob[]; b: Blob[] } = { a: [], b: [] };
    if (tests) {
      if (crop) {
        // Cor no recorte (mais pixels na borracha), convertida de volta para a imagem inteira.
        cropCtx.drawImage(crop.bitmap, 0, 0, CROP_SEG, CROP_SEG);
        const cd = cropCtx.getImageData(0, 0, CROP_SEG, CROP_SEG).data;
        const back = (b: Blob): Blob => mapBlob(b, crop.rect);
        cands = { a: findBlobs(cd, CROP_SEG, CROP_SEG, tests.a, [0, 0, 1, 1], 18).map(back), b: findBlobs(cd, CROP_SEG, CROP_SEG, tests.b, [0, 0, 1, 1], 18).map(back) };
      } else {
        const roi = msg.roi ?? [0, 0, 1, 1];
        cands = { a: findBlobs(data, SEG_W, SEG_H, tests.a, roi, 24), b: findBlobs(data, SEG_W, SEG_H, tests.b, roi, 24) };
      }
    }
    const handsOut: HandResult[] = (hr.landmarks ?? []).map((lm, i) => ({
      image: crop ? toLm(lm).map((p) => fromCrop(p, crop.rect)) : toLm(lm),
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
      blobs: { a: cands.a[0] ?? null, b: cands.b[0] ?? null },
      cands,
      handCrop: !!crop,
      ms: { pose: t1 - t0, hand: t2 - t1, seg: performance.now() - t2, total: performance.now() - t0 },
    };
    if (msg.luma) res.luma = lumaStats(data, SEG_W, SEG_H);
    if (msg.sample) res.sample = sampleStats(data, SEG_W, SEG_H, msg.sample);
    if (msg.coverage && msg.models) res.coverage = { a: coverage(data, SEG_W, SEG_H, msg.models.a), b: coverage(data, SEG_W, SEG_H, msg.models.b) };
    if (msg.hist) {
      const neg = new Float32Array(NBINS);
      const nneg = accumulate(neg, data, SEG_W, SEG_H, null, msg.hist.exclude, 2);
      let pos: Float32Array | null = null;
      let npos = 0;
      if (msg.hist.pos) {
        pos = new Float32Array(NBINS);
        npos = accumulate(pos, data, SEG_W, SEG_H, msg.hist.pos, [], 1);
      }
      res.hist = { pos, neg, npos, nneg };
    }
    post(res);
  } catch (err) {
    post({ type: 'error', stage: 'frame', message: String((err as Error)?.message ?? err) });
  } finally {
    bitmap.close();
    crop?.bitmap.close();
  }
};
