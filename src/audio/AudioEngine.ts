/**
 * Sons do jogo sintetizados na hora com Web Audio (nenhum arquivo de áudio):
 * batida na raquete (madeira + borracha), quique na mesa, rede, chão, saque,
 * ponto e sons da interface. O volume e o timbre seguem a velocidade real do
 * impacto vindo da física.
 */
export type SoundName = 'hover' | 'click' | 'back' | 'toss' | 'point-win' | 'point-lose' | 'game' | 'match-win' | 'match-lose' | 'serve-ready' | 'countdown';

export interface Volumes {
  master: number;
  effects: number;
  ui: number;
}

export class AudioEngine {
  private ctx: AudioContext | null = null;
  private master!: GainNode;
  private fx!: GainNode;
  private ui!: GainNode;
  private noise!: AudioBuffer;
  private volumes: Volumes = { master: 0.8, effects: 0.9, ui: 0.6 };
  private lastImpact = 0;

  /** Precisa ser chamado depois de um gesto do usuário (regra dos navegadores). */
  unlock(): void {
    if (typeof window === 'undefined' || typeof AudioContext === 'undefined') return;
    if (!this.ctx) {
      const ctx = new AudioContext({ latencyHint: 'interactive' });
      this.ctx = ctx;
      this.master = ctx.createGain();
      this.fx = ctx.createGain();
      this.ui = ctx.createGain();
      const comp = ctx.createDynamicsCompressor();
      comp.threshold.value = -10;
      comp.ratio.value = 4;
      this.fx.connect(this.master);
      this.ui.connect(this.master);
      this.master.connect(comp).connect(ctx.destination);
      const len = Math.floor(ctx.sampleRate * 0.5);
      this.noise = ctx.createBuffer(1, len, ctx.sampleRate);
      const d = this.noise.getChannelData(0);
      let seed = 12345;
      for (let i = 0; i < len; i++) {
        seed = (seed * 1103515245 + 12345) & 0x7fffffff;
        d[i] = (seed / 0x3fffffff - 1) * 0.9;
      }
      this.applyVolumes();
    }
    if (this.ctx.state === 'suspended') void this.ctx.resume();
  }

  setVolumes(v: Volumes): void {
    this.volumes = { ...v };
    this.applyVolumes();
  }

  private applyVolumes(): void {
    if (!this.ctx) return;
    this.master.gain.value = this.volumes.master;
    this.fx.gain.value = this.volumes.effects;
    this.ui.gain.value = this.volumes.ui;
  }

  private get ready(): boolean {
    return !!this.ctx && this.ctx.state === 'running';
  }

  private tone(out: AudioNode, freq: number, start: number, dur: number, gain: number, type: OscillatorType = 'sine', endFreq?: number): void {
    const ctx = this.ctx!;
    const o = ctx.createOscillator();
    const g = ctx.createGain();
    o.type = type;
    o.frequency.setValueAtTime(freq, start);
    if (endFreq) o.frequency.exponentialRampToValueAtTime(endFreq, start + dur);
    g.gain.setValueAtTime(0.0001, start);
    g.gain.exponentialRampToValueAtTime(gain, start + 0.003);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    o.connect(g).connect(out);
    o.start(start);
    o.stop(start + dur + 0.02);
  }

  private burst(out: AudioNode, start: number, dur: number, gain: number, freq: number, q: number, type: BiquadFilterType = 'bandpass'): void {
    const ctx = this.ctx!;
    const src = ctx.createBufferSource();
    src.buffer = this.noise;
    const f = ctx.createBiquadFilter();
    f.type = type;
    f.frequency.value = freq;
    f.Q.value = q;
    const g = ctx.createGain();
    g.gain.setValueAtTime(gain, start);
    g.gain.exponentialRampToValueAtTime(0.0001, start + dur);
    src.connect(f).connect(g).connect(out);
    src.start(start, Math.random() * 0.3);
    src.stop(start + dur + 0.02);
  }

  /** Batida na raquete. `speed` = velocidade relativa no impacto (m/s). */
  paddle(speed: number, pan = 0): void {
    if (!this.ready) return;
    const ctx = this.ctx!;
    const t = ctx.currentTime;
    if (t - this.lastImpact < 0.01) return;
    this.lastImpact = t;
    const out = this.panned(pan);
    const a = Math.min(1, 0.25 + speed / 22);
    this.tone(out, 820 + speed * 18, t, 0.05, 0.55 * a, 'triangle', 520);
    this.tone(out, 1900 + speed * 25, t, 0.018, 0.25 * a, 'sine');
    this.burst(out, t, 0.035, 0.6 * a, 2400, 1.4);
  }

  /** Quique na mesa: clique seco e agudo. */
  table(speed: number, pan = 0): void {
    if (!this.ready) return;
    const t = this.ctx!.currentTime;
    const out = this.panned(pan);
    const a = Math.min(1, 0.2 + speed / 14);
    this.tone(out, 2350, t, 0.03, 0.45 * a, 'sine', 1700);
    this.tone(out, 640, t, 0.045, 0.25 * a, 'triangle', 420);
    this.burst(out, t, 0.022, 0.4 * a, 3800, 2);
  }

  net(speed: number): void {
    if (!this.ready) return;
    const t = this.ctx!.currentTime;
    const a = Math.min(1, 0.25 + speed / 12);
    this.tone(this.fx, 190, t, 0.12, 0.35 * a, 'sine', 120);
    this.burst(this.fx, t, 0.08, 0.25 * a, 700, 0.8, 'lowpass');
  }

  floor(speed: number): void {
    if (!this.ready) return;
    const t = this.ctx!.currentTime;
    const a = Math.min(0.8, 0.1 + speed / 16);
    this.tone(this.fx, 1500, t, 0.04, 0.22 * a, 'sine', 900);
    this.burst(this.fx, t, 0.03, 0.18 * a, 2000, 1.2);
  }

  private panned(pan: number): AudioNode {
    const ctx = this.ctx!;
    if (typeof ctx.createStereoPanner !== 'function') return this.fx;
    const p = ctx.createStereoPanner();
    p.pan.value = Math.max(-1, Math.min(1, pan));
    p.connect(this.fx);
    return p;
  }

  play(name: SoundName): void {
    if (!this.ready) return;
    const t = this.ctx!.currentTime;
    const ui = this.ui;
    switch (name) {
      case 'hover':
        this.tone(ui, 2400, t, 0.025, 0.06, 'sine');
        break;
      case 'click':
        // Clique "pesado" com varredura curta, no espírito dos menus de jogo competitivo.
        this.burst(ui, t, 0.09, 0.35, 900, 0.7, 'lowpass');
        this.tone(ui, 1250, t, 0.06, 0.22, 'square', 620);
        this.tone(ui, 2600, t + 0.012, 0.04, 0.08, 'sine');
        break;
      case 'back':
        this.tone(ui, 700, t, 0.07, 0.16, 'triangle', 420);
        break;
      case 'toss':
        this.burst(this.fx, t, 0.12, 0.06, 1200, 0.6, 'highpass');
        break;
      case 'serve-ready':
        this.tone(ui, 880, t, 0.08, 0.12, 'sine');
        break;
      case 'countdown':
        this.tone(ui, 660, t, 0.1, 0.16, 'sine');
        break;
      case 'point-win':
        this.tone(ui, 784, t, 0.12, 0.16, 'triangle');
        this.tone(ui, 1175, t + 0.09, 0.18, 0.16, 'triangle');
        break;
      case 'point-lose':
        this.tone(ui, 523, t, 0.14, 0.14, 'triangle');
        this.tone(ui, 392, t + 0.1, 0.2, 0.12, 'triangle');
        break;
      case 'game':
        [659, 784, 988].forEach((f, i) => this.tone(ui, f, t + i * 0.09, 0.2, 0.15, 'triangle'));
        break;
      case 'match-win':
        [523, 659, 784, 1047].forEach((f, i) => this.tone(ui, f, t + i * 0.11, 0.35, 0.17, 'triangle'));
        break;
      case 'match-lose':
        [494, 440, 392].forEach((f, i) => this.tone(ui, f, t + i * 0.14, 0.3, 0.14, 'triangle'));
        break;
    }
  }
}
