/**
 * Segmentação por cor da borracha da raquete (substitui o OpenCV, que pesaria
 * ~8 MB no navegador): HSV, modelo de cor aprendido na calibração, máscara
 * numa região de interesse, maior mancha conectada e momentos de imagem para
 * centro, área, eixos e ângulo da elipse.
 */
import { ACCEPT, binOf } from './ColorLearner';

export interface ColorModel {
  /** Matiz central (0..360) e meia-largura aceita. Para preto, a matiz é ignorada. */
  hue: number;
  hueTol: number;
  satMin: number;
  satMax: number;
  valMin: number;
  valMax: number;
  /** 'cor' usa matiz; 'escuro' é borracha preta (valor baixo, pouca saturação). */
  kind: 'cor' | 'escuro';
}

export interface Blob {
  /** Centro em coordenadas normalizadas (0..1) da imagem inteira. */
  cx: number;
  cy: number;
  /** Área em pixels da imagem analisada. */
  area: number;
  /** Semieixos maior e menor (px da imagem analisada) e ângulo do eixo maior (rad). */
  major: number;
  minor: number;
  angle: number;
  /** Fração dos pixels da caixa que bateram com a cor (0..1). */
  fill: number;
  /** Área da mancha / área da elipse equivalente (1 = elipse cheia, como a lâmina). */
  solidity?: number;
  bbox: [number, number, number, number];
}

export interface HSVStats {
  hue: number;
  hueSpread: number;
  sat: number;
  satStd: number;
  val: number;
  valStd: number;
  count: number;
}

export function rgbToHsv(r: number, g: number, b: number): [number, number, number] {
  const max = Math.max(r, g, b);
  const min = Math.min(r, g, b);
  const d = max - min;
  let h = 0;
  if (d > 0) {
    if (max === r) h = ((g - b) / d) % 6;
    else if (max === g) h = (b - r) / d + 2;
    else h = (r - g) / d + 4;
    h *= 60;
    if (h < 0) h += 360;
  }
  const s = max === 0 ? 0 : d / max;
  return [h, s, max / 255];
}

function hueDist(a: number, b: number): number {
  const d = Math.abs(a - b) % 360;
  return d > 180 ? 360 - d : d;
}

export function matches(m: ColorModel, h: number, s: number, v: number): boolean {
  if (v < m.valMin || v > m.valMax || s < m.satMin || s > m.satMax) return false;
  if (m.kind === 'escuro') return true;
  return hueDist(h, m.hue) <= m.hueTol;
}

/** Estatísticas HSV de um retângulo (normalizado) — usado na calibração. */
export function sampleStats(data: Uint8ClampedArray, w: number, h: number, rect: [number, number, number, number]): HSVStats {
  const [x0, y0, x1, y1] = [Math.floor(rect[0] * w), Math.floor(rect[1] * h), Math.ceil(rect[2] * w), Math.ceil(rect[3] * h)];
  let sx = 0, sy = 0, ss = 0, ss2 = 0, sv = 0, sv2 = 0, n = 0;
  for (let y = Math.max(0, y0); y < Math.min(h, y1); y++) {
    for (let x = Math.max(0, x0); x < Math.min(w, x1); x++) {
      const i = (y * w + x) * 4;
      const [hh, s, v] = rgbToHsv(data[i], data[i + 1], data[i + 2]);
      // Média circular da matiz ponderada pela saturação.
      const a = (hh * Math.PI) / 180;
      sx += Math.cos(a) * s;
      sy += Math.sin(a) * s;
      ss += s;
      ss2 += s * s;
      sv += v;
      sv2 += v * v;
      n++;
    }
  }
  if (!n) return { hue: 0, hueSpread: 180, sat: 0, satStd: 0, val: 0, valStd: 0, count: 0 };
  const hue = ((Math.atan2(sy, sx) * 180) / Math.PI + 360) % 360;
  const r = Math.hypot(sx, sy) / Math.max(1e-6, ss);
  const sat = ss / n;
  const val = sv / n;
  return {
    hue,
    hueSpread: Math.sqrt(Math.max(0, -2 * Math.log(Math.max(1e-6, r)))) * (180 / Math.PI),
    sat,
    satStd: Math.sqrt(Math.max(0, ss2 / n - sat * sat)),
    val,
    valStd: Math.sqrt(Math.max(0, sv2 / n - val * val)),
    count: n,
  };
}

/** Constrói o modelo de cor a partir da amostra (com margens). */
export function modelFromStats(st: HSVStats): ColorModel {
  const dark = st.val < 0.32 && st.sat < 0.45;
  if (dark) {
    return { kind: 'escuro', hue: 0, hueTol: 180, satMin: 0, satMax: Math.min(1, st.sat + 2.5 * st.satStd + 0.12), valMin: 0, valMax: Math.min(0.5, st.val + 2.5 * st.valStd + 0.08) };
  }
  return {
    kind: 'cor',
    hue: st.hue,
    hueTol: Math.min(40, Math.max(14, st.hueSpread * 2.2 + 8)),
    satMin: Math.max(0.25, st.sat - 2.5 * st.satStd - 0.1),
    satMax: 1,
    valMin: Math.max(0.12, st.val - 2.5 * st.valStd - 0.12),
    valMax: 1,
  };
}

/** Modelos padrão (antes da calibração): borracha vermelha e borracha preta. */
export const DEFAULT_RED: ColorModel = { kind: 'cor', hue: 355, hueTol: 22, satMin: 0.42, satMax: 1, valMin: 0.2, valMax: 1 };
export const DEFAULT_BLACK: ColorModel = { kind: 'escuro', hue: 0, hueTol: 180, satMin: 0, satMax: 0.45, valMin: 0, valMax: 0.2 };

/** Teste de cor por pixel (RGB 0..255). */
export type PixelTest = (r: number, g: number, b: number) => boolean;

export function hsvTest(model: ColorModel): PixelTest {
  return (r, g, b) => {
    const [hh, s, v] = rgbToHsv(r, g, b);
    return matches(model, hh, s, v);
  };
}

/** Teste pela tabela do detector treinado (ColorLearner). */
export function lutTest(lut: Uint8Array, accept = ACCEPT): PixelTest {
  return (r, g, b) => lut[binOf(r, g, b)] >= accept;
}

/**
 * Procura as manchas da cor dentro da ROI (coordenadas normalizadas) e
 * devolve as maiores (até `max`), da maior para a menor, com centro, eixos,
 * ângulo, preenchimento e solidez (quanto parece uma elipse cheia). A
 * escolha entre elas fica para o rastreador, que confere com a mão.
 */
export function findBlobs(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  test: PixelTest,
  roi: [number, number, number, number] = [0, 0, 1, 1],
  minArea = 30,
  max = 3,
): Blob[] {
  const x0 = Math.max(0, Math.floor(roi[0] * w));
  const y0 = Math.max(0, Math.floor(roi[1] * h));
  const x1 = Math.min(w, Math.ceil(roi[2] * w));
  const y1 = Math.min(h, Math.ceil(roi[3] * h));
  const rw = x1 - x0, rh = y1 - y0;
  if (rw <= 2 || rh <= 2) return [];
  const mask = new Uint8Array(rw * rh);
  for (let y = 0; y < rh; y++) {
    for (let x = 0; x < rw; x++) {
      const i = ((y + y0) * w + (x + x0)) * 4;
      if (test(data[i], data[i + 1], data[i + 2])) mask[y * rw + x] = 1;
    }
  }
  // Componentes conectados (4-vizinhos) com pilha.
  const label = new Int32Array(rw * rh);
  const areas: number[] = [0];
  let cur = 0;
  const stack: number[] = [];
  for (let p = 0; p < mask.length; p++) {
    if (!mask[p] || label[p]) continue;
    cur++;
    let area = 0;
    stack.push(p);
    label[p] = cur;
    while (stack.length) {
      const q = stack.pop()!;
      area++;
      const qx = q % rw, qy = (q - qx) / rw;
      if (qx > 0 && mask[q - 1] && !label[q - 1]) { label[q - 1] = cur; stack.push(q - 1); }
      if (qx < rw - 1 && mask[q + 1] && !label[q + 1]) { label[q + 1] = cur; stack.push(q + 1); }
      if (qy > 0 && mask[q - rw] && !label[q - rw]) { label[q - rw] = cur; stack.push(q - rw); }
      if (qy < rh - 1 && mask[q + rw] && !label[q + rw]) { label[q + rw] = cur; stack.push(q + rw); }
    }
    areas.push(area);
  }
  const order = areas
    .map((a, i) => [a, i] as const)
    .filter(([a, i]) => i > 0 && a >= minArea)
    .sort((a, b) => b[0] - a[0])
    .slice(0, max)
    .map(([, i]) => i);
  if (!order.length) return [];
  // Momentos de cada mancha escolhida numa passada só.
  const k = order.length;
  const slot = new Map(order.map((l, i) => [l, i]));
  const m00 = new Float64Array(k), m10 = new Float64Array(k), m01 = new Float64Array(k);
  const s20 = new Float64Array(k), s02 = new Float64Array(k), s11 = new Float64Array(k);
  const bx0 = new Int32Array(k).fill(rw), by0 = new Int32Array(k).fill(rh), bx1 = new Int32Array(k), by1 = new Int32Array(k);
  for (let y = 0; y < rh; y++) for (let x = 0; x < rw; x++) {
    const l = label[y * rw + x];
    if (!l) continue;
    const j = slot.get(l);
    if (j === undefined) continue;
    m00[j]++;
    m10[j] += x;
    m01[j] += y;
    s20[j] += x * x;
    s02[j] += y * y;
    s11[j] += x * y;
    if (x < bx0[j]) bx0[j] = x;
    if (y < by0[j]) by0[j] = y;
    if (x > bx1[j]) bx1[j] = x;
    if (y > by1[j]) by1[j] = y;
  }
  const out: Blob[] = [];
  for (let j = 0; j < k; j++) {
    const n = m00[j];
    const cx = m10[j] / n, cy = m01[j] / n;
    const mu20 = s20[j] / n - cx * cx, mu02 = s02[j] / n - cy * cy, mu11 = s11[j] / n - cx * cy;
    const common = Math.sqrt(4 * mu11 * mu11 + (mu20 - mu02) ** 2);
    const l1 = (mu20 + mu02 + common) / 2;
    const l2 = Math.max(0, (mu20 + mu02 - common) / 2);
    // Elipse sólida: variância no eixo = a^2 / 4.
    const major = 2 * Math.sqrt(Math.max(0, l1));
    const minor = 2 * Math.sqrt(l2);
    const angle = 0.5 * Math.atan2(2 * mu11, mu20 - mu02);
    const boxArea = (bx1[j] - bx0[j] + 1) * (by1[j] - by0[j] + 1);
    out.push({
      cx: (cx + x0) / w,
      cy: (cy + y0) / h,
      area: n,
      major,
      minor,
      angle,
      fill: n / boxArea,
      solidity: Math.min(1, n / Math.max(1, Math.PI * major * Math.max(0.5, minor))),
      bbox: [(bx0[j] + x0) / w, (by0[j] + y0) / h, (bx1[j] + x0 + 1) / w, (by1[j] + y0 + 1) / h],
    });
  }
  return out;
}

/** Maior mancha que bate com o modelo HSV (compatível com a versão antiga). */
export function findBlob(
  data: Uint8ClampedArray,
  w: number,
  h: number,
  model: ColorModel,
  roi: [number, number, number, number] = [0, 0, 1, 1],
  minArea = 30,
): Blob | null {
  return findBlobs(data, w, h, hsvTest(model), roi, minArea, 1)[0] ?? null;
}

/** Fração de pixels da imagem toda que bate com o modelo (falsos positivos do fundo). */
export function coverage(data: Uint8ClampedArray, w: number, h: number, model: ColorModel, step = 2): number {
  let hit = 0, n = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    const i = (y * w + x) * 4;
    const [hh, s, v] = rgbToHsv(data[i], data[i + 1], data[i + 2]);
    if (matches(model, hh, s, v)) hit++;
    n++;
  }
  return n ? hit / n : 0;
}

/** Brilho médio e contraste (desvio) em 0..255 — passo de iluminação. */
export function lumaStats(data: Uint8ClampedArray, w: number, h: number, step = 4): { mean: number; std: number } {
  let s = 0, s2 = 0, n = 0;
  for (let y = 0; y < h; y += step) for (let x = 0; x < w; x += step) {
    const i = (y * w + x) * 4;
    const l = 0.2126 * data[i] + 0.7152 * data[i + 1] + 0.0722 * data[i + 2];
    s += l;
    s2 += l * l;
    n++;
  }
  const mean = s / n;
  return { mean, std: Math.sqrt(Math.max(0, s2 / n - mean * mean)) };
}
