import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { ShotSolver, spinFor } from '../src/ai/ShotSolver';
import { Predictor } from '../src/ai/Predictor';
import { AIEngine } from '../src/ai/AIEngine';
import { PlayerModel } from '../src/ai/PlayerModel';
import { StrokeTrajectory, readyPose } from '../src/ai/StrokeAnimator';
import { PhysicsEngine } from '../src/physics/PhysicsEngine';

describe('IA: mira, saque, previsão e golpe', () => {
  it('o solver acerta o alvo com topspin passando a rede com folga', () => {
    const solver = new ShotSolver();
    const target = new THREE.Vector3(0.4, 0.76, 1.0);
    const sol = solver.solve({ from: new THREE.Vector3(0, 1.0, -1.8), target, spin: spinFor('topspin', 1), speed: 10, netClearance: 0.025 });
    expect(sol).not.toBeNull();
    expect(sol!.error).toBeLessThan(0.08);
    expect(sol!.netMargin).toBeGreaterThanOrEqual(0.025);
  });

  it('o solver compensa o desvio do sidespin', () => {
    const solver = new ShotSolver();
    const target = new THREE.Vector3(-0.3, 0.76, 0.9);
    const sol = solver.solve({ from: new THREE.Vector3(0.2, 1.0, -1.9), target, spin: spinFor('sidespin', 1), speed: 8.5 });
    expect(sol).not.toBeNull();
    expect(Math.abs(sol!.landing.x - target.x)).toBeLessThan(0.08);
  });

  it('o saque da IA é legal: lança >= 16 cm, quica do lado dela e depois do jogador', () => {
    const ai = new AIEngine('avancado', new PlayerModel(), 42);
    const { toss, plan } = ai.planServe(0);
    // Altura do lançamento: v^2 / 2g
    expect((toss.v.y * toss.v.y) / (2 * 9.81)).toBeGreaterThan(0.16);
    expect(toss.p.z).toBeLessThan(-1.37);
    const pred = new Predictor().run({ p: plan.contact, v: plan.outVelocity, w: plan.outSpin }, 2, 2);
    const tables = pred.events.filter((e) => e.type === 'table');
    expect(tables[0]).toMatchObject({ side: 'far' });
    expect(tables[1]).toMatchObject({ side: 'near' });
  });

  it('a trajetória da raquete passa pelo ponto de contato no instante do golpe', () => {
    const contact = new THREE.Vector3(-0.4, 1.0, -1.8);
    const tr = new StrokeTrajectory(
      { kind: 'topspin', side: 'forehand', tStart: 0.5, tContact: 1.0, tEnd: 1.5, contact, outVelocity: new THREE.Vector3(0.5, 2, 10) },
      readyPose(0, -2.15),
      0.3,
      0,
      -2.15,
    );
    expect(tr.centerAt(1.0).distanceTo(contact)).toBeLessThan(1e-6);
    const v = tr.velocityAt(1.0);
    // Golpe vai para a frente (+Z) e para cima (topspin) no contato.
    expect(v.z).toBeGreaterThan(0.5);
    expect(v.y).toBeGreaterThan(0);
    // Face vermelha (forehand) virada para o alvo.
    expect(tr.poseAt(1.0).normal.z).toBeGreaterThan(0.5);
  });

  it('a IA acompanha a bola, chega e devolve com toque validado na lâmina', () => {
    const ai = new AIEngine('profissional', new PlayerModel(), 9);
    const phys = new PhysicsEngine();
    // Bola do jogador: sai de z = 1.6 em direção ao lado da IA.
    phys.reset(new THREE.Vector3(0.3, 1.0, 1.6), new THREE.Vector3(-0.4, 1.4, -7.5), spinFor('topspin', -1, 0.7));
    ai.onOpponentHit(phys.cloneBall(), 0, false);
    let hit = null;
    for (let i = 0; i < 240 * 1.6 && !hit; i++) {
      hit = ai.update(1 / 240, phys.time, phys.ball);
      if (!hit) phys.step(1 / 240);
    }
    expect(hit).not.toBeNull();
    expect(hit!.offCenter).toBeLessThan(0.095);
    expect(hit!.velocity.z).toBeGreaterThan(2);
  });

  it('a IA aprende: zona onde o jogador erra fica mais provável', () => {
    const pm = new PlayerModel();
    for (let i = 0; i < 12; i++) pm.recordPlayerResponse('bh-longa', 'topspin', true);
    for (let i = 0; i < 12; i++) pm.recordPlayerResponse('fh-curta', 'topspin', false);
    expect(pm.errorRate('zones', 'bh-longa')).toBeGreaterThan(pm.errorRate('zones', 'fh-curta'));
    const ai = new AIEngine('avancado', pm, 1);
    const counts: Record<string, number> = {};
    for (let i = 0; i < 400; i++) {
      const z = (ai as unknown as { chooseZone: () => string }).chooseZone();
      counts[z] = (counts[z] ?? 0) + 1;
    }
    expect(counts['bh-longa']).toBeGreaterThan(counts['fh-curta'] ?? 0);
  });
});
