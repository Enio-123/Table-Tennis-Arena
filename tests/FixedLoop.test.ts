import { describe, expect, it } from 'vitest';
import { FixedLoop } from '../src/core/FixedLoop';

function run(frameMs: number, totalMs: number) {
  let steps = 0;
  const alphas: number[] = [];
  const loop = new FixedLoop({ dt: 1 / 240, step: () => steps++, render: (a) => alphas.push(a) });
  for (let t = 0; t <= totalMs; t += frameMs) loop.advance(t + 1);
  return { steps, alphas };
}

describe('FixedLoop', () => {
  it('dá o mesmo número de passos de física a 30, 60 e 144 FPS', () => {
    const a = run(1000 / 30, 2000).steps;
    const b = run(1000 / 60, 2000).steps;
    const c = run(1000 / 144, 2000).steps;
    expect(Math.abs(a - 480)).toBeLessThanOrEqual(9);
    expect(Math.abs(b - 480)).toBeLessThanOrEqual(5);
    expect(Math.abs(c - 480)).toBeLessThanOrEqual(3);
  });
  it('mantém alpha entre 0 e 1', () => {
    const { alphas } = run(7.3, 500);
    for (const a of alphas) {
      expect(a).toBeGreaterThanOrEqual(0);
      expect(a).toBeLessThan(1);
    }
  });
  it('não entra em espiral quando um quadro trava', () => {
    let steps = 0;
    const loop = new FixedLoop({ dt: 1 / 240, maxStepsPerFrame: 12, step: () => steps++, render: () => {} });
    loop.advance(1);
    loop.advance(5001);
    expect(steps).toBe(12);
  });
});
