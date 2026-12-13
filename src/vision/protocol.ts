import type { Blob, ColorModel, HSVStats } from './ColorSegmenter';
import type { Rect } from './ColorLearner';

export interface Lm {
  x: number;
  y: number;
  z: number;
  v?: number;
}

export interface PoseResult {
  image: Lm[];
  world: Lm[];
}

export interface HandResult {
  image: Lm[];
  world: Lm[];
  /** Rótulo do MediaPipe (pensado para imagem espelhada; não usamos para saber a mão). */
  label: string;
  score: number;
}

export interface FrameRequest {
  type: 'frame';
  id: number;
  /** Instante da captura (performance.now() da página, ms). */
  t: number;
  bitmap: ImageBitmap;
  models: { a: ColorModel; b: ColorModel } | null;
  /** Detector de cor treinado na calibração (tem prioridade sobre os modelos HSV). */
  luts?: { a: Uint8Array; b: Uint8Array } | null;
  /** Região onde procurar a raquete (normalizada) ou null para a imagem toda. */
  roi: [number, number, number, number] | null;
  /**
   * Recorte ampliado em volta do punho da raquete, tirado da imagem da câmera
   * em resolução cheia: a mão e a borracha aparecem bem maiores para os modelos.
   */
  crop?: { bitmap: ImageBitmap; rect: Rect } | null;
  luma?: boolean;
  sample?: [number, number, number, number];
  coverage?: boolean;
  /** Histogramas de cor para treinar o detector: dentro de `pos` (borracha) e fora de `exclude` (fundo). */
  hist?: { pos: Rect | null; exclude: Rect[] };
}

export type PoseModel = 'full' | 'lite';

export type ToWorker = { type: 'init'; base: string; delegate: 'GPU' | 'CPU'; pose?: PoseModel; strict?: boolean } | FrameRequest;

export interface FrameResult {
  type: 'result';
  id: number;
  t: number;
  width: number;
  height: number;
  pose: PoseResult | null;
  hands: HandResult[];
  blobs: { a: Blob | null; b: Blob | null };
  /** Até 3 manchas de cada face, da maior para a menor (o rastreador escolhe a que bate com a mão). */
  cands?: { a: Blob[]; b: Blob[] };
  /** A mão foi procurada no recorte ampliado (true) ou na imagem toda. */
  handCrop?: boolean;
  luma?: { mean: number; std: number };
  sample?: HSVStats;
  coverage?: { a: number; b: number };
  hist?: { pos: Float32Array | null; neg: Float32Array; npos: number; nneg: number };
  ms: { pose: number; hand: number; seg: number; total: number };
}

export type FromWorker =
  | { type: 'ready'; delegate: 'GPU' | 'CPU'; pose: PoseModel }
  | { type: 'error'; message: string; stage: 'init' | 'frame' }
  | FrameResult;
