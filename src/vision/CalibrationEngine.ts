import * as THREE from 'three';
import { modelFromStats, type ColorModel, type HSVStats } from './ColorSegmenter';
import type { TrackState } from './VisionSystem';
import { DEFAULT_PROFILE, type CalibrationProfile } from './profile';
import { P } from './HumanTrackingEngine';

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

export const STEPS: StepInfo[] = [
  { id: 'camera', title: 'Câmera', instr: 'Coloque a webcam em cima ou embaixo da tela, de frente para você. Vamos medir resolução e quadros por segundo.', required: true },
  { id: 'luz', title: 'Iluminação', instr: 'Deixe o ambiente bem iluminado, com a luz na sua frente (não atrás de você).', required: false },
  { id: 'enquadramento', title: 'Enquadramento', instr: 'Fique na posição de jogo. Ombros, quadril e as duas mãos precisam aparecer inteiros na imagem.', required: true },
  { id: 'altura', title: 'Sua altura', instr: 'Informe sua altura. Ela ajusta a altura dos seus braços em relação à mesa virtual.', required: false },
  { id: 'distancia', title: 'Distância', instr: 'Fique parado na posição de jogo, de frente para a câmera, por 2 segundos.', required: true },
  { id: 'mao', title: 'Mão da raquete', instr: 'Levante a mão que segura a raquete acima da cabeça e segure por 1 segundo.', required: true },
  { id: 'cor-forehand', title: 'Face do forehand', instr: 'Mostre a face do forehand (a do lado do polegar) de frente para a câmera, dentro do quadrado, perto da câmera.', required: true, box: SAMPLE_BOX },
  { id: 'cor-backhand', title: 'Face do backhand', instr: 'Agora vire a raquete e mostre a outra face dentro do quadrado. Depois esconda a raquete atrás das costas por 2 segundos.', required: true, box: SAMPLE_BOX },
  { id: 'tamanho', title: 'Tamanho da raquete', instr: 'Volte para a posição de jogo e segure a raquete de frente para a câmera, ao lado do rosto.', required: false },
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
}

function median(a: number[]): number {
  if (!a.length) return 0;
  const s = [...a].sort((x, y) => x - y);
  return s[Math.floor(s.length / 2)];
}

/** Estatística de amostra de cor: consistente o bastante para virar modelo? */
export function sampleIsUsable(st: HSVStats): boolean {
  if (st.count < 50) return false;
  const dark = st.val < 0.32 && st.sat < 0.45;
  if (dark) return st.valStd < 0.14;
  return st.sat > 0.35 && st.hueSpread < 28;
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
  private acc: { t0: number; vals: number[]; vals2: number[]; extra: number[]; good: number; total: number; strokes0: number } = this.freshAcc();
  private fhModel: ColorModel | null = null;
  private bhModel: ColorModel | null = null;
  private hidePhase: { t0: number; cov: number[] } | null = null;
  private now = 0;

  constructor(base: CalibrationProfile | null) {
    this.profile = { ...(base ?? DEFAULT_PROFILE), steps: { ...(base?.steps ?? {}) } };
    this.heightCm = this.profile.heightCm;
  }

  private freshAcc() {
    return { t0: -1, vals: [] as number[], vals2: [] as number[], extra: [] as number[], good: 0, total: 0, strokes0: 0 };
  }

  get step(): StepInfo {
    return STEPS[this.index];
  }

  go(i: number): void {
    this.index = THREE.MathUtils.clamp(i, 0, STEPS.length - 1);
    this.acc = this.freshAcc();
    this.hidePhase = null;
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
    return p;
  }

  private set(status: StepStatus): void {
    this.results[this.step.id] = status;
  }

  /** Alimenta o passo atual com um quadro analisado. */
  feed(s: TrackState | null, cam: CameraInfo, t: number): StepEval {
    this.now = t;
    const a = this.acc;
    if (a.t0 < 0) a.t0 = t;
    const elapsed = t - a.t0;
    const body = s?.body ?? null;
    const r = s?.result;
    switch (this.step.id) {
      case 'camera': {
        const res = `${cam.width} x ${cam.height}`;
        const measures: [string, string][] = [
          ['Câmera', cam.label || 'padrão'],
          ['Resolução', res],
          ['Quadros por segundo', cam.fps ? cam.fps.toFixed(0) : '—'],
          ['Analisados por segundo', cam.processedFps ? cam.processedFps.toFixed(0) : '—'],
          ['Atraso da análise', cam.latencyMs ? `${cam.latencyMs.toFixed(0)} ms` : '—'],
          ['Processamento', cam.delegate === 'GPU' ? 'Placa de vídeo' : cam.delegate === 'CPU' ? 'Processador' : '—'],
        ];
        if (elapsed < 2.5 || !cam.fps) return { status: 'medindo', message: 'Medindo a câmera...', measures, progress: Math.min(1, elapsed / 2.5) };
        const small = Math.min(cam.width, cam.height) < 360;
        if (cam.processedFps >= 24 && !small) {
          this.set('ok');
          return { status: 'ok', message: 'Câmera boa para jogar.', measures, progress: 1 };
        }
        const n = Math.round(cam.processedFps);
        if (cam.processedFps >= 12) {
          this.set('aviso');
          return { status: 'aviso', message: `Dá para jogar, mas com ${n} análises por segundo os golpes rápidos podem escapar. Feche outros programas ou use Gráficos: Baixa.`, measures, progress: 1 };
        }
        this.set('falhou');
        return { status: 'falhou', message: `Só ${n} análises por segundo: pouco para rastrear a raquete. Feche programas pesados, use Gráficos: Baixa ou tente outra câmera.`, measures, progress: 1 };
      }
      case 'luz': {
        if (r?.luma) {
          a.vals.push(r.luma.mean);
          a.vals2.push(r.luma.std);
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
        const measures: [string, string][] = [];
        if (st) {
          const dark = st.val < 0.32 && st.sat < 0.45;
          measures.push(['Cor vista', dark ? 'preta' : `colorida (matiz ${st.hue.toFixed(0)}°)`], ['Saturação', st.sat.toFixed(2)], ['Brilho', st.val.toFixed(2)]);
        }
        if (!fh && this.bhModel && this.hidePhase) {
          // Raquete escondida: mede quanta coisa no fundo tem a cor das borrachas.
          if (r?.coverage) this.hidePhase.cov.push(Math.max(r.coverage.a, r.coverage.b));
          const cov = median(this.hidePhase.cov);
          measures.push(['Fundo com a cor da borracha', this.hidePhase.cov.length ? `${(cov * 100).toFixed(2)}%` : '—']);
          if (t - this.hidePhase.t0 < 2.2 || this.hidePhase.cov.length < 5) return { status: 'medindo', message: 'Esconda a raquete atrás das costas...', measures, progress: Math.min(1, (t - this.hidePhase.t0) / 2.2) };
          if (cov < 0.006) {
            this.set('ok');
            return { status: 'ok', message: 'As duas faces foram aprendidas e o fundo não confunde.', measures, progress: 1 };
          }
          if (cov < 0.02) {
            this.set('aviso');
            return { status: 'aviso', message: 'Há pequenos objetos no fundo com a cor da borracha. Se puder, tire-os da imagem.', measures, progress: 1 };
          }
          this.set('falhou');
          return { status: 'falhou', message: 'O fundo tem muita coisa da cor da borracha (roupa, parede, objetos). Troque de lugar ou de roupa e refaça.', measures, progress: 1 };
        }
        if (st && sampleIsUsable(st)) a.vals.push(1);
        else a.vals = [];
        const need = Math.max(6, Math.round(cam.processedFps * 0.8));
        if (st && a.vals.length >= need) {
          const model = modelFromStats(st);
          if (fh) {
            this.fhModel = model;
            const colored = model.kind === 'cor';
            this.profile.forehand = colored ? 'red' : 'black';
            if (colored) this.profile.red = model;
            else this.profile.black = model;
            // Confere o sinal da normal da palma: com o forehand para a câmera ela aponta para -Z.
            const ps = s?.paddle;
            if (ps?.present && ps.source !== 'cor') {
              const fhN = this.profile.forehand === 'red' ? ps.normal : ps.normal.clone().negate();
              if (fhN.z > 0.2) this.profile.palmSign = (this.profile.palmSign * -1) as 1 | -1;
            }
            this.set('ok');
            return { status: 'ok', message: `Forehand: borracha ${colored ? 'colorida' : 'preta'} aprendida.`, measures, progress: 1 };
          }
          if (!this.fhModel) return { status: 'falhou', message: 'Faça antes o passo da face do forehand.', measures, progress: 0 };
          if (!modelsDistinct(this.fhModel, model)) return { status: 'medindo', message: 'Essa face parece da mesma cor da outra. Vire a raquete e mostre a outra face.', measures, progress: 0 };
          this.bhModel = model;
          if (model.kind === 'cor') this.profile.red = model;
          else this.profile.black = model;
          this.hidePhase = { t0: t, cov: [] };
          return { status: 'medindo', message: 'Agora esconda a raquete atrás das costas...', measures, progress: 0 };
        }
        return { status: 'medindo', message: st ? 'Encha o quadrado com a face da raquete, bem de frente.' : 'Aguardando imagem...', measures, progress: a.vals.length / need };
      }
      case 'tamanho': {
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
        const measures: [string, string][] = [
          ['Lâmina na imagem', major ? `${major.toFixed(1)} px` : '—'],
          ['Lâmina / ombros', ratio ? ratio.toFixed(2) : '—'],
        ];
        const need = Math.max(8, Math.round(cam.processedFps));
        if (a.vals.length < need) return { status: 'medindo', message: nearFace ? 'Segure parado...' : 'Segure a raquete de frente, ao lado do rosto.', measures, progress: a.vals.length / need };
        this.profile.bladeMajor0 = major;
        const expected = 0.158 / (0.23 * (this.heightCm / 100));
        if (Math.abs(ratio - expected) / expected < 0.45) {
          this.set('ok');
          return { status: 'ok', message: 'Tamanho da raquete medido.', measures, progress: 1 };
        }
        this.set('aviso');
        return { status: 'aviso', message: 'Medida estranha (a mão pode estar cobrindo a borracha). O jogo usa o valor medido; refaça se a profundidade ficar ruim.', measures, progress: 1 };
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
        const ps = s?.paddle;
        if (ps?.present && ps.velocity.length() < 0.35) a.vals.push(ps.center.y - this.profile.yOffset);
        else if (ps?.present) a.vals = [];
        const y = median(a.vals);
        const measures: [string, string][] = [['Altura da raquete', a.vals.length ? `${(y * 100).toFixed(0)} cm` : '—']];
        const need = Math.max(8, Math.round(cam.processedFps));
        if (a.vals.length < need) return { status: 'medindo', message: 'Segure a raquete parada na altura da cintura...', measures, progress: a.vals.length / need };
        this.profile.yOffset = THREE.MathUtils.clamp(0.86 - y, -0.3, 0.3);
        measures.push(['Correção aplicada', `${(this.profile.yOffset * 100).toFixed(0)} cm`]);
        this.set(Math.abs(this.profile.yOffset) < 0.2 ? 'ok' : 'aviso');
        return { status: Math.abs(this.profile.yOffset) < 0.2 ? 'ok' : 'aviso', message: 'Mesa virtual alinhada com a sua cintura.', measures, progress: 1 };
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
        return { status: strokes >= 3 || tracked >= 0.5 ? 'aviso' : 'falhou', message: 'O rastreamento perdeu a raquete muitas vezes. Mais luz e a borracha virada para a câmera ajudam.', measures, progress: 1 };
      }
    }
    return { status: 'medindo', message: '', measures: [], progress: 0 };
  }

  /** O que pedir ao worker no próximo quadro para este passo. */
  wants(): { luma?: boolean; sample?: [number, number, number, number]; coverage?: boolean } {
    switch (this.step.id) {
      case 'luz':
        return { luma: true };
      case 'cor-forehand':
        return { sample: SAMPLE_BOX };
      case 'cor-backhand':
        return this.hidePhase ? { coverage: true } : { sample: SAMPLE_BOX };
      default:
        return {};
    }
  }

  get elapsedNow(): number {
    return this.now;
  }
}
