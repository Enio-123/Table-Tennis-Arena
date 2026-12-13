import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GameEngine, IdleDriver } from '../src/game/GameEngine';
import { AIDriver } from '../src/game/drivers/AIDriver';
import { AIEngine } from '../src/ai/AIEngine';
import { PlayerModel } from '../src/ai/PlayerModel';
import { FIXED_DT } from '../src/core/constants';

function aiVsAi(seed: number, d: 'iniciante' | 'intermediario' | 'avancado' | 'profissional' = 'avancado') {
  const near = new AIDriver(new AIEngine(d, new PlayerModel(), seed), 'near');
  const far = new AIDriver(new AIEngine(d, new PlayerModel(), seed + 1), 'far');
  const g = new GameEngine({ near, far }, { mode: 'match', bestOf: 1, pointsPerGame: 11, firstServer: 'near' });
  return g;
}

describe('Motor do jogo (IA contra IA, sem desenho)', () => {
  it('joga um game inteiro com saques válidos, rallies e placar oficial', () => {
    const g = aiVsAi(7);
    const reasons: string[] = [];
    const rallies: number[] = [];
    let hits = 0;
    let serves = 0;
    g.bus.on('game:point', (p) => {
      reasons.push(p.reason);
      rallies.push(p.rallyHits);
    });
    g.bus.on('game:hit', (h) => {
      hits++;
      if (h.serve) serves++;
    });
    let ended = false;
    g.bus.on('game:match', () => (ended = true));
    g.start();
    for (let i = 0; i < 240 * 60 * 12 && !ended; i++) g.step(FIXED_DT);
    expect(ended).toBe(true);
    const s = g.score;
    expect(Math.max(s.history[0].near, s.history[0].far)).toBeGreaterThanOrEqual(11);
    expect(serves).toBeGreaterThan(5);
    const avg = rallies.reduce((a, b) => a + b, 0) / rallies.length;
    // IA avançada contra IA avançada troca bolas (média de toques por ponto acima de 3).
    expect(avg).toBeGreaterThan(3);
    // Saques da IA são quase sempre válidos.
    const serveFaults = reasons.filter((r) => /Saque/.test(r)).length;
    expect(serveFaults / reasons.length).toBeLessThan(0.2);
  }, 60000);

  it('iniciante erra mais que profissional', () => {
    const errs = (d: 'iniciante' | 'profissional') => {
      const g = aiVsAi(11, d);
      let points = 0, hits = 0;
      g.bus.on('game:point', () => points++);
      g.bus.on('game:hit', () => hits++);
      g.start();
      for (let i = 0; i < 240 * 60 * 6; i++) g.step(FIXED_DT);
      return hits / Math.max(1, points);
    };
    expect(errs('profissional')).toBeGreaterThan(errs('iniciante'));
  }, 60000);

  it('treino de saque: lado far parado, saques do jogador contados', () => {
    const near = new AIDriver(new AIEngine('profissional', new PlayerModel(), 3), 'near');
    const g = new GameEngine({ near, far: new IdleDriver() }, { mode: 'serve-practice', bestOf: 1, pointsPerGame: 11, firstServer: 'near' });
    let last = { total: 0, inTable: 0 };
    g.bus.on('game:training', (t) => (last = t));
    g.start();
    for (let i = 0; i < 240 * 30; i++) g.step(FIXED_DT);
    expect(last.total).toBeGreaterThan(5);
    expect(last.inTable / last.total).toBeGreaterThan(0.6);
  }, 60000);

  it('máquina de bolas lança bolas que quicam do lado do jogador', () => {
    const g = new GameEngine({ near: new IdleDriver('near'), far: new IdleDriver() }, { mode: 'machine', bestOf: 1, pointsPerGame: 11, firstServer: 'far', machine: { spin: 'aleatorio', speed: 'media', placement: 'aleatorio' } });
    const bounces: string[] = [];
    g.bus.on('game:bounce', (b) => bounces.push(b.side));
    g.start();
    for (let i = 0; i < 240 * 12; i++) g.step(FIXED_DT);
    expect(bounces.filter((b) => b === 'near').length).toBeGreaterThan(3);
    expect(g.training.total).toBeGreaterThan(3);
  }, 60000);

  it('bola batida na subida no saque é falta', () => {
    const near = new AIDriver(new AIEngine('profissional', new PlayerModel(), 5), 'near');
    const g = new GameEngine({ near, far: new IdleDriver() }, { mode: 'match', bestOf: 1, pointsPerGame: 11, firstServer: 'near' });
    g.start();
    // Lança e bate imediatamente (bola subindo).
    let reason = '';
    g.bus.on('game:point', (p) => (reason = p.reason));
    (near as unknown as { takeTossRequest: () => THREE.Vector3 }).takeTossRequest = () => new THREE.Vector3(0, 2.6, 0);
    near.step = (body, ctx) => {
      body.enabled = false;
      if (ctx.serving && ctx.ball.v.y > 1) return { velocity: new THREE.Vector3(0, -1, -5), spin: new THREE.Vector3(), point: ctx.ball.p.clone(), face: 'red', kind: 'serve', spinKind: 'flat', offCenter: 0 };
      return null;
    };
    for (let i = 0; i < 240 * 2; i++) g.step(FIXED_DT);
    expect(reason).toMatch(/descida/);
  });
});
