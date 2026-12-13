import { DEFAULT_BLACK, DEFAULT_RED, type ColorModel } from './ColorSegmenter';
import type { Grip } from './GripModel';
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
  /** Semieixo maior da lâmina na imagem (px da análise 320x180) na distância d0. */
  bladeMajor0: number;
  /** Multiplicador sugerido de alcance (área de jogo). */
  reach: number;
  /** Correção vertical medida no passo da altura da mesa (m). */
  yOffset: number;
  /** Passos aprovados, com aviso ou reprovados. */
  steps: Record<string, 'ok' | 'aviso' | 'falhou' | 'pulado'>;
  /**
   * Detector de cor treinado com as imagens do jogador (base64 de 2048 bytes
   * por face; a = borracha colorida, b = preta) e quanto ele acertou na
   * calibração (tpr = borracha aceita, fpr = fundo confundido).
   */
  colorLut?: { a: string; b: string; tprA: number; fprA: number; tprB: number; fprB: number };
  /** Pegada aprendida: centro da lâmina em relação à mão (modelo da mão e pontos da mão do corpo). */
  gripHand?: Grip;
  gripPose?: Grip;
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
  bladeMajor0: 10.5,
  reach: 1,
  yOffset: 0,
  steps: {},
};

/** Raio da lâmina (7,9 cm) em px da análise (320 de largura) a `d` metros, com campo de visão `hfov`. */
export function expectedBladeMajor(d: number, hfov: number): number {
  return (0.079 / (2 * Math.max(0.3, d) * Math.tan((hfov * Math.PI) / 360))) * 320;
}

const KEY = 'tta.calibration.v1';

export function loadProfile(store: KeyValueStore = defaultStore()): CalibrationProfile | null {
  try {
    const raw = store.getItem(KEY);
    if (!raw) return null;
    const p = JSON.parse(raw) as CalibrationProfile;
    if (p.version !== 1) return null;
    const out = { ...DEFAULT_PROFILE, ...p };
    // Sem o passo do tamanho, o tamanho da lâmina vem da distância medida (a versão 1.0 usava um valor fixo errado).
    const t = out.steps?.tamanho;
    if (t !== 'ok' && t !== 'aviso') out.bladeMajor0 = expectedBladeMajor(out.d0, out.hfov);
    return out;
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
