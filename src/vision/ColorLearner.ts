/**
 * Detector de cor TREINADO com as imagens do próprio jogador.
 *
 * Na calibração ele vê a borracha (pixels dentro do quadrado) e o resto da
 * imagem (roupa, pele, parede, móveis). Para cada cor guarda quanto mais
 * provável ela é de ser borracha do que fundo (razão de verossimilhança em
 * log). Cores que aparecem na roupa ou no fundo ficam fracas sozinhas, sem
 * precisar trocar de roupa ou esconder a raquete. A cor vira uma pista entre
 * outras (mão, pontos da mão do corpo, antebraço); ela nunca reprova sozinha.
 */

/** Caixas de cor: brilho (8 níveis, mais finos nos escuros) x Cb (16) x Cr (16). */
export const BINS_Y = 8;
export const BINS_C = 16;
export const NBINS = BINS_Y * BINS_C * BINS_C;

export type Rect = [number, number, number, number];

/** Unidades da tabela por 1 de log natural (byte 128 = empate). */
export const LLR_SCALE = 16;
/** Aceita a cor quando ela é ~4 vezes mais provável de ser borracha do que fundo. */
export const ACCEPT = 128 + Math.round(1.4 * LLR_SCALE);
/**
 * No máximo esta fração do fundo visto na calibração pode passar como
 * borracha. Se passar mais, o limiar daquela face sobe (aceita menos cores).
 */
export const FPR_MAX = 0.003;

export function binOfExact(r: number, g: number, b: number): number {
  const y = 0.299 * r + 0.587 * g + 0.114 * b;
  const cb = 128 - 0.168736 * r - 0.331264 * g + 0.5 * b;
  const cr = 128 + 0.5 * r - 0.418688 * g - 0.081312 * b;
  const yi = Math.min(BINS_Y - 1, Math.floor(Math.sqrt(Math.max(0, y) / 255) * BINS_Y));
  const cbi = Math.min(BINS_C - 1, Math.max(0, Math.floor(cb / 16)));
  const cri = Math.min(BINS_C - 1, Math.max(0, Math.floor(cr / 16)));
  return (yi * BINS_C + cbi) * BINS_C + cri;
}

/** Tabela RGB (5 bits por canal) -> caixa de cor: um acesso por pixel. */
const RGB_TO_BIN: Uint16Array = (() => {
  const t = new Uint16Array(32768);
  for (let r = 0; r < 32; r++)
    for (let g = 0; g < 32; g++) for (let b = 0; b < 32; b++) t[(r << 10) | (g << 5) | b] = binOfExact(r * 8 + 4, g * 8 + 4, b * 8 + 4);
  return t;
})();

export function binOf(r: number, g: number, b: number): number {
  return RGB_TO_BIN[((r >> 3) << 10) | ((g >> 3) << 5) | (b >> 3)];
}

function toPx(r: Rect, w: number, h: number): [number, number, number, number] {
  return [Math.max(0, Math.floor(r[0] * w)), Math.max(0, Math.floor(r[1] * h)), Math.min(w, Math.ceil(r[2] * w)), Math.min(h, Math.ceil(r[3] * h))];
}

export function shrinkRect(r: Rect, k: number): Rect {
  const cx = (r[0] + r[2]) / 2, cy = (r[1] + r[3]) / 2;
  const hw = ((r[2] - r[0]) / 2) * k, hh = ((r[3] - r[1]) / 2) * k;
  return [cx - hw, cy - hh, cx + hw, cy + hh];
}

/**
 * Soma pixels num histograma: os de `include` (ou da imagem toda), menos os
 * que caem nas regiões excluídas. Devolve quantos pixels entraram.
 */
export function accumulate(hist: Float32Array, data: Uint8ClampedArray, w: number, h: number, include: Rect | null, exclude: Rect[] = [], step = 1): number {
  const [x0, y0, x1, y1] = include ? toPx(include, w, h) : [0, 0, w, h];
  const ex = exclude.map((r) => toPx(r, w, h));
  let n = 0;
  for (let y = y0; y < y1; y += step) {
    for (let x = x0; x < x1; x += step) {
      let skip = false;
      for (const e of ex) {
        if (x >= e[0] && x < e[2] && y >= e[1] && y < e[3]) {
          skip = true;
          break;
        }
      }
      if (skip) continue;
      const i = (y * w + x) * 4;
      hist[binOf(data[i], data[i + 1], data[i + 2])]++;
      n++;
    }
  }
  return n;
}

/** Suaviza o histograma (caixas vizinhas): aguenta pequenas mudanças de luz. */
export function smooth(hist: Float32Array): Float32Array {
  let a = Float32Array.from(hist);
  let b = new Float32Array(NBINS);
  const dims = [BINS_Y, BINS_C, BINS_C];
  const strides = [BINS_C * BINS_C, BINS_C, 1];
  for (let axis = 0; axis < 3; axis++) {
    const st = strides[axis], n = dims[axis];
    for (let i = 0; i < NBINS; i++) {
      const k = Math.floor(i / st) % n;
      let s = 2 * a[i], wsum = 2;
      if (k > 0) {
        s += a[i - st];
        wsum++;
      }
      if (k < n - 1) {
        s += a[i + st];
        wsum++;
      }
      b[i] = s / wsum;
    }
    [a, b] = [b, a];
  }
  return a;
}

function total(h: Float32Array): number {
  let s = 0;
  for (let i = 0; i < h.length; i++) s += h[i];
  return s;
}

export interface LearnedColor {
  /** Byte por caixa de cor: 128 + 16 x log(P(borracha) / P(fundo)). */
  lut: Uint8Array;
  /** Fração dos pixels de borracha que o detector aceita (amostras da calibração). */
  tpr: number;
  /** Fração dos pixels de fundo (roupa, pele, parede) que ele aceita por engano. */
  fpr: number;
  pos: number;
  neg: number;
}

/**
 * Treina a tabela de uma face: `pos` = pixels da borracha, `neg` = pixels do
 * resto (já pode incluir a outra face). Cor nunca vista em nenhum dos dois é
 * recusada (objeto novo no fundo não vira raquete).
 */
export function train(pos: Float32Array, neg: Float32Array): LearnedColor {
  const ps = smooth(pos), ns = smooth(neg);
  const P = Math.max(1, total(ps)), N = Math.max(1, total(ns));
  const lut = new Uint8Array(NBINS);
  for (let i = 0; i < NBINS; i++) {
    const llr = Math.log((ps[i] / P + 1e-6) / (ns[i] / N + 1e-5));
    lut[i] = Math.max(0, Math.min(255, Math.round(128 + llr * LLR_SCALE)));
  }
  // Quanto de borracha e de fundo cai em cada valor da tabela.
  const posAt = new Float64Array(256), negAt = new Float64Array(256);
  for (let i = 0; i < NBINS; i++) {
    posAt[lut[i]] += pos[i];
    negAt[lut[i]] += neg[i];
  }
  const rp = total(pos), rn = total(neg);
  // Menor limiar (a partir do padrão) que confunde no máximo FPR_MAX do fundo.
  let thr = 256, tp = 0, fp = 0, cp = 0, cn = 0;
  for (let v = 255; v >= ACCEPT; v--) {
    cp += posAt[v];
    cn += negAt[v];
    if (cn > FPR_MAX * rn) break;
    thr = v;
    tp = cp;
    fp = cn;
  }
  // Desloca a tabela para o limiar fixo do worker (ACCEPT) valer como o limiar escolhido.
  const shift = thr - ACCEPT;
  if (shift > 0) for (let i = 0; i < NBINS; i++) lut[i] = Math.max(0, lut[i] - shift);
  return { lut, tpr: rp ? tp / rp : 0, fpr: rn ? fp / rn : 0, pos: rp, neg: rn };
}

/**
 * Treina as duas faces juntas: cada uma tem como "fundo" o resto da imagem e
 * também a outra face (assim o jogo sabe qual lado está virado para a câmera).
 */
export function trainPair(posA: Float32Array, posB: Float32Array, neg: Float32Array): { a: LearnedColor; b: LearnedColor } {
  const n = Math.max(1, total(neg));
  const mix = (other: Float32Array) => {
    const o = Math.max(1, total(other));
    const out = Float32Array.from(neg);
    const k = (0.1 * n) / o;
    for (let i = 0; i < NBINS; i++) out[i] += other[i] * k;
    return out;
  };
  return { a: train(posA, mix(posB)), b: train(posB, mix(posA)) };
}

export function encodeLut(lut: Uint8Array): string {
  let s = '';
  for (let i = 0; i < lut.length; i++) s += String.fromCharCode(lut[i]);
  return btoa(s);
}

export function decodeLut(s: string): Uint8Array | null {
  try {
    const bin = atob(s);
    if (bin.length !== NBINS) return null;
    const out = new Uint8Array(NBINS);
    for (let i = 0; i < NBINS; i++) out[i] = bin.charCodeAt(i);
    return out;
  } catch {
    return null;
  }
}
