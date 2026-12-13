import type { CameraMode, ExposureRange } from './CameraManager';

/**
 * Estados da opção "Manter 30 quadros com pouca luz":
 * - desligado: opção desligada nas Configurações;
 * - observando: câmera normal, conferindo os quadros;
 * - testando: exposição travada agora, medindo se voltou aos quadros do modo;
 * - travada: deu certo (quadros de volta e imagem clara o bastante);
 * - sem-controle: a câmera não deixa o navegador mexer na exposição;
 * - sem-ganho: travou, mas os quadros não subiram (destravou de novo);
 * - escuro-demais: os quadros subiram, mas a imagem ficou escura demais (destravou);
 * - ja-manual: a exposição já estava no manual, ajustada fora do jogo (não mexe).
 */
export type Keep30State = 'desligado' | 'observando' | 'testando' | 'travada' | 'sem-controle' | 'sem-ganho' | 'escuro-demais' | 'ja-manual';

/** O que o controle usa da câmera (o CameraManager cumpre; os testes usam um falso). */
export interface ExposureCamera {
  readonly state: string;
  readonly mode: CameraMode | null;
  readonly sourceFps: number;
  /** Modo de exposição que a câmera informa agora ('continuous', 'manual' ou null). */
  readonly exposureMode: string | null;
  exposureRange(): ExposureRange | null;
  lockExposure(fps: number): Promise<number>;
  unlockExposure(): Promise<void>;
}

/** Abaixo disto (quadros/s chegando) a câmera está "pela metade". */
export const KEEP30_LOW_FPS = 20;
/** O modo combinado precisa prometer pelo menos isto para valer a pena travar. */
export const KEEP30_MODE_MIN = 24;
/** Depois de travar, os quadros precisam chegar a isto. */
export const KEEP30_GOOD_FPS = 24;
/** Brilho médio mínimo (0-255) com a exposição travada: abaixo disso a imagem fica escura demais para rastrear. */
export const KEEP30_MIN_LUMA = 40;
/** Segundos seguidos com poucos quadros antes de travar. */
const LOW_HOLD = 3;
/** Segundos medindo depois de travar. */
const TEST_TIME = 2.5;
/** Segundos a mais esperando uma medida de brilho. */
const LUMA_WAIT = 2;

/**
 * Com pouca luz a webcam alonga cada foto e cai de 30 para 15 quadros/s (e os
 * golpes ficam borrados). Se a opção estiver ligada, a câmera prometer 30 e
 * chegarem menos de 20 por 3 s, trava a exposição no maior tempo que cabe em um
 * quadro, mede de novo e só mantém se os quadros subirem e a imagem continuar
 * clara o bastante; senão destrava. Tudo medido, nada presumido.
 */
export class Keep30 {
  enabled = false;
  state: Keep30State = 'desligado';
  /** Quadros por segundo antes e depois de travar (para mostrar o resultado). */
  before = 0;
  after = 0;
  private lowSince = -1;
  private testSince = -1;
  private working = false;

  constructor(private readonly cam: ExposureCamera) {}

  /** Câmera aberta de novo: começa a observar do zero. */
  reset(): void {
    this.state = this.enabled ? 'observando' : 'desligado';
    this.lowSince = -1;
    this.testSince = -1;
    this.before = this.after = 0;
  }

  /** Quer uma medida de brilho agora (conferir a imagem com a exposição travada). */
  wantsLuma(now: number): boolean {
    return this.state === 'testando' && now - this.testSince >= 1;
  }

  /**
   * Chamado de tempos em tempos. `luma` = última medida de brilho da imagem
   * (0-255) e a hora dela, ou null.
   */
  async tick(now: number, luma: { t: number; mean: number } | null): Promise<void> {
    if (this.working) return;
    if (!this.enabled) {
      if (this.state === 'testando' || this.state === 'travada') await this.release('desligado');
      else this.state = 'desligado';
      return;
    }
    if (this.state === 'desligado') this.reset();
    if (this.cam.state !== 'ao-vivo') return;
    const mode = this.cam.mode?.frameRate ?? 0;
    const src = this.cam.sourceFps;
    if (this.state === 'observando') {
      if (mode >= KEEP30_MODE_MIN && src > 0 && src < KEEP30_LOW_FPS) {
        if (this.lowSince < 0) this.lowSince = now;
        if (now - this.lowSince < LOW_HOLD) return;
        if (!this.cam.exposureRange()) {
          this.state = 'sem-controle';
          return;
        }
        if (this.cam.exposureMode === 'manual') {
          // Alguém ajustou a exposição à mão em outro programa: respeita.
          this.state = 'ja-manual';
          return;
        }
        this.before = src;
        this.working = true;
        try {
          await this.cam.lockExposure(Math.min(30, mode));
          this.state = 'testando';
          this.testSince = now;
        } catch {
          this.state = 'sem-controle';
        } finally {
          this.working = false;
        }
      } else this.lowSince = -1;
      return;
    }
    if (this.state === 'testando') {
      if (now - this.testSince < TEST_TIME) return;
      this.after = src;
      if (src < Math.max(KEEP30_GOOD_FPS, this.before + 4)) {
        await this.release('sem-ganho');
        return;
      }
      const fresh = luma && luma.t >= this.testSince + 1 ? luma.mean : null;
      if (fresh === null) {
        if (now - this.testSince < TEST_TIME + LUMA_WAIT) return;
      } else if (fresh < KEEP30_MIN_LUMA) {
        await this.release('escuro-demais');
        return;
      }
      this.state = 'travada';
    }
    // travada, sem-controle, sem-ganho, escuro-demais, ja-manual: decidido para esta abertura da câmera.
  }

  private async release(state: Keep30State): Promise<void> {
    this.working = true;
    try {
      await this.cam.unlockExposure();
    } catch {
      /* a câmera recusou: fica como está */
    } finally {
      this.working = false;
    }
    this.state = state;
  }
}
