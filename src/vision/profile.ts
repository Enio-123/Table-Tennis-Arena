import { DEFAULT_BLACK, DEFAULT_RED, type ColorModel } from './ColorSegmenter';
import { defaultStore, type KeyValueStore } from '../app/Settings';

/** Resultado da calibração: tudo o que liga a imagem da câmera ao espaço do jogo. */
export interface CalibrationProfile {
  version: 1;
  date: string;
  cameraId: string;
  cameraLabel: string;
  width: number;
  height: number;
  fps: number;
  /** Campo de visão horizontal assumido da webcam (graus). */
  hfov: number;
  /** Distância estimada do jogador à câmera na posição de jogo (m). */
  d0: number;
  /** Largura dos ombros na imagem nessa distância (fração da largura da imagem). */
  shoulder0: number;
  /** Centro do quadril na imagem na posição de jogo (fração da largura). */
  x0: number;
  heightCm: number;
  hipHeight: number;
  /** Índice do punho da raquete no MediaPipe Pose (15 = esquerdo, 16 = direito). */
  paddleWrist: 15 | 16;
  /** Cor da face do forehand (lado do polegar). */
  forehand: 'red' | 'black';
  /** Sinal da normal da palma (confirmado mostrando o forehand para a câmera). */
  palmSign: 1 | -1;
  red: ColorModel;
  black: ColorModel;
  /** Eixo maior da lâmina na imagem (px da análise 320x180) na distância d0. */
  bladeMajor0: number;
  /** Multiplicador sugerido de alcance (área de jogo). */
  reach: number;
  /** Correção vertical medida no passo da altura da mesa (m). */
  yOffset: number;
  /** Passos aprovados, com aviso ou reprovados. */
  steps: Record<string, 'ok' | 'aviso' | 'falhou' | 'pulado'>;
}

export const DEFAULT_PROFILE: CalibrationProfile = {
  version: 1,
  date: '',
  cameraId: '',
  cameraLabel: '',
  width: 640,
  height: 360,
  fps: 30,
  hfov: 62,
  d0: 2.0,
  shoulder0: 0.16,
  x0: 0.5,
  heightCm: 175,
  hipHeight: 0.93,
  paddleWrist: 16,
  forehand: 'red',
  palmSign: 1,
  red: DEFAULT_RED,
  black: DEFAULT_BLACK,
  bladeMajor0: 26,
  reach: 1,
  yOffset: 0,
  steps: {},
};

const KEY = 'tta.calibration.v1';

export function loadProfile(store: KeyValueStore = defaultStore()): CalibrationProfile | null {
  try {
    const raw = store.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as CalibrationProfile;
    if (p.version !== 1) return null;
    return { ...DEFAULT_PROFILE, ...p };
  } catch {
    return null;
  }
}

export function saveProfile(p: CalibrationProfile, store: KeyValueStore = defaultStore()): void {
  store.setItem(KEY, JSON.stringify(p));
}

export function clearProfile(store: KeyValueStore = defaultStore()): void {
  store.removeItem(KEY);
}
