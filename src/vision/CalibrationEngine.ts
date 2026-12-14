import type { Keep30State } from './Keep30';
import { keep30Text, rateIssue, rateMessage } from './cameraRates';
import * as THREE from 'three';
import { modelFromStats, type ColorModel, type HSVStats } from './ColorSegmenter';
import { encodeLut, NBINS, shrinkRect, trainPair, type Rect } from './ColorLearner';
import { GripLearner } from './GripModel';
import type { TrackState } from './VisionSystem';
import { DEFAULT_PROFILE, expectedBladeMajor, type CalibrationProfile } from './profile';
import { P } from './HumanTrackingEngine';
import type { FrameRequest } from './protocol';

export type StepId =
  | 'camera'
  | 'luz'
  | 'enquadramento'
  | 'altura'
  | 'distancia'
  | 'mao'
  | 'cor-forehand'
  | 'cor-backhand'
  | 'tamanho'
  | 'area'
  | 'mesa'
  | 'movimento';

export type StepStatus = 'ok' | 'aviso' | 'falhou' | 'pulado';

export interface StepInfo {
  id: StepId;
  title: string;
  instr: string;
  required: boolean;
  /** Retângulo (normalizado, imagem sem espelho) onde mostrar a raquete. */
  box?: [number, number, number, number];
}

export const SAMPLE_BOX: [number, number, number, number] = [0.42, 0.3, 0.58, 0.58];
/** Borracha = miolo do quadrado; fundo = tudo fora de um quadrado bem maior (a lâmina pode passar da borda). */
export const SAMPLE_POS: Rect = shrinkRect(SAMPLE_BOX, 0.7);
export const SAMPLE_EXCLUDE: Rect = shrinkRect(SAMPLE_BOX, 2.0);

export const STEPS: StepInfo[] = [
  { id: 'camera', title: 'Câmera', instr: 'Coloque a webcam em cima ou embaixo da tela, de frente para você. Vamos medir resolução e quadros por segundo.', required: true },
  { id: 'luz', title: 'Iluminação', instr: 'Deixe o ambiente bem iluminado, com a luz na sua frente (não atrás de você).', required: false },
  { id: 'enquadramento', title: 'Enquadramento', instr: 'Fique na posição de jogo. Ombros, quadril e as duas mãos precisam aparecer inteiros na imagem.', required: true },
  { id: 'altura', title: 'Sua altura', instr: 'Informe sua altura. Ela ajusta a altura dos seus braços em relação à mesa virtual.', required: false },
  { id: 'distancia', title: 'Distância', instr: 'Fique parado na posição de jogo, de frente para a câmera, por 2 segundos.', required: true },
  { id: 'mao', title: 'Mão da raquete', instr: 'Levante a mão que segura a raquete acima da cabeça e segure por 1 segundo.', required: true },
  { id: 'cor-forehand', title: 'Face do forehand', instr: 'Mostre a face do forehand (a do lado do polegar) de frente para a câmera, enchendo o quadrado. Não precisa trocar de roupa nem esconder a raquete: o jogo aprende o seu fundo sozinho.', required: true, box: SAMPLE_BOX },
  { id: 'cor-backhand', title: 'Face do backhand', instr: 'Agora vire a raquete e mostre a outra face, enchendo o quadrado.', required: true, box: SAMPLE_BOX },
  { id: 'tamanho', title: 'Tamanho e pegada', instr: 'Volte para a posição de jogo e segure a raquete parada, de frente para a câmera, ao lado do rosto. O jogo mede o tamanho dela e aprende a sua pegada.', required: false },
  { id: 'area', title: 'Área de jogo', instr: 'Dê um passo grande para a esquerda e depois para a direita, até o limite do seu espaço.', required: false },
  { id: 'mesa', title: 'Altura da mesa', instr: 'Segure a raquete parada na altura da cintura, como se ela estivesse na borda da mesa.', required: false },
  { id: 'movimento', title: 'Teste de movimento', instr: 'Faça 5 forehands e 5 backhands no ar, no seu ritmo de jogo.', required: false },
];

export interface StepEval {
  status: StepStatus | 'medindo';
  message: string;
  measures: [string, string][];
  /** 0..1, quanto falta para concluir a medição. */
  progress: number;
}

export interface CameraInfo {
  width: number;
  height: number;
  fps: number;
  processedFps: number;
  latencyMs: number;
  delegate: string;
  label: string;
  id: string;
  /** Modelo do corpo em uso (full = preciso, lite = leve). */
  poseModel?: string;
  /** Quadros/s que a câmera entrega ao navegador (fps = os que chegam à página). */
  sourceFps?: number;
  /** Modo combinado com a câmera: resolução e quadros/s prometidos. */
  modeW?: number;
  modeH?: number;
  modeFps?: number;
  /** Estado da opção "Manter 30 quadros com pouca luz". */
  keep30?: Keep30State;
  /** Vídeo da câmera do celular (pela rede): a exposição é dele e os quadros podem se perder no Wi-Fi. */
  phone?: boolean;
  /** Como os quadros vão para a análise: 'direto' ou 'canvas' (câmera que a cópia direta enxerga escura). */
  grab?: string;
}

/** Passo da câmera quando o vídeo vem do celular (no lugar da dica da webcam). */
export const PHONE_CAMERA_INSTR =
  'Deite o celular de lado, firme, a uns 2 m de você, na altura da cintura ou do peito. Vamos medir a resolução e os quadros que chegam pelo Wi-Fi.';

/** Medidas extras que um passo pede ao worker. */
export type CalibrationWants = Pick<FrameRequest, 'luma' | 'sample' | 'coverage' | 'hist'>;

/** Tempo tentando ler a cor antes de liberar o passo com aviso (o jogo segue pela mão). */
const COLOR_GIVE_UP_S = 15;

function addInto(dst: Float32Array, src: Float32Array): void {
  for (let i = 0; i < dst.length; i++) dst[i] += src[i];
}

function pct(x: number, digits = 0): string {
  return `${(x * 100).toFixed(digits).replace('.', ',')}%`;
}

function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

/** Estatística de amostra de cor: consistente o bastante para virar modelo? */
export function sampleIsUsable(st: HSVStats): boolean {
  if (st.count < 50) return false;
  const dark = st.val < 0.34 && st.sat < 0.45;
  if (dark) return st.valStd < 0.15;
  return st.sat > 0.35 && st.hueSpread < 30;
}

/** As duas faces precisam ser distinguíveis pela cor. */
export function modelsDistinct(a: ColorModel, b: ColorModel): boolean {
  if (a.kind !== b.kind) return true;
  if (a.kind === 'escuro') return false;
  const d = Math.abs(a.hue - b.hue) % 360;
  return Math.min(d, 360 - d) > 40;
}

/**
 * Calibração em 12 passos com medições reais. Cada passo acumula leituras
 * por um tempo e só é aprovado quando os números passam do mínimo. Os passos
 * obrigatórios precisam ser aprovados para jogar com a câmera.
 */
export class CalibrationEngine {
  index = 0;
  readonly results: Partial<Record<StepId, StepStatus>> = {};
  profile: CalibrationProfile;
  heightCm: number;
  private acc: { t0: number; vals: number[]; vals2: number[]; extra: number[]; good: number; total: number; strokes0: number; seen: number; done: StepEval | null } = this.freshAcc();
  private fhModel: ColorModel | null = null;
  /** Histogramas para treinar o detector de cor: borracha de cada face e fundo (roupa, pele, parede). */
  private posFh = new Float32Array(NBINS);
  private posBh = new Float32Array(NBINS);
  private neg = new Float32Array(NBINS);
  private nPosFh = 0;
  private nPosBh = 0;
  private nNeg = 0;
  /** Votos sobre o sinal da palma (+ confirma, - inverte), com o forehand virado para a câmera. */
  private palmVotes = 0;
  private gripHand = new GripLearner();
  private gripPose = new GripLearner();
  private lastState: TrackState | null = null;
  private now = 0;

  constructor(base: CalibrationProfile | null) {
    this.profile = { ...(base ?? DEFAULT_PROFILE), steps: { ...(base?.steps ?? {}) } };
    this.heightCm = this.profile.heightCm;
  }

  private freshAcc() {
    return { t0: -1, vals: [] as number[], vals2: [] as number[], extra: [] as number[], good: 0, total: 0, strokes0: 0, seen: 0, done: null as StepEval | null };
  }

  get step(): StepInfo {
    return STEPS[this.index];
  }

  go(i: number): void {
    this.index = THREE.MathUtils.clamp(i, 0, STEPS.length - 1);
    this.acc = this.freshAcc();
    // Refazer uma face recomeça só a amostra dela (o fundo aprendido continua valendo).
    if (this.step.id === 'cor-forehand') {
      this.posFh.fill(0);
      this.nPosFh = 0;
      this.palmVotes = 0;
    } else if (this.step.id === 'cor-backhand') {
      this.posBh.fill(0);
      this.nPosBh = 0;
    }
  }

  next(): void {
    this.go(this.index + 1);
  }

  skip(): void {
    if (this.step.required) return;
    this.results[this.step.id] = 'pulado';
    this.next();
  }

  /** Pode jogar com a câmera? Todos os obrigatórios aprovados (ok ou aviso). */
  canFinish(): boolean {
    return STEPS.filter((s) => s.required).every((s) => this.results[s.id] === 'ok' || this.results[s.id] === 'aviso');
  }

  missingRequired(): string[] {
    return STEPS.filter((s) => s.required && !(this.results[s.id] === 'ok' || this.results[s.id] === 'aviso')).map((s) => s.title);
  }

  setHeight(cm: number): void {
    this.heightCm = THREE.MathUtils.clamp(Math.round(cm), 120, 220);
  }

  finish(cam: CameraInfo): CalibrationProfile {
    const p = this.profile;
    p.version = 1;
    p.date = new Date().toISOString();
    p.cameraId = cam.id;
    p.cameraLabel = cam.label;
    p.width = cam.width;
    p.height = cam.height;
    p.fps = Math.round(cam.fps);
    p.heightCm = this.heightCm;
    p.hipHeight = Math.round(this.heightCm * 0.53) / 100;
    p.steps = { ...(this.results as Record<string, StepStatus>) };
    const t = this.results.tamanho;
    if (t !== 'ok' && t !== 'aviso') p.bladeMajor0 = expectedBladeMajor(p.d0, p.hfov);
    // Treina de novo com todo o fundo visto (inclusive na posição de jogo) e guarda a pegada.
    this.trainColor();
    this.saveGrips();
    return p;
  }

  /**
   * Treina o detector de cor com o que foi visto até agora. Face "a" = a
   * colorida (ou a do forehand se as duas forem coloridas), "b" = a preta.
   * Face sem amostra fica desligada (o jogo segue pela mão).
   */
  trainColor(): CalibrationProfile['colorLut'] | null {
    const okF = this.nPosFh >= 200, okB = this.nPosBh >= 200;
    if ((!okF && !okB) || this.nNeg < 2000) return null;
    const empty = new Float32Array(NBINS);
    const fhIsA = this.profile.forehand === 'red';
    const posA = fhIsA ? (okF ? this.posFh : empty) : okB ? this.posBh : empty;
    const posB = fhIsA ? (okB ? this.posBh : empty) : okF ? this.posFh : empty;
    const res = trainPair(posA, posB, this.neg);
    this.profile.colorLut = { a: encodeLut(res.a.lut), b: encodeLut(res.b.lut), tprA: res.a.tpr, fprA: res.a.fpr, tprB: res.b.tpr, fprB: res.b.fpr };
    return this.profile.colorLut;
  }

  /** Grava a pegada aprendida (quando as observações concordam entre si). */
  saveGrips(): { hand: boolean; pose: boolean } {
    const h = this.gripHand.result(), p = this.gripPose.result();
    if (h) this.profile.gripHand = h.grip;
    if (p) this.profile.gripPose = p.grip;
    return { hand: !!h, pose: !!p };
  }

  /** Junta as observações da pegada com a raquete parada e bem vista. */
  private learnGrip(s: TrackState | null): void {
    const ps = s?.paddle;
    if (!ps?.present || !ps.gripObs || ps.velocity.length() > 0.6) return;
    if (ps.gripObs.hand) this.gripHand.push(ps.gripObs.hand);
    if (ps.gripObs.pose) this.gripPose.push(ps.gripObs.pose);
  }

  /** Fundo visto na posição de jogo (a região da raquete fica de fora no worker). */
  private learnBackground(s: TrackState | null): void {
    const h = s?.result.hist;
    if (!h || h.pos) return;
    addInto(this.neg, h.neg);
    this.nNeg += h.nneg;
  }

  /** Regiões a deixar de fora do fundo na posição de jogo: em volta do punho da raquete e da mancha achada. */
  private paddleExclusion(): Rect[] | null {
    const s = this.lastState;
    const w = s?.body?.present ? s.body.img.paddleWrist : null;
    if (!w || (w.v ?? 0) < 0.6) return null;
    const ex: Rect[] = [[w.x - 0.2, w.y - 0.25, w.x + 0.2, w.y + 0.25]];
    const b = s?.paddle?.blob;
    if (b) ex.push([b.bbox[0] - 0.05, b.bbox[1] - 0.08, b.bbox[2] + 0.05, b.bbox[3] + 0.08]);
    return ex;
  }

  private set(status: StepStatus): void {
    this.results[this.step.id] = status;
  }

  /**
   * Treina o detector com as duas faces e o fundo e diz quanto ele acerta.
   * Nunca reprova: se uma face se confunde com a roupa ou o fundo, o jogo
   * passa a confiar mais na mão e no punho para ela.
   */
  private colorVerdict(base: [string, string][]): StepEval {
    const lut = this.trainColor();
    const measures = [...base];
    if (!lut) {
      this.set('aviso');
      return { status: 'aviso', message: 'Faces lidas, mas faltou imagem do fundo para treinar o detector. O jogo usa a mão e o punho; refaça este passo se quiser a cor.', measures, progress: 1 };
    }
    const nameA = this.profile.forehand === 'red' ? 'forehand' : 'backhand';
    const nameB = this.profile.forehand === 'red' ? 'backhand' : 'forehand';
    measures.push(
      [`Borracha do ${nameA} reconhecida`, pct(lut.tprA)],
      [`Borracha do ${nameB} reconhecida`, pct(lut.tprB)],
      ['Fundo confundido com borracha', pct(Math.max(lut.fprA, lut.fprB), 2)],
    );
    const weak: string[] = [];
    if (lut.tprA < 0.5) weak.push(this.profile.forehand === 'red' ? 'do forehand' : 'do backhand');
    if (lut.tprB < 0.5) weak.push(this.profile.forehand === 'red' ? 'do backhand' : 'do forehand');
    if (!weak.length) {
      this.set('ok');
      return { status: 'ok', message: 'As duas faces foram aprendidas e o detector já conhece o seu fundo.', measures, progress: 1 };
    }
    this.set('aviso');
    return {
      status: 'aviso',
      message: `A borracha ${weak.join(' e ')} tem a mesma cor de coisas da sua roupa ou do fundo. Sem problema: para ela o jogo usa mais a mão e o punho.`,
      measures,
      progress: 1,
    };
  }

  /** Alimenta o passo atual com um quadro analisado. */
  feed(s: TrackState | null, cam: CameraInfo, t: number): StepEval {
    this.now = t;
    this.lastState = s;
    const a = this.acc;
    if (a.t0 < 0) a.t0 = t;
    const elapsed = t - a.t0;
    const body = s?.body ?? null;
    const r = s?.result;
    switch (this.step.id) {
      case 'camera': {
        const res = `${cam.width} x ${cam.height}`;
        const src = cam.sourceFps ?? cam.fps;
        const measures: [string, string][] = [
          ['Câmera', cam.label || 'padrão'],
          ['Resolução', res],
          ['Modo da câmera', cam.modeFps ? `${cam.modeW ?? cam.width} x ${cam.modeH ?? cam.height} a ${cam.modeFps.toFixed(0)} quadros/s` : '—'],
          ['Quadros que chegam', src ? src.toFixed(0) : '—'],
          ['Analisados por segundo', cam.processedFps ? cam.processedFps.toFixed(0) : '—'],
          ['Atraso da análise', cam.latencyMs ? `${cam.latencyMs.toFixed(0)} ms` : '—'],
          ['Processamento', cam.delegate === 'GPU' ? 'Placa de vídeo' : cam.delegate === 'CPU' ? 'Processador' : '—'],
          ['Modelo do corpo', cam.poseModel === 'full' ? 'preciso' : cam.poseModel === 'lite' ? 'leve (computador mais lento)' : '—'],
          ['Exposição', cam.phone ? 'no celular' : keep30Text(cam.keep30)],
          ['Cópia dos quadros', cam.grab === 'canvas' ? 'pelo canvas (a direta via a imagem escura)' : 'direta'],
        ];
        if (elapsed < 2.5 || !cam.fps) return { status: 'medindo', message: 'Medindo a câmera...', measures, progress: Math.min(1, elapsed / 2.5) };
        const small = Math.min(cam.width, cam.height) < 360;
        if (cam.processedFps >= 24 && !small) {
          this.set('ok');
          return { status: 'ok', message: 'Câmera boa para jogar.', measures, progress: 1 };
        }
        const n = Math.round(cam.processedFps);
        // Onde os quadros se perdem: na câmera (luz ou modo) ou na análise.
        const rates = { source: src, mode: cam.modeFps ?? 0, page: cam.fps, analyzed: cam.processedFps, latencyMs: cam.latencyMs, keep30: cam.keep30, phone: cam.phone };
        const issue = rateIssue(rates);
        const why = issue === 'escuro' || issue === 'modo' || issue === 'pagina' ? `${rateMessage(rates)}.` : null;
        if (cam.processedFps >= 12) {
          this.set('aviso');
          return { status: 'aviso', message: why ? `Dá para jogar com ${n} análises por segundo. ${why}` : `Dá para jogar, mas com ${n} análises por segundo os golpes rápidos podem escapar. Feche outros programas ou use Gráficos: Baixa.`, measures, progress: 1 };
        }
        this.set('falhou');
        return { status: 'falhou', message: why ? `Só ${n} análises por segundo. ${why}` : `Só ${n} análises por segundo: pouco para rastrear a raquete. Feche programas pesados, use Gráficos: Baixa ou tente outra câmera.`, measures, progress: 1 };
      }
      case 'luz': {
        if (r?.luma) {
          a.vals.push(r.luma.mean);
          a.vals2.push(r.luma.std);
          // Só as últimas medidas: se o jogo trocar o jeito de copiar os quadros (câmera virtual), a luz é medida de novo.
          if (a.vals.length > 12) {
            a.vals.shift();
            a.vals2.shift();
          }
        }
        const mean = median(a.vals), std = median(a.vals2);
        const measures: [string, string][] = [
          ['Brilho médio', a.vals.length ? `${mean.toFixed(0)} de 255` : '—'],
          ['Contraste', a.vals.length ? std.toFixed(0) : '—'],
        ];
        if (a.vals.length < 8) return { status: 'medindo', message: 'Medindo a luz...', measures, progress: a.vals.length / 8 };
        if (mean >= 70 && mean <= 200 && std >= 30) {
          this.set('ok');
          return { status: 'ok', message: 'Iluminação boa.', measures, progress: 1 };
        }
        if (mean >= 45 && mean <= 230) {
          this.set('aviso');
          return { status: 'aviso', message: mean < 70 ? 'Um pouco escuro: acenda mais uma luz na sua frente.' : mean > 200 ? 'Muito claro: tire a luz forte de trás de você.' : 'Pouco contraste: evite fundo da mesma cor da roupa.', measures, progress: 1 };
        }
        this.set('falhou');
        return { status: 'falhou', message: mean < 45 ? 'Escuro demais para rastrear. Acenda a luz do ambiente.' : 'Claro demais (contraluz). Feche a janela atrás de você.', measures, progress: 1 };
      }
      case 'enquadramento': {
        const ok = !!body?.present && body.img.visible >= 0.83 && body.img.inFrame;
        a.good = ok ? a.good + 1 : 0;
        const measures: [string, string][] = [
          ['Corpo detectado', body?.present ? 'sim' : 'não'],
          ['Partes visíveis', body?.present ? `${Math.round(body.img.visible * 100)}%` : '—'],
        ];
        let msg = 'Fique de frente para a câmera.';
        if (body?.present && !body.img.inFrame) msg = 'Parte do corpo está saindo da imagem: afaste-se um pouco da câmera.';
        else if (body?.present && body.img.visible < 0.83) msg = 'Mostre as duas mãos e o quadril para a câmera.';
        const need = Math.max(8, Math.round(cam.processedFps * 1.5));
        if (a.good >= need) {
          this.set('ok');
          return { status: 'ok', message: 'Você está bem enquadrado.', measures, progress: 1 };
        }
        return { status: 'medindo', message: ok ? 'Ótimo, segure assim...' : msg, measures, progress: a.good / need };
      }
      case 'altura': {
        this.set('ok');
        return { status: 'ok', message: `Altura: ${this.heightCm} cm (quadril a ~${Math.round(this.heightCm * 0.53)} cm do chão).`, measures: [['Altura', `${this.heightCm} cm`]], progress: 1 };
      }
      case 'distancia': {
        if (body?.present && body.img.visible >= 0.66) {
          a.vals.push(body.img.shoulderW);
          a.vals2.push(body.img.hipX);
        }
        const sw = median(a.vals);
        // Largura dos ombros ~ 23% da altura; campo de visão típico de webcam ~62°.
        const realShoulder = 0.23 * (this.heightCm / 100);
        const d = sw > 0 ? realShoulder / (sw * 2 * Math.tan(THREE.MathUtils.degToRad(this.profile.hfov / 2))) : 0;
        const measures: [string, string][] = [
          ['Distância estimada', d ? `${d.toFixed(2)} m` : '—'],
          ['Largura dos ombros na imagem', sw ? `${(sw * 100).toFixed(1)}%` : '—'],
        ];
        const need = Math.max(10, Math.round(cam.processedFps * 2));
        if (a.vals.length < need) return { status: 'medindo', message: 'Fique parado na posição de jogo...', measures, progress: a.vals.length / need };
        this.profile.d0 = d;
        this.profile.shoulder0 = sw;
        this.profile.x0 = median(a.vals2);
        if (this.results.tamanho !== 'ok' && this.results.tamanho !== 'aviso') this.profile.bladeMajor0 = expectedBladeMajor(d, this.profile.hfov);
        if (d >= 1.3 && d <= 3.2) {
          this.set('ok');
          return { status: 'ok', message: 'Distância boa. (Estimada: uma câmera só não mede profundidade exata.)', measures, progress: 1 };
        }
        if (d >= 0.9 && d <= 4.2) {
          this.set('aviso');
          return { status: 'aviso', message: d < 1.3 ? 'Perto da câmera: os golpes podem sair da imagem. Se puder, afaste-se.' : 'Longe da câmera: a raquete fica pequena na imagem. Se puder, chegue mais perto.', measures, progress: 1 };
        }
        this.set('falhou');
        return { status: 'falhou', message: d < 0.9 ? 'Muito perto da câmera. Afaste-se até aparecer da cabeça ao quadril com espaço para os braços.' : 'Muito longe da câmera. Chegue mais perto.', measures, progress: 1 };
      }
      case 'mao': {
        const im = r?.pose?.image;
        let which: 15 | 16 | null = null;
        if (im) {
          const nose = im[P.nose].y;
          const l = im[P.lWrist], rr = im[P.rWrist];
          if ((l.v ?? 0) > 0.5 && l.y < nose - 0.03 && !((rr.v ?? 0) > 0.5 && rr.y < nose - 0.03)) which = 15;
          if ((rr.v ?? 0) > 0.5 && rr.y < nose - 0.03 && !((l.v ?? 0) > 0.5 && l.y < nose - 0.03)) which = 16;
        }
        if (which) a.vals.push(which);
        else a.vals = [];
        const need = Math.max(8, Math.round(cam.processedFps));
        const label = which === 16 ? 'direita (destro)' : which === 15 ? 'esquerda (canhoto)' : '—';
        const measures: [string, string][] = [['Mão levantada', label]];
        if (a.vals.length >= need) {
          this.profile.paddleWrist = which!;
          this.set('ok');
          return { status: 'ok', message: `Mão da raquete: ${label}.`, measures, progress: 1 };
        }
        return { status: 'medindo', message: 'Levante só a mão da raquete, acima da cabeça.', measures, progress: a.vals.length / need };
      }
      case 'cor-forehand':
      case 'cor-backhand': {
        const fh = this.step.id === 'cor-forehand';
        const st = r?.sample;
        if (a.done) return a.done;
        const measures: [string, string][] = [];
        if (st) {
          const dark = st.val < 0.34 && st.sat < 0.45;
          measures.push(['Cor vista', dark ? 'preta' : `colorida (matiz ${st.hue.toFixed(0)}°)`], ['Saturação', st.sat.toFixed(2)], ['Brilho', st.val.toFixed(2)]);
        }
        if (body?.present) a.seen = Math.max(a.seen, elapsed);
        const usable = !!st && sampleIsUsable(st);
        if (usable) {
          a.vals.push(1);
          const hst = r?.hist;
          if (hst?.pos) {
            addInto(fh ? this.posFh : this.posBh, hst.pos);
            if (fh) this.nPosFh += hst.npos;
            else this.nPosBh += hst.npos;
          }
          // Fundo só com a raquete dentro do quadrado (assim a borracha não entra como fundo).
          if (hst) {
            addInto(this.neg, hst.neg);
            this.nNeg += hst.nneg;
          }
          const pn = s?.paddle?.palmNormal;
          if (fh && pn) this.palmVotes += pn.z < -0.2 ? 1 : pn.z > 0.2 ? -1 : 0;
        } else a.vals = [];
        const need = Math.max(6, Math.round(cam.processedFps * 0.8));
        if (usable && a.vals.length >= need) {
          const model = modelFromStats(st!);
          const colored = model.kind === 'cor';
          if (fh) {
            this.fhModel = model;
            this.profile.forehand = colored ? 'red' : 'black';
            if (colored) this.profile.red = model;
            else this.profile.black = model;
            // Com o forehand virado para a câmera, a normal da palma tem que apontar para a câmera (-Z).
            if (this.palmVotes <= -3) this.profile.palmSign = (this.profile.palmSign * -1) as 1 | -1;
            this.set('ok');
            a.done = { status: 'ok', message: `Forehand: borracha ${colored ? 'colorida' : 'preta'} aprendida.`, measures, progress: 1 };
            return a.done;
          }
          if (this.fhModel && !modelsDistinct(this.fhModel, model)) {
            // Mostrou a mesma face de novo: joga fora essa amostra.
            this.posBh.fill(0);
            this.nPosBh = 0;
            a.vals = [];
            return { status: 'medindo', message: 'Essa face parece da mesma cor da outra. Vire a raquete e mostre a outra face.', measures, progress: 0 };
          }
          if (!this.fhModel) this.profile.forehand = colored ? 'black' : 'red';
          if (this.fhModel && colored && this.fhModel.kind === 'cor') this.profile.black = model;
          else if (colored) this.profile.red = model;
          else this.profile.black = model;
          return (a.done = this.colorVerdict(measures));
        }
        if (a.seen >= COLOR_GIVE_UP_S && this.results[this.step.id] !== 'ok') {
          // Não trava a calibração: libera com aviso e continua tentando ler a cor.
          this.set('aviso');
          if (!fh) this.trainColor();
          return {
            status: 'aviso',
            message: 'Não consegui ler a cor dessa face. Pode seguir: o jogo acompanha a raquete pela mão e pelo punho. Se quiser, continue mostrando a borracha, enchendo o quadrado e sem reflexo de luz.',
            measures,
            progress: 1,
          };
        }
        return { status: 'medindo', message: st ? (usable ? 'Segure assim...' : 'Encha o quadrado com a face da raquete, bem de frente.') : 'Aguardando imagem...', measures, progress: a.vals.length / need };
      }
      case 'tamanho': {
        if (a.done) return a.done;
        this.learnBackground(s);
        this.learnGrip(s);
        const ps = s?.paddle;
        const blob = ps?.blob;
        const nose = r?.pose?.image[P.nose];
        const nearFace = !!(blob && nose && Math.hypot(blob.cx - nose.x, blob.cy - nose.y) < 0.3);
        if (blob && nearFace && body?.present) {
          a.vals.push(blob.major * (body.distance / Math.max(0.5, this.profile.d0)));
          a.vals2.push((2 * blob.major) / 320 / Math.max(0.02, body.img.shoulderW));
        }
        const major = median(a.vals);
        const ratio = median(a.vals2);
        const grips = Math.max(this.gripHand.count, this.gripPose.count);
        const measures: [string, string][] = [
          ['Lâmina na imagem', major ? `${major.toFixed(1)} px` : '—'],
          ['Lâmina / ombros', ratio ? ratio.toFixed(2) : '—'],
          ['Pegada', grips >= 8 ? 'vista' : `${grips} de 8 amostras`],
        ];
        const need = Math.max(8, Math.round(cam.processedFps));
        if (a.vals.length < need) return { status: 'medindo', message: nearFace ? 'Segure parado...' : 'Segure a raquete de frente, ao lado do rosto.', measures, progress: a.vals.length / need };
        this.profile.bladeMajor0 = major;
        this.trainColor();
        const learned = this.saveGrips();
        const grip = learned.hand || learned.pose ? ' Pegada aprendida.' : '';
        const expected = 0.158 / (0.23 * (this.heightCm / 100));
        if (Math.abs(ratio - expected) / expected < 0.45) {
          this.set('ok');
          return (a.done = { status: 'ok', message: `Tamanho da raquete medido.${grip}`, measures, progress: 1 });
        }
        this.set('aviso');
        return (a.done = { status: 'aviso', message: `Medida estranha (a mão pode estar cobrindo a borracha). O jogo usa o valor medido; refaça se a profundidade ficar ruim.${grip}`, measures, progress: 1 });
      }
      case 'area': {
        if (body?.present) {
          a.vals.push(body.img.hipX);
        }
        const span = a.vals.length ? (Math.max(...a.vals) - Math.min(...a.vals)) * 2 * this.profile.d0 * Math.tan(THREE.MathUtils.degToRad(this.profile.hfov / 2)) : 0;
        const measures: [string, string][] = [['Espaço lateral medido', span ? `${span.toFixed(2)} m` : '—']];
        if (elapsed < 6) return { status: 'medindo', message: 'Passo para a esquerda... e para a direita...', measures, progress: elapsed / 6 };
        const reach = THREE.MathUtils.clamp(1.3 / Math.max(0.2, span), 1, 1.8);
        this.profile.reach = Math.round(reach * 20) / 20;
        measures.push(['Alcance sugerido', `${this.profile.reach.toFixed(2)}x`]);
        if (span >= 0.5) {
          this.set('ok');
          return { status: 'ok', message: reach > 1.05 ? `Espaço curto: seus passos valem ${this.profile.reach.toFixed(2)}x na mesa.` : 'Espaço bom: movimento real 1:1.', measures, progress: 1 };
        }
        this.set(span >= 0.25 ? 'aviso' : 'falhou');
        return { status: span >= 0.25 ? 'aviso' : 'falhou', message: 'Pouco espaço para os lados. O alcance foi aumentado; se puder, afaste móveis.', measures, progress: 1 };
      }
      case 'mesa': {
        if (a.done) return a.done;
        this.learnBackground(s);
        this.learnGrip(s);
        const ps = s?.paddle;
        if (ps?.present && ps.velocity.length() < 0.35) a.vals.push(ps.center.y - this.profile.yOffset);
        else if (ps?.present) a.vals = [];
        const y = median(a.vals);
        const measures: [string, string][] = [['Altura da raquete', a.vals.length ? `${(y * 100).toFixed(0)} cm` : '—']];
        const need = Math.max(8, Math.round(cam.processedFps));
        if (a.vals.length < need) return { status: 'medindo', message: 'Segure a raquete parada na altura da cintura...', measures, progress: a.vals.length / need };
        this.profile.yOffset = THREE.MathUtils.clamp(0.86 - y, -0.3, 0.3);
        measures.push(['Correção aplicada', `${(this.profile.yOffset * 100).toFixed(0)} cm`]);
        this.trainColor();
        this.saveGrips();
        this.set(Math.abs(this.profile.yOffset) < 0.2 ? 'ok' : 'aviso');
        return (a.done = { status: Math.abs(this.profile.yOffset) < 0.2 ? 'ok' : 'aviso', message: 'Mesa virtual alinhada com a sua cintura.', measures, progress: 1 });
      }
      case 'movimento': {
        if (a.total === 0) a.strokes0 = -1;
        a.total++;
        if (s?.paddle?.present && s.paddle.confidence >= 0.35) a.good++;
        if (s?.stroke) a.extra.push(s.stroke.peakSpeed);
        const strokes = a.extra.length;
        const tracked = a.total ? a.good / a.total : 0;
        const measures: [string, string][] = [
          ['Golpes reconhecidos', String(strokes)],
          ['Raquete rastreada', `${Math.round(tracked * 100)}%`],
          ['Golpe mais rápido', strokes ? `${Math.max(...a.extra).toFixed(1)} m/s` : '—'],
        ];
        if (strokes < 10 && elapsed < 25) return { status: 'medindo', message: `Golpes: ${strokes} de 10`, measures, progress: strokes / 10 };
        if (strokes >= 6 && tracked >= 0.7) {
          this.set('ok');
          return { status: 'ok', message: 'Rastreamento pronto para jogar.', measures, progress: 1 };
        }
        this.set(strokes >= 3 || tracked >= 0.5 ? 'aviso' : 'falhou');
        return { status: strokes >= 3 || tracked >= 0.5 ? 'aviso' : 'falhou', message: 'O rastreamento perdeu a raquete muitas vezes. Mais luz na sua frente e a mão da raquete sempre visível ajudam.', measures, progress: 1 };
      }
    }
    return { status: 'medindo', message: '', measures: [], progress: 0 };
  }

  /** O que pedir ao worker no próximo quadro para este passo. */
  wants(): CalibrationWants {
    switch (this.step.id) {
      case 'luz':
        return { luma: true };
      case 'cor-forehand':
      case 'cor-backhand':
        return this.acc.done ? {} : { sample: SAMPLE_BOX, hist: { pos: SAMPLE_POS, exclude: [SAMPLE_EXCLUDE] } };
      case 'tamanho':
      case 'mesa': {
        if (this.acc.done) return {};
        const ex = this.paddleExclusion();
        return ex ? { hist: { pos: null, exclude: ex } } : {};
      }
      default:
        return {};
    }
  }

  get elapsedNow(): number {
    return this.now;
  }
}
