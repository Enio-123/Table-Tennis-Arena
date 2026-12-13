import type { Blob, ColorModel, HSVStats } from './ColorSegmenter';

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
  /** Região onde procurar a raquete (normalizada) ou null para a imagem toda. */
  roi: [number, number, number, number] | null;
  luma?: boolean;
  sample?: [number, number, number, number];
  coverage?: boolean;
}

export type ToWorker = { type: 'init'; base: string; delegate: 'GPU' | 'CPU'; strict?: boolean } | FrameRequest;

export interface FrameResult {
  type: 'result';
  id: number;
  t: number;
  width: number;
  height: number;
  pose: PoseResult | null;
  hands: HandResult[];
  blobs: { a: Blob | null; b: Blob | null };
  luma?: { mean: number; std: number };
  sample?: HSVStats;
  coverage?: { a: number; b: number };
  ms: { pose: number; hand: number; seg: number; total: number };
}

export type FromWorker =
  | { type: 'ready'; delegate: 'GPU' | 'CPU' }
  | { type: 'error'; message: string; stage: 'init' | 'frame' }
  | FrameResult;
