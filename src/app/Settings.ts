import type { Quality } from '../rendering/RenderingEngine';
import type { Difficulty } from '../ai/AIEngine';

export type ControlMode = 'camera' | 'mouse';
export type Handedness = 'destro' | 'canhoto';
export type AssistLevel = 'nenhuma' | 'leve' | 'media' | 'alta';
/** Como a câmera move a raquete: 2D (lado e altura medidos, padrão) ou 3D (experimental). */
export type CameraMode = '2d' | '3d';
/**
 * Como a raquete é desenhada entre os quadros da câmera no 2D: equilibrado
 * (padrão), liso (sem passar do ponto, mais atraso) ou rápido (menos atraso,
 * passa mais do ponto ao parar de repente).
 */
export type CameraSmooth = 'equilibrado' | 'liso' | 'rapido';

export interface Settings {
  quality: Quality;
  /** Baixa a resolução sozinha quando o FPS cai (e volta quando sobra folga). */
  autoResolution: boolean;
  showPerf: boolean;
  fov: number;
  control: ControlMode;
  handedness: Handedness;
  cameraId: string;
  cameraPreview: boolean;
  assist: AssistLevel;
  cameraMode: CameraMode;
  cameraSmooth: CameraSmooth;
  /**
   * Com pouca luz a webcam cai para metade dos quadros: ligado (padrão desde a
   * 1.4), o jogo percebe e trava a exposição sozinho para manter os quadros
   * (só se a câmera deixar, medindo antes e depois e desfazendo se não ajudar;
   * a imagem fica mais escura). Chave nova na 1.4: o "desligado" padrão da
   * 1.3.1 não fica guardado.
   */
  keep30Auto: boolean;
  /** Multiplica o alcance real do braço e do passo lateral (salas pequenas). */
  reach: number;
  volumeMaster: number;
  volumeEffects: number;
  volumeUi: number;
  ballTrail: boolean;
  difficulty: Difficulty;
  bestOf: number;
  playerName: string;
}

export const DEFAULT_SETTINGS: Settings = {
  quality: 'alta',
  autoResolution: true,
  showPerf: false,
  fov: 62,
  control: 'mouse',
  handedness: 'destro',
  cameraId: '',
  cameraPreview: true,
  assist: 'leve',
  cameraMode: '2d',
  cameraSmooth: 'equilibrado',
  keep30Auto: true,
  reach: 1,
  volumeMaster: 0.8,
  volumeEffects: 0.9,
  volumeUi: 0.6,
  ballTrail: true,
  difficulty: 'intermediario',
  bestOf: 3,
  playerName: 'Jogador',
};

/** Quanto a devolução é puxada para a devolução ideal (0 = física pura). */
export const ASSIST_AMOUNT: Record<AssistLevel, number> = { nenhuma: 0, leve: 0.25, media: 0.5, alta: 0.75 };

const KEY = 'tta.settings.v1';

export interface KeyValueStore {
  getItem(key: string): string | null;
  setItem(key: string, value: string): void;
  removeItem(key: string): void;
}

/** Armazena em localStorage quando existe; senão, só em memória (navegação privada). */
export function defaultStore(): KeyValueStore {
  try {
    const ls = globalThis.localStorage;
    const probe = '__tta_probe__';
    ls.setItem(probe, '1');
    ls.removeItem(probe);
    return ls;
  } catch {
    const mem = new Map<string, string>();
    return {
      getItem: (k) => mem.get(k) ?? null,
      setItem: (k, v) => void mem.set(k, v),
      removeItem: (k) => void mem.delete(k),
    };
  }
}

export class SettingsStore {
  private value: Settings;
  private listeners = new Set<(s: Settings) => void>();

  constructor(private readonly store: KeyValueStore = defaultStore()) {
    this.value = { ...DEFAULT_SETTINGS };
    const raw = store.getItem(KEY);
    if (raw) {
      try {
        const parsed = JSON.parse(raw) as Partial<Settings>;
        for (const k of Object.keys(DEFAULT_SETTINGS) as (keyof Settings)[]) {
          if (parsed[k] !== undefined && typeof parsed[k] === typeof DEFAULT_SETTINGS[k]) {
            (this.value as unknown as Record<string, unknown>)[k] = parsed[k];
          }
        }
      } catch {
        // Configuração corrompida: volta ao padrão.
      }
    }
  }

  get(): Settings {
    return this.value;
  }

  set<K extends keyof Settings>(key: K, v: Settings[K]): void {
    this.value = { ...this.value, [key]: v };
    this.store.setItem(KEY, JSON.stringify(this.value));
    for (const l of this.listeners) l(this.value);
  }

  onChange(fn: (s: Settings) => void): () => void {
    this.listeners.add(fn);
    return () => this.listeners.delete(fn);
  }
}
