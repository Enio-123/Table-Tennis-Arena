import { describe, expect, it } from 'vitest';
import { accumulate, ACCEPT, decodeLut, FPR_MAX, NBINS, shrinkRect, trainPair } from '../src/vision/ColorLearner';
import { findBlobs, lutTest, sampleStats } from '../src/vision/ColorSegmenter';
import { CalibrationEngine, SAMPLE_BOX, SAMPLE_EXCLUDE, SAMPLE_POS, STEPS, type CameraInfo } from '../src/vision/CalibrationEngine';
import type { FrameResult } from '../src/vision/protocol';
import type { TrackState } from '../src/vision/VisionSystem';
import { mulberry32 } from './helpers/synth';

const W = 320, H = 180;
type RGB = [number, number, number];

/**
 * Quarto sintético 320x180 com ruído de câmera: parede, camiseta, pele,
 * cabelo e a raquete (borracha com sombra e brilho) onde for pedido.
 */
function room(opts: { shirt: RGB; paddle?: { x: number; y: number; r: number; rubber: RGB }; seed: number; wall?: RGB; stripes?: boolean }) {
  const rng = mulberry32(opts.seed);
  const d = new Uint8ClampedArray(W * H * 4);
  const wall = opts.wall ?? [182, 170, 150];
  const put = (i: number, c: RGB, k = 1) => {
    const n = (rng() - 0.5) * 16;
    d[i] = c[0] * k + n;
    d[i + 1] = c[1] * k + n;
    d[i + 2] = c[2] * k + n;
    d[i + 3] = 255;
  };
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const i = (y * W + x) * 4;
      const nx = x / W, ny = y / H;
      let c: RGB = wall;
      let k = 0.85 + 0.25 * nx; // luz vindo de um lado
      if (Math.hypot((nx - 0.5) * 1.8, ny - 0.22) < 0.09) c = [205, 160, 135]; // rosto
      if (Math.hypot((nx - 0.5) * 1.8, ny - 0.15) < 0.09 && ny < 0.18) c = [38, 30, 26]; // cabelo
      if (Math.abs(nx - 0.5) < 0.17 && ny > 0.32) c = opts.shirt; // tronco
      if (Math.abs(nx - 0.28) < 0.04 && ny > 0.35 && ny < 0.75) c = [200, 155, 130]; // braço
      if (ny > 0.92) c = [70, 60, 55]; // chão
      if (opts.stripes && nx > 0.4 && nx < 0.6 && ny > 0.28 && ny < 0.6) c = Math.floor(x / 4) % 3 === 0 ? [30, 160, 60] : Math.floor(x / 4) % 3 === 1 ? [220, 200, 40] : [60, 60, 200];
      const p = opts.paddle;
      if (p) {
        const dx = x - p.x, dy = y - p.y;
        const r2 = (dx * dx + dy * dy) / (p.r * p.r);
        if (r2 < 1) {
          c = p.rubber;
          k = 0.75 + 0.35 * (1 - dy / p.r) * 0.5; // sombra embaixo
          if (r2 < 0.04 && dx < 0) k = 1.35; // brilho
        }
      }
      put(i, c, k);
    }
  return d;
}

const RED: RGB = [200, 30, 40];
const BLACK: RGB = [24, 24, 26];
const BOX_CX = ((SAMPLE_BOX[0] + SAMPLE_BOX[2]) / 2) * W;
const BOX_CY = ((SAMPLE_BOX[1] + SAMPLE_BOX[3]) / 2) * H;

/** O que o worker devolve num quadro da calibração (amostra + histogramas). */
function colorFrame(img: Uint8ClampedArray, t: number): FrameResult {
  const neg = new Float32Array(NBINS), pos = new Float32Array(NBINS);
  const nneg = accumulate(neg, img, W, H, null, [SAMPLE_EXCLUDE], 2);
  const npos = accumulate(pos, img, W, H, SAMPLE_POS, [], 1);
  return {
    type: 'result',
    id: 1,
    t: t * 1000,
    width: 640,
    height: 360,
    pose: null,
    hands: [],
    blobs: { a: null, b: null },
    sample: sampleStats(img, W, H, SAMPLE_BOX),
    hist: { pos, neg, npos, nneg },
    ms: { pose: 10, hand: 8, seg: 2, total: 20 },
  };
}

const CAM: CameraInfo = { width: 1280, height: 720, fps: 30, processedFps: 30, latencyMs: 50, delegate: 'GPU', label: 'teste', id: 'x' };

function runColorSteps(shirt: RGB) {
  const eng = new CalibrationEngine(null);
  eng.go(STEPS.findIndex((s) => s.id === 'cor-forehand'));
  const evs = [];
  let t = 0;
  for (let i = 0; i < 40; i++, t += 1 / 30) {
    const img = room({ shirt, paddle: { x: BOX_CX, y: BOX_CY, r: 34, rubber: RED }, seed: i + 1 });
    const ev = eng.feed({ result: colorFrame(img, t) } as TrackState, CAM, t);
    evs.push(ev.status);
    if (ev.status === 'ok') break;
  }
  const fh = eng.results['cor-forehand'];
  eng.next();
  let last = null;
  for (let i = 0; i < 40; i++, t += 1 / 30) {
    const img = room({ shirt, paddle: { x: BOX_CX, y: BOX_CY, r: 34, rubber: BLACK }, seed: 100 + i });
    last = eng.feed({ result: colorFrame(img, t) } as TrackState, CAM, t);
    evs.push(last.status);
    if (last.status !== 'medindo') break;
  }
  return { eng, fh, bh: eng.results['cor-backhand'], last: last!, evs };
}

describe('Calibração da cor sem esconder a raquete', () => {
  it('nenhum passo pede para esconder a raquete ou trocar de roupa como condição', () => {
    for (const s of STEPS) expect(s.instr.toLowerCase()).not.toMatch(/esconda|atrás das costas/);
    expect(STEPS.find((s) => s.id === 'cor-forehand')!.instr).toContain('Não precisa trocar de roupa');
  });

  it('quarto comum: aprende as duas faces e o fundo; acha a borracha fora do quadrado e ignora a roupa', () => {
    const { eng, fh, bh, last, evs } = runColorSteps([90, 110, 140]);
    expect(fh).toBe('ok');
    expect(['ok', 'aviso']).toContain(bh);
    expect(evs).not.toContain('falhou');
    const lut = eng.profile.colorLut!;
    expect(lut).toBeDefined();
    expect(lut.tprA).toBeGreaterThan(0.7);
    expect(lut.fprA).toBeLessThanOrEqual(FPR_MAX);
    expect(last.measures.map((m) => m[0])).toContain('Fundo confundido com borracha');
    // Jogando: a raquete vermelha em outro lugar da imagem é achada; nada mais é.
    const play = room({ shirt: [90, 110, 140], paddle: { x: 70, y: 70, r: 12, rubber: RED }, seed: 999 });
    const blobs = findBlobs(play, W, H, lutTest(decodeLut(lut.a)!), [0, 0, 1, 1], 20);
    expect(blobs.length).toBe(1);
    expect(Math.abs(blobs[0].cx * W - 70)).toBeLessThan(3);
    expect(Math.abs(blobs[0].cy * H - 70)).toBeLessThan(3);
  });

  it('camiseta da mesma cor da borracha: passa com aviso (nunca reprova) e a cor não vira raquete', () => {
    const { eng, fh, bh, last, evs } = runColorSteps(RED);
    expect(fh).toBe('ok');
    expect(bh).toBe('aviso');
    expect(evs).not.toContain('falhou');
    expect(last.message).toContain('roupa ou do fundo');
    const lut = eng.profile.colorLut!;
    // Limiar subiu até a roupa quase não passar.
    expect(lut.fprA).toBeLessThanOrEqual(FPR_MAX);
    const play = room({ shirt: RED, seed: 555 });
    const accepted = findBlobs(play, W, H, lutTest(decodeLut(lut.a)!), [0, 0, 1, 1], 20);
    const big = accepted.filter((b) => b.area > 200);
    expect(big.length).toBe(0);
  });

  it('a mesma face mostrada duas vezes é recusada sem estragar a amostra', () => {
    const eng = new CalibrationEngine(null);
    eng.go(STEPS.findIndex((s) => s.id === 'cor-forehand'));
    let t = 0;
    for (let i = 0; i < 30; i++, t += 1 / 30) eng.feed({ result: colorFrame(room({ shirt: [90, 110, 140], paddle: { x: BOX_CX, y: BOX_CY, r: 34, rubber: RED }, seed: i }), t) } as TrackState, CAM, t);
    eng.next();
    const msgs: string[] = [];
    for (let i = 0; i < 30; i++, t += 1 / 30) msgs.push(eng.feed({ result: colorFrame(room({ shirt: [90, 110, 140], paddle: { x: BOX_CX, y: BOX_CY, r: 34, rubber: RED }, seed: 50 + i }), t) } as TrackState, CAM, t).message);
    expect(msgs.some((m) => m.includes('mesma cor da outra'))).toBe(true);
    expect(eng.results['cor-backhand']).toBeUndefined();
  });

  it('sem conseguir ler a cor por 15 s: libera com aviso (o jogo segue pela mão)', () => {
    const eng = new CalibrationEngine(null);
    eng.go(STEPS.findIndex((s) => s.id === 'cor-forehand'));
    let ev = null;
    for (let i = 0; i <= 16 * 30; i++) {
      const t = i / 30;
      // Listras de várias cores no quadrado: nunca uma cor de borracha consistente.
      const img = room({ shirt: [90, 110, 140], seed: i % 7, stripes: true });
      ev = eng.feed({ result: colorFrame(img, t), body: { present: true } } as unknown as TrackState, CAM, t);
    }
    expect(ev!.status).toBe('aviso');
    expect(eng.results['cor-forehand']).toBe('aviso');
    expect(ev!.message).toContain('mão e pelo punho');
  });

  it('o detector treinado separa as duas faces (o jogo sabe qual lado está virado)', () => {
    const pos = (rubber: RGB) => {
      const h = new Float32Array(NBINS);
      accumulate(h, room({ shirt: [90, 110, 140], paddle: { x: BOX_CX, y: BOX_CY, r: 34, rubber }, seed: 3 }), W, H, shrinkRect(SAMPLE_BOX, 0.7));
      return h;
    };
    const neg = new Float32Array(NBINS);
    accumulate(neg, room({ shirt: [90, 110, 140], seed: 4 }), W, H, null, [], 2);
    const { a, b } = trainPair(pos(RED), pos(BLACK), neg);
    const red = room({ shirt: [90, 110, 140], paddle: { x: 200, y: 60, r: 14, rubber: RED }, seed: 8 });
    expect(findBlobs(red, W, H, lutTest(b.lut), [0.55, 0.2, 0.75, 0.5], 20).length).toBe(0);
    expect(findBlobs(red, W, H, lutTest(a.lut), [0.55, 0.2, 0.75, 0.5], 20).length).toBe(1);
    expect(ACCEPT).toBeGreaterThan(128);
  });
});
