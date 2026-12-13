import { describe, expect, it } from 'vitest';
import { AdaptiveResolution } from '../src/core/AdaptiveResolution';

function run(a: AdaptiveResolution, fps: number, seconds: number): number[] {
  const changes: number[] = [];
  const ms = 1000 / fps;
  for (let t = 0; t < seconds * 1000; t += ms) {
    const r = a.push(ms);
    if (r !== null) changes.push(r);
  }
  return changes;
}

describe('Resolução automática', () => {
  it('ignora os primeiros segundos, desce em degraus quando o FPS cai e para no mínimo', () => {
    const a = new AdaptiveResolution();
    expect(run(a, 20, 2.9)).toEqual([]);
    a.reset();
    expect(run(a, 60, 10)).toEqual([]);
    expect(run(a, 35, 4)).toEqual([0.9, 0.8]);
    run(a, 20, 60);
    expect(a.scale).toBe(0.6);
    a.hold(3);
    expect(run(a, 10, 2.9)).toEqual([]);
  });

  it('sobe de volta só depois de ficar estável e trava o nível que derrubou o FPS', () => {
    const a = new AdaptiveResolution();
    a.reset();
    run(a, 40, 4); // 0.8
    expect(a.scale).toBe(0.8);
    expect(run(a, 60, 9)).toEqual([]);
    expect(run(a, 60, 2)).toEqual([0.9]);
    // A subida derrubou o FPS: volta para 0.8 e não tenta 0.9 de novo por um minuto.
    expect(run(a, 45, 4)).toEqual([0.8]);
    expect(run(a, 60, 40)).toEqual([]);
    expect(a.scale).toBe(0.8);
    expect(run(a, 60, 40)).toContain(0.9);
  });

  it('ignora pausas longas (aba escondida) em vez de achar que o jogo ficou lento', () => {
    const a = new AdaptiveResolution();
    a.reset();
    for (let i = 0; i < 10; i++) expect(a.push(2000)).toBeNull();
    expect(run(a, 60, 6)).toEqual([]);
    expect(a.scale).toBe(1);
  });
});
