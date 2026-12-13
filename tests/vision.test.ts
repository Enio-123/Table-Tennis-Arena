import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { coverage, DEFAULT_BLACK, DEFAULT_RED, findBlob, modelFromStats, sampleStats } from '../src/vision/ColorSegmenter';
import { OneEuro } from '../src/vision/OneEuro';
import { HumanTrackingEngine } from '../src/vision/HumanTrackingEngine';
import { PaddleTrackingEngine } from '../src/vision/PaddleTrackingEngine';
import { MotionAnalysisEngine } from '../src/vision/MotionAnalysisEngine';
import { DEFAULT_PROFILE } from '../src/vision/profile';
import { modelsDistinct, sampleIsUsable } from '../src/vision/CalibrationEngine';
import type { FrameResult, Lm, PoseResult } from '../src/vision/protocol';
import type { PaddleState } from '../src/vision/PaddleTrackingEngine';

const W = 320, H = 180;

function image(bg: [number, number, number]): Uint8ClampedArray {
  const d = new Uint8ClampedArray(W * H * 4);
  for (let i = 0; i < W * H; i++) {
    d[i * 4] = bg[0];
    d[i * 4 + 1] = bg[1];
    d[i * 4 + 2] = bg[2];
    d[i * 4 + 3] = 255;
  }
  return d;
}

function ellipse(d: Uint8ClampedArray, cx: number, cy: number, a: number, b: number, ang: number, rgb: [number, number, number]): void {
  const c = Math.cos(ang), s = Math.sin(ang);
  for (let y = 0; y < H; y++)
    for (let x = 0; x < W; x++) {
      const dx = x - cx, dy = y - cy;
      const u = (dx * c + dy * s) / a, v = (-dx * s + dy * c) / b;
      if (u * u + v * v <= 1) {
        const i = (y * W + x) * 4;
        d[i] = rgb[0];
        d[i + 1] = rgb[1];
        d[i + 2] = rgb[2];
      }
    }
}

describe('Cor da borracha (segmentação própria em TypeScript)', () => {
  it('acha a lâmina vermelha: centro, eixos e preenchimento', () => {
    const d = image([60, 64, 70]);
    ellipse(d, 200, 90, 30, 15, 0.5, [205, 25, 35]);
    const b = findBlob(d, W, H, DEFAULT_RED)!;
    expect(b).not.toBeNull();
    expect(b.cx).toBeCloseTo(200 / W, 2);
    expect(b.cy).toBeCloseTo(90 / H, 2);
    expect(b.major).toBeGreaterThan(26);
    expect(b.major).toBeLessThan(34);
    expect(b.minor / b.major).toBeGreaterThan(0.4);
    expect(b.minor / b.major).toBeLessThan(0.6);
    expect(b.fill).toBeGreaterThan(0.6);
  });

  it('borracha preta em fundo claro e cor aprendida na calibração', () => {
    const d = image([150, 150, 150]);
    ellipse(d, 80, 60, 20, 20, 0, [18, 18, 20]);
    const b = findBlob(d, W, H, DEFAULT_BLACK)!;
    expect(b.cx).toBeCloseTo(80 / W, 2);
    // Borracha de outra cor (azul): aprende pela amostra e encontra.
    const e = image([40, 40, 40]);
    ellipse(e, 160, 90, 26, 22, 0, [30, 70, 220]);
    const st = sampleStats(e, W, H, [150 / W, 82 / H, 170 / W, 98 / H]);
    expect(sampleIsUsable(st)).toBe(true);
    const m = modelFromStats(st);
    const blob = findBlob(e, W, H, m)!;
    expect(blob.cx).toBeCloseTo(0.5, 2);
    expect(coverage(image([40, 40, 40]), W, H, m)).toBe(0);
    expect(modelsDistinct(m, DEFAULT_BLACK)).toBe(true);
    expect(modelsDistinct(DEFAULT_RED, DEFAULT_RED)).toBe(false);
  });
});

describe('Filtro One Euro', () => {
  it('tira o tremido parado e acompanha o movimento rápido', () => {
    const f = new OneEuro(1.2, 0.6);
    let rnd = 1;
    const noise = () => ((rnd = (rnd * 16807) % 2147483647) / 2147483647 - 0.5) * 0.02;
    let errIn = 0, errOut = 0;
    for (let i = 0; i < 300; i++) {
      const raw = 1 + noise();
      const out = f.filter(raw, i / 30);
      if (i > 30) {
        errIn += (raw - 1) ** 2;
        errOut += (out - 1) ** 2;
      }
    }
    expect(errOut).toBeLessThan(errIn * 0.3);
    // Rampa rápida (3 m/s): atraso pequeno.
    const g = new OneEuro(1.2, 0.6);
    let last = 0;
    for (let i = 0; i < 60; i++) last = g.filter(i * 0.1, i / 30);
    expect(5.9 - last).toBeLessThan(0.12);
  });
});

/** Pose sintética: pessoa de frente para a câmera, ombros com largura `sw` (fração da imagem). */
function pose(sw: number, hipX = 0.5, wristR: Lm = { x: 0.38, y: 0.5, z: 0 }): PoseResult {
  const image: Lm[] = Array.from({ length: 33 }, () => ({ x: 0.5, y: 0.5, z: 0, v: 0.95 }));
  const world: Lm[] = Array.from({ length: 33 }, () => ({ x: 0, y: 0, z: 0, v: 0.95 }));
  const set = (i: number, x: number, y: number, wx: number, wy: number, wz = 0) => {
    image[i] = { x, y, z: 0, v: 0.95 };
    world[i] = { x: wx, y: wy, z: wz, v: 0.95 };
  };
  set(0, hipX, 0.2, 0, -0.62);
  set(11, hipX + sw / 2, 0.3, 0.19, -0.48);
  set(12, hipX - sw / 2, 0.3, -0.19, -0.48);
  set(13, hipX + sw / 2 + 0.03, 0.42, 0.25, -0.25);
  set(14, hipX - sw / 2 - 0.03, 0.42, -0.25, -0.25, -0.15);
  set(15, hipX + sw / 2 + 0.04, 0.55, 0.28, -0.05);
  set(16, wristR.x, wristR.y, -0.3, -0.05, -0.35);
  set(23, hipX + sw / 3, 0.62, 0.1, 0);
  set(24, hipX - sw / 3, 0.62, -0.1, 0);
  set(27, hipX + sw / 3, 0.92, 0.12, 0.85);
  set(28, hipX - sw / 3, 0.92, -0.12, 0.85);
  return { image, world };
}

function frame(t: number, p: PoseResult | null, blobA: FrameResult['blobs']['a'] = null): FrameResult {
  return { type: 'result', id: 1, t: t * 1000, width: 640, height: 360, pose: p, hands: [], blobs: { a: blobA, b: null }, ms: { pose: 5, hand: 5, seg: 1, total: 11 } };
}

describe('Corpo e raquete pela câmera (dados sintéticos)', () => {
  it('distância pela largura dos ombros e passo lateral no sentido certo', () => {
    const prof = { ...DEFAULT_PROFILE, d0: 2, shoulder0: 0.16, x0: 0.5 };
    const h = new HumanTrackingEngine();
    const a = h.update(frame(0, pose(0.16)), prof)!;
    expect(a.distance).toBeCloseTo(2, 1);
    const h2 = new HumanTrackingEngine();
    const b = h2.update(frame(0, pose(0.08)), prof)!;
    expect(b.distance).toBeCloseTo(4, 1);
    // Jogador anda para a direita dele: na imagem (sem espelho) o quadril vai para a esquerda.
    const h3 = new HumanTrackingEngine();
    const c = h3.update(frame(0, pose(0.16, 0.4)), prof)!;
    expect(c.hips.x).toBeGreaterThan(0.2);
    expect(c.present).toBe(true);
    expect(c.confidence).toBeGreaterThan(0.9);
  });

  it('raquete: cor perto do punho + braço; cor longe do punho é ignorada', () => {
    const prof = { ...DEFAULT_PROFILE, d0: 2, shoulder0: 0.16, x0: 0.5, bladeMajor0: 26, forehand: 'red' as const };
    const h = new HumanTrackingEngine();
    const p = new PaddleTrackingEngine();
    const pz = pose(0.16, 0.5, { x: 0.36, y: 0.5, z: 0 });
    const body = h.update(frame(0.1, pz), prof)!;
    const near = { cx: 0.33, cy: 0.42, area: 900, major: 26, minor: 24, angle: 0, fill: 0.8, bbox: [0, 0, 0, 0] as [number, number, number, number] };
    const st = p.update(frame(0.1, pz, near), body, prof)!;
    expect(st.present).toBe(true);
    expect(st.source).toBe('cor+braço');
    expect(st.visibleFace).toBe('red');
    // Face vermelha (forehand) virada para a câmera = normal apontando para a mesa (-Z).
    expect(st.normal.z).toBeLessThan(-0.8);
    // Na mão direita do jogador, à direita dele (+X) e na altura do punho.
    expect(st.center.x).toBeGreaterThan(0);
    expect(st.center.y).toBeGreaterThan(0.6);
    const p2 = new PaddleTrackingEngine();
    const far = { ...near, cx: 0.8, cy: 0.2 };
    const st2 = p2.update(frame(0.1, pz, far), body, prof)!;
    expect(st2.source).toBe('braço');
    expect(st2.blob).toBeNull();
  });
});

function sample(t: number, p: THREE.Vector3, v: THREE.Vector3): PaddleState {
  return { present: true, confidence: 0.9, source: 'cor+mão', t, center: p.clone(), normal: new THREE.Vector3(0, 0, -1), up: new THREE.Vector3(0, 1, 0), velocity: v.clone(), visibleFace: 'red', blob: null };
}

describe('Golpes pela trajetória da raquete', () => {
  const swing = (dir: THREE.Vector3, speed: number) => {
    const m = new MotionAnalysisEngine('destro');
    const p = new THREE.Vector3(0.3, 0.95, 1.6);
    let ev = null;
    let t = 0;
    for (let i = 0; i < 10; i++, t += 1 / 30) ev = m.update(sample(t, p, new THREE.Vector3()), null) ?? ev;
    const v = dir.clone().normalize().multiplyScalar(speed);
    for (let i = 0; i < 6; i++, t += 1 / 30) {
      p.addScaledVector(v, 1 / 30);
      ev = m.update(sample(t, p, v.clone().multiplyScalar(i < 3 ? 0.6 + i * 0.2 : 1.2 - (i - 3) * 0.2)), null) ?? ev;
    }
    for (let i = 0; i < 6; i++, t += 1 / 30) ev = m.update(sample(t, p, new THREE.Vector3(0, 0, 0.1)), null) ?? ev;
    return ev;
  };

  it('para cima e para frente = topspin; para baixo = backspin; lento = bloqueio', () => {
    const top = swing(new THREE.Vector3(0, 1, -1), 6);
    expect(top?.label).toBe('topspin');
    expect(top!.phases.execucao).toBeGreaterThan(0);
    expect(top!.peakSpeed).toBeGreaterThan(5);
    expect(swing(new THREE.Vector3(0, -0.8, -1), 4)?.label).toBe('backspin');
    expect(swing(new THREE.Vector3(0.2, 0.1, -1), 1.4)?.label).toBe('block'); // pico 1,68 m/s
    expect(swing(new THREE.Vector3(1, 0.05, -0.4), 5)?.label).toBe('sidespin');
  });
});
