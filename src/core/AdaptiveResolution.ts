/**
 * Resolução automática para segurar 60 FPS. Mede o intervalo real entre
 * quadros e, quando a média de uma janela fica abaixo da meta, baixa a escala
 * de resolução em degraus; quando o jogo fica estável na meta por um bom
 * tempo, sobe de novo. Se uma subida derrubar o FPS logo em seguida, aquele
 * nível fica travado por um minuto (evita ficar subindo e descendo).
 * A física não muda: ela roda em passo fixo, separada do desenho.
 */
export interface AdaptiveOptions {
  min: number;
  step: number;
  /** Abaixo disso (média da janela) a resolução desce. */
  lowFps: number;
  /** Acima disso a janela conta como estável. */
  highFps: number;
  /** Tamanho da janela de medida (s). */
  window: number;
  /** Tempo estável antes de subir um degrau (s). */
  upAfter: number;
}

const DEFAULTS: AdaptiveOptions = { min: 0.6, step: 0.1, lowFps: 50, highFps: 57, window: 2, upAfter: 10 };

export class AdaptiveResolution {
  scale = 1;
  private readonly o: AdaptiveOptions;
  private sumMs = 0;
  private frames = 0;
  private stableFor = 0;
  /** Janelas medidas desde a última subida de resolução. */
  private windowsSinceRaise = Infinity;
  private lockedFor = 0;
  /** Escala máxima permitida enquanto um nível estiver travado. */
  private ceiling = 1;
  /** Tempo (ms) a ignorar: carregamento e compilação de shaders travam os primeiros quadros. */
  private holdMs = 3000;

  constructor(opts: Partial<AdaptiveOptions> = {}) {
    this.o = { ...DEFAULTS, ...opts };
  }

  /** Registra um quadro (ms desde o anterior). Devolve a nova escala quando ela muda. */
  push(frameMs: number): number | null {
    // Aba escondida, troca de janela ou pausa longa do navegador: não é desempenho do jogo.
    if (!(frameMs > 0) || frameMs > 250) return null;
    if (this.holdMs > 0) {
      this.holdMs -= frameMs;
      return null;
    }
    this.sumMs += frameMs;
    this.frames++;
    if (this.sumMs < this.o.window * 1000) return null;
    const secs = this.sumMs / 1000;
    const fps = this.frames / secs;
    this.sumMs = 0;
    this.frames = 0;
    this.windowsSinceRaise++;
    if (this.lockedFor > 0) {
      this.lockedFor -= secs;
      if (this.lockedFor <= 0) this.ceiling = 1;
    }
    if (fps < this.o.lowFps) {
      this.stableFor = 0;
      if (this.scale <= this.o.min + 1e-6) return null;
      // Caiu logo depois de subir: esse nível não aguenta, trava abaixo dele por 60 s.
      if (this.windowsSinceRaise <= 2) {
        this.ceiling = this.scale - this.o.step;
        this.lockedFor = 60;
      }
      this.scale = Math.max(this.o.min, round(this.scale - this.o.step));
      return this.scale;
    }
    if (fps >= this.o.highFps) {
      this.stableFor += secs;
      if (this.stableFor >= this.o.upAfter && this.scale < Math.min(1, this.ceiling) - 1e-6) {
        this.stableFor = 0;
        this.windowsSinceRaise = 0;
        this.scale = Math.min(1, this.ceiling, round(this.scale + this.o.step));
        return this.scale;
      }
    } else this.stableFor = 0;
    return null;
  }

  /** Ignora os próximos segundos (troca de cena, carregamento). */
  hold(seconds = 3): void {
    this.holdMs = seconds * 1000;
    this.sumMs = 0;
    this.frames = 0;
  }

  reset(): void {
    this.scale = 1;
    this.holdMs = 0;
    this.sumMs = 0;
    this.frames = 0;
    this.stableFor = 0;
    this.windowsSinceRaise = Infinity;
    this.lockedFor = 0;
    this.ceiling = 1;
  }
}

function round(x: number): number {
  return Math.round(x * 100) / 100;
}
