import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { HumanTrackingEngine } from '../src/vision/HumanTrackingEngine';
import { PaddleTrackingEngine } from '../src/vision/PaddleTrackingEngine';
import { DEFAULT_GRIP, GripLearner, handFrame, imgPoint, predictImage, solveGrip } from '../src/vision/GripModel';
import { makeBlob, mulberry32, project, gameToCam, synthFrame, synthProfile, WebcamState, WEBCAM, type SynthPaddle } from './helpers/synth';

const FACING: SynthPaddle = { center: new THREE.Vector3(0.32, 1.02, 1.6), normal: new THREE.Vector3(0, 0, -1) };

function track(p: SynthPaddle, opts: Parameters<typeof synthFrame>[1], prof = synthProfile(), frames = 1) {
  const human = new HumanTrackingEngine();
  const paddle = new PaddleTrackingEngine();
  let st = null;
  for (let i = 0; i < frames; i++) {
    const r = synthFrame(p, { ...opts, t: opts.t + i / 30 });
    const body = human.update(r, prof);
    st = paddle.update(r, body, prof);
  }
  return { st: st!, human, paddle };
}

describe('Pegada aprendida (mão -> centro da lâmina)', () => {
  it('resolve a pegada a partir da mão e do centro da borracha', () => {
    const aspect = 360 / 640;
    const grip = { a: 1.2, b: 0.25 };
    const p = { ...FACING, grip };
    const r = synthFrame(p, { t: 0 });
    const h = r.hands[0];
    const fi = handFrame(imgPoint(h.image[0], aspect), imgPoint(h.image[5], aspect), imgPoint(h.image[17], aspect))!;
    const target = project(gameToCam(p.center));
    const g = solveGrip(fi, target, aspect)!;
    expect(g.a).toBeCloseTo(1.2, 1);
    expect(g.b).toBeCloseTo(0.25, 1);
    const back = predictImage(fi, g, aspect);
    expect(Math.hypot(back.x - target.x, back.y - target.y)).toBeLessThan(0.002);
  });

  it('a mediana ignora leituras erradas e exige concordância', () => {
    const l = new GripLearner();
    for (let i = 0; i < 10; i++) l.push({ a: 1.3 + (i % 3) * 0.02, b: 0.3 });
    l.push({ a: 5, b: 3 }); // mancha errada: fora do que uma pegada pode ser
    l.push(null);
    const r = l.result()!;
    expect(r.grip.a).toBeCloseTo(1.32, 1);
    expect(l.count).toBe(10);
    const bad = new GripLearner();
    for (let i = 0; i < 10; i++) bad.push({ a: 0.7 + (i % 2) * 1.6, b: 0 });
    expect(bad.result()).toBeNull();
  });
});

describe('Raquete por várias pistas (sem depender da cor)', () => {
  it('só a mão: acha a raquete onde ela está, com confiança para tocar na bola', () => {
    const { st } = track(FACING, { t: 0 });
    expect(st.present).toBe(true);
    expect(st.source).toBe('mão');
    expect(st.confidence).toBeGreaterThan(0.5);
    expect(st.center.distanceTo(FACING.center)).toBeLessThan(0.01);
    // Forehand virado para a câmera = normal para a mesa (-Z).
    expect(st.normal.z).toBeLessThan(-0.95);
  });

  it('mão + cor: posição mais precisa e confiança maior; a cor sozinha nunca manda', () => {
    const { st } = track(FACING, { t: 0, blob: true });
    expect(st.source).toBe('cor+mão');
    expect(st.confidence).toBeGreaterThan(0.72);
    expect(st.visibleFace).toBe('red');
    expect(st.center.distanceTo(FACING.center)).toBeLessThan(0.01);
  });

  it('roupa ou parede da cor da borracha é descartada (lugar ou tamanho errado)', () => {
    const shirt = makeBlob(0.5, 0.55, 40, 30, { solidity: 0.7 }); // camiseta vermelha: longe da mão
    const near = project(gameToCam(FACING.center));
    const merged = makeBlob(near.x, near.y, 45, 35, { solidity: 0.6 }); // borracha grudada na roupa: grande demais
    const { st } = track(FACING, { t: 0, distractors: [{ face: 'red', blob: shirt }, { face: 'black', blob: merged }] });
    expect(st.source).toBe('mão');
    expect(st.blob).toBeNull();
    // Com a borracha de verdade junto, escolhe a certa.
    const { st: st2 } = track(FACING, { t: 0, blob: true, distractors: [{ face: 'red', blob: shirt }] });
    expect(st2.source).toBe('cor+mão');
    expect(st2.blob!.major).toBeLessThan(20);
  });

  it('sem a mão do Hands: usa os pontos da mão do corpo; sem eles, só o antebraço (sem toque)', () => {
    const { st } = track(FACING, { t: 0, hand: false });
    expect(st.source).toBe('punho');
    expect(st.confidence).toBeGreaterThan(0.35);
    expect(st.center.distanceTo(FACING.center)).toBeLessThan(0.02);
    const { st: arm } = track(FACING, { t: 0, hand: false, poseHandVis: 0.2 });
    expect(arm.source).toBe('braço');
    expect(arm.confidence).toBeLessThan(0.35);
    // Antebraço + cor no lugar certo volta a ter confiança.
    const { st: armColor } = track(FACING, { t: 0, hand: false, poseHandVis: 0.2, blob: true });
    expect(armColor.source).toBe('cor+braço');
    expect(armColor.confidence).toBeGreaterThan(0.5);
  });

  it('pegada diferente da padrão: depois de aprendida, a mão sozinha volta a acertar', () => {
    const grip = { a: 1.1, b: -0.15 };
    const p = { ...FACING, grip };
    const before = track(p, { t: 0 }).st;
    expect(before.center.distanceTo(p.center)).toBeGreaterThan(0.025);
    // Observações da pegada vêm de quadros com a borracha visível.
    const learner = new GripLearner();
    const rng = mulberry32(3);
    const human = new HumanTrackingEngine();
    const paddle = new PaddleTrackingEngine();
    const prof = synthProfile();
    for (let i = 0; i < 20; i++) {
      const r = synthFrame(p, { t: i / 30, blob: true, noise: 0.0015, rng });
      const st = paddle.update(r, human.update(r, prof), prof)!;
      learner.push(st.gripObs?.hand ?? null);
    }
    const learned = learner.result()!;
    expect(learned).not.toBeNull();
    expect(learned.grip.a).toBeCloseTo(1.1, 1);
    const after = track(p, { t: 0 }, synthProfile({ gripHand: learned.grip })).st;
    expect(after.center.distanceTo(p.center)).toBeLessThan(0.012);
  });

  it('ruído normal da webcam: tremido pequeno com a raquete parada', () => {
    const rng = mulberry32(7);
    const human = new HumanTrackingEngine();
    const paddle = new PaddleTrackingEngine();
    const prof = synthProfile();
    const e = [0, 0, 0];
    let n = 0;
    for (let i = 0; i < 90; i++) {
      // ~1,3 px de tremido nos pontos da mão e ~2,6 px nos do corpo (imagem de 640 px).
      const r = synthFrame(FACING, { t: i / 30, noise: 0.002, rng });
      const st = paddle.update(r, human.update(r, prof), prof)!;
      if (i < 15) continue;
      const p = paddle.poseAt(st.t + 0.06)!.center;
      e[0] += (p.x - FACING.center.x) ** 2;
      e[1] += (p.y - FACING.center.y) ** 2;
      e[2] += (p.z - FACING.center.z) ** 2;
      n++;
    }
    const rms = e.map((v) => Math.sqrt(v / n));
    // De lado e de altura (o que decide o toque): ~1,3 cm. Profundidade, pela câmera única, é a parte mais solta.
    expect(rms[0]).toBeLessThan(0.015);
    expect(rms[1]).toBeLessThan(0.015);
    expect(rms[2]).toBeLessThan(0.04);
  });

  it('golpe rápido: a raquete medida acompanha o golpe e não prevê o futuro (só fica o atraso da câmera)', () => {
    const prof = synthProfile();
    const human = new HumanTrackingEngine();
    const paddle = new PaddleTrackingEngine();
    const C = new THREE.Vector3(0.3, 0.95, 1.6), V = new THREE.Vector3(0, 2.5, -4), T = 0.2, tc = 2;
    const start = C.clone().addScaledVector(V, -T / 2);
    const truth = (t: number) => (t < tc - T ? start.clone() : t < tc ? start.clone().addScaledVector(V, (0.5 * (t - tc + T) ** 2) / T) : C.clone().addScaledVector(V, t - tc));
    const rng = mulberry32(2);
    let worst = 0;
    for (let k = 0; k < 66; k++) {
      const t = k / 30;
      const r = synthFrame({ center: truth(t), normal: new THREE.Vector3(0, 0, -1) }, { t, noise: 0.0015, rng });
      const st = paddle.update(r, human.update(r, prof), prof)!;
      // A pose usada no jogo é a medida (filtrada), sem extrapolar para "agora".
      expect(paddle.poseAt(t + 0.1)!.center.distanceTo(st.center)).toBe(0);
      if (Math.abs(t - tc) < 0.02) worst = Math.max(worst, Math.hypot(st.center.x - truth(t).x, st.center.y - truth(t).y));
    }
    // De lado/altura no instante do toque, em relação à imagem daquele instante.
    expect(worst).toBeLessThan(0.06);
  });

  it('ruído de webcam de verdade: parada, a raquete não pula (na 1.1 pulava até metros)', () => {
    for (const blob of [true, false]) {
      const prof = synthProfile();
      const human = new HumanTrackingEngine();
      const paddle = new PaddleTrackingEngine();
      const wc = new WebcamState(mulberry32(7), WEBCAM);
      const e = [0, 0, 0];
      let n = 0, jump = 0;
      let prev: THREE.Vector3 | null = null;
      for (let i = 0; i < 180; i++) {
        const r = synthFrame(FACING, { t: i / 30, blob, webcam: wc });
        const st = paddle.update(r, human.update(r, prof), prof);
        if (i < 15 || !st?.present) continue;
        const p = paddle.poseAt(st.t + 0.1)!.center;
        e[0] += (p.x - FACING.center.x) ** 2;
        e[1] += (p.y - FACING.center.y) ** 2;
        e[2] += (p.z - FACING.center.z) ** 2;
        if (prev) jump = Math.max(jump, p.distanceTo(prev));
        prev = p;
        n++;
      }
      const rms = e.map((v) => Math.sqrt(v / n));
      expect(rms[0]).toBeLessThan(0.03);
      expect(rms[1]).toBeLessThan(0.03);
      expect(rms[2]).toBeLessThan(0.12);
      expect(jump).toBeLessThan(0.15);
    }
  });

  it('a cor da borracha não mexe mais na profundidade (dedos cobrindo mudam o tamanho da mancha)', () => {
    const prof = synthProfile();
    const z = (scale: number) => {
      const r = synthFrame(FACING, { t: 0, blob: true });
      const b = r.cands!.a[0];
      r.cands!.a[0] = { ...b, major: b.major * scale, minor: b.minor * scale };
      const human = new HumanTrackingEngine();
      return new PaddleTrackingEngine().update(r, human.update(r, prof), prof)!.center.z;
    };
    expect(Math.abs(z(0.55) - z(1))).toBeLessThan(0.001);
  });
});

describe('Corpo e punho (giro)', () => {
  it('girar o tronco não muda a distância do corpo (a raquete não vai mais para frente e para trás a cada golpe)', () => {
    const prof = synthProfile();
    const h = new HumanTrackingEngine();
    let worst = 0;
    for (let k = 0; k < 120; k++) {
      const t = k / 30;
      const yaw = k < 30 ? 0 : 0.6 * Math.sin(2 * Math.PI * 0.7 * t);
      const b = h.update(synthFrame(FACING, { t, body: { yaw } }), prof)!;
      worst = Math.max(worst, Math.abs(b.distance - 2), Math.abs(b.hips.z - 1.87));
    }
    // Pela largura dos ombros (1.1), um giro de 34° parecia 42 cm mais longe.
    expect(worst).toBeLessThan(0.08);
  });
});

describe('Corpo e punho', () => {
  it('punho corrigido pela mão e corpo que não pisca numa falha curta', () => {
    const prof = synthProfile();
    const h = new HumanTrackingEngine();
    const r = synthFrame(FACING, { t: 0 });
    // Punho do corpo 3 cm fora; o da mão está certo.
    r.pose!.image[16] = { ...r.pose!.image[16], x: r.pose!.image[16].x + 0.012 };
    const b = h.update(r, prof)!;
    expect(b.img.wristFromHand).toBe(true);
    expect(b.img.paddleWrist.x).toBeCloseTo(r.hands[0].image[0].x, 5);
    const lost = synthFrame(FACING, { t: 0.2, noPose: true });
    expect(h.update(lost, prof)!.present).toBe(true);
    const gone = synthFrame(FACING, { t: 0.5, noPose: true });
    expect(h.update(gone, prof)!.present).toBe(false);
  });

  it('a mão longe do punho do corpo (outra pessoa, outra mão) não é usada', () => {
    const prof = synthProfile();
    const h = new HumanTrackingEngine();
    const r = synthFrame(FACING, { t: 0 });
    r.hands[0].image = r.hands[0].image.map((q) => ({ ...q, x: q.x + 0.3 }));
    expect(h.update(r, prof)!.img.wristFromHand).toBe(false);
    expect(DEFAULT_GRIP.a).toBeGreaterThan(1);
  });
});
