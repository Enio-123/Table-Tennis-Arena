import { describe, expect, it } from 'vitest';
import { MotionAxis } from '../src/vision/MotionFilter';
import { Smoother2D, type SmoothMode } from '../src/game/drivers/Smoother2D';

function rng(seed: number) {
  let a = seed >>> 0;
  return () => {
    a = (a + 0x6d2b79f5) >>> 0;
    let t = a;
    t = Math.imul(t ^ (t >>> 15), t | 1);
    t ^= t + Math.imul(t ^ (t >>> 7), t | 61);
    return ((t ^ (t >>> 14)) >>> 0) / 4294967296;
  };
}

/**
 * Câmera simulada: mede a raquete a `fps` com ruído de webcam (0,6 cm) e
 * 60 ms de atraso (com variação), passa pelo mesmo filtro do jogo e desenha a
 * 240 passos por segundo.
 */
function run(mode: SmoothMode, fps: number, path: (t: number) => number, dur: number, seed = 1) {
  const r = rng(seed);
  const g = () => Math.sqrt(-2 * Math.log(r() + 1e-12)) * Math.cos(2 * Math.PI * r());
  const L = 0.06;
  const f = new MotionAxis(0.016, 1000);
  const s = new Smoother2D();
  s.mode = mode;
  s.reset(path(0), 0);
  let nextCap = 0;
  const pending: { t: number; at: number; z: number }[] = [];
  const out: { t: number; x: number }[] = [];
  const dt = 1 / 240;
  for (let now = 0; now < dur; now += dt) {
    while (nextCap <= now) {
      pending.push({ t: nextCap, at: nextCap + L + (r() - 0.5) * 0.004, z: path(nextCap) + g() * 0.006 });
      nextCap += 1 / fps;
    }
    while (pending.length && pending[0].at <= now) {
      const p = pending.shift()!;
      f.update(p.z, p.t);
      s.push({ t: p.t, at: p.at, x: f.p, y: 0, vx: f.v, vy: 0 });
    }
    s.update(now, dt);
    out.push({ t: now, x: s.x });
  }
  return out;
}

function lagOf(out: { t: number; x: number }[], path: (t: number) => number, from: number): number {
  let best = 0, bestErr = Infinity;
  for (let lag = 0; lag <= 0.25; lag += 0.002) {
    let e = 0, n = 0;
    for (const o of out) {
      if (o.t <= from) continue;
      const d = o.x - path(o.t - lag);
      e += d * d;
      n++;
    }
    if (e / n < bestErr) {
      bestErr = e / n;
      best = lag;
    }
  }
  return best;
}

const sine = (t: number) => 0.3 * Math.sin(2 * Math.PI * 1.2 * t);
const stop = (t: number) => (t < 1 ? 0 : t < 1.25 ? (t - 1) * 2 : 0.5);
const still = () => 0.1;

/**
 * Medidas de cada modo:
 * - lag: atraso médio da raquete desenhada num vai e vem de 2,3 m/s;
 * - over: quanto passa do ponto num golpe de 2 m/s que para de repente;
 * - jump: maior passo de desenho (1/240 s) nesse golpe (a 2 m/s, o passo certo é 0,83 cm);
 * - jitter: tremido com a raquete parada;
 * - stutter: tranco quadro a quadro a 60 Hz no vai e vem (passo do quadro
 *   menos a média dos vizinhos): é o "degrau" que aparece a 15 quadros/s.
 */
function measure(mode: SmoothMode, fps: number) {
  const o1 = run(mode, fps, sine, 6);
  const lag = lagOf(o1, sine, 1);
  let st = 0, ns = 0;
  for (let i = 4 * 60 + 4; i + 8 < o1.length; i += 4) {
    const d0 = o1[i].x - o1[i - 4].x, d1 = o1[i + 4].x - o1[i].x, d2 = o1[i + 8].x - o1[i + 4].x;
    st += (d1 - 0.5 * (d0 + d2)) ** 2;
    ns++;
  }
  const stutter = Math.sqrt(st / ns);
  let over = 0, jump = 0;
  for (let seed = 1; seed <= 5; seed++) {
    const o = run(mode, fps, stop, 2.2, seed);
    for (let i = 1; i < o.length; i++) {
      if (o[i].t > 1.2) over = Math.max(over, o[i].x - 0.5);
      jump = Math.max(jump, Math.abs(o[i].x - o[i - 1].x));
    }
  }
  const xs = run(mode, fps, still, 4).filter((o) => o.t > 1).map((o) => o.x);
  const m = xs.reduce((a, b) => a + b, 0) / xs.length;
  const jitter = Math.sqrt(xs.reduce((a, b) => a + (b - m) ** 2, 0) / xs.length);
  return { lag, over, jump, jitter, stutter };
}

describe('quadros intermediários da raquete (modo 2D)', () => {
  for (const fps of [15, 30]) {
    it(`${fps} quadros/s: Equilibrado atrasa menos que os degraus, passa no máximo 6 cm e não pula`, () => {
      const old = measure('degraus', fps);
      const auto = measure('auto', fps);
      expect(auto.lag).toBeLessThan(old.lag - 0.02);
      expect(auto.over).toBeLessThan(0.06);
      expect(auto.jitter).toBeLessThan(0.005);
      // Nenhum passo de desenho maior que os do modo antigo: a raquete não pula quando chega medida nova.
      expect(auto.jump).toBeLessThan(Math.max(0.015, old.jump));
      if (fps === 15) expect(auto.stutter).toBeLessThan(old.stutter * 0.6);
    });

    it(`${fps} quadros/s: Liso passa no máximo 3 cm; Menor atraso fica perto do atraso da câmera`, () => {
      const interp = measure('interpolacao', fps);
      expect(interp.over).toBeLessThan(0.03);
      expect(interp.jitter).toBeLessThan(0.004);
      expect(interp.jump).toBeLessThan(0.015);
      const pred = measure('previsao', fps);
      expect(pred.lag).toBeLessThan(0.07);
      expect(pred.over).toBeLessThan(0.11);
      expect(pred.jump).toBeLessThan(0.03);
    });
  }

  it('primeira medida longe de onde a raquete está: desliza até lá, sem pular', () => {
    const s = new Smoother2D();
    s.mode = 'auto';
    s.reset(0, 0);
    s.update(0, 1 / 240);
    s.push({ t: 0, at: 0.06, x: 0.1, y: 0.05, vx: 0, vy: 0 });
    let prev = 0, maxStep = 0;
    for (let now = 0.06; now < 0.3; now += 1 / 240) {
      s.update(now, 1 / 240);
      maxStep = Math.max(maxStep, Math.abs(s.x - prev));
      prev = s.x;
    }
    // 10 cm de diferença percorridos em vários passos (nenhum passo maior que 1,5 cm).
    expect(maxStep).toBeLessThan(0.015);
    expect(s.x).toBeCloseTo(0.1, 2);
    expect(s.y).toBeCloseTo(0.05, 2);
  });

  it('raquete some e volta em outro lugar: não faz curva maluca no buraco', () => {
    const s = new Smoother2D();
    s.mode = 'auto';
    s.reset(0, 0);
    let minX = 0, maxX = 0;
    for (let now = 0, k = 0; now < 1.2; now += 1 / 240) {
      // Medidas a 30 quadros/s; entre 0,3 e 0,8 s a raquete não é vista.
      const tCap = k / 30;
      if (tCap + 0.06 <= now && !(tCap > 0.3 && tCap < 0.8)) {
        const x = tCap < 0.5 ? 0 : 0.3;
        s.push({ t: tCap, at: tCap + 0.06, x, y: 0, vx: tCap < 0.5 ? 0 : 0.5, vy: 0 });
        k++;
      } else if (tCap + 0.06 <= now) k++;
      s.update(now, 1 / 240);
      minX = Math.min(minX, s.x);
      maxX = Math.max(maxX, s.x);
    }
    expect(minX).toBeGreaterThan(-0.01);
    expect(maxX).toBeLessThan(0.32);
  });
});
