import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { GameEngine } from '../src/game/GameEngine';
import { MouseDriver } from '../src/game/drivers/MouseDriver';
import { AIDriver } from '../src/game/drivers/AIDriver';
import { AIEngine } from '../src/ai/AIEngine';
import { PlayerModel } from '../src/ai/PlayerModel';
import { FIXED_DT } from '../src/core/constants';

/** "Jogador" que leva o mouse até onde a bola vai cruzar o plano de contato. */
function playWithMouse(seed: number, points: number, swing: (t: number) => THREE.Vector2) {
  const ai = new AIEngine('intermediario', new PlayerModel(), seed);
  const far = new AIDriver(ai, 'far');
  const game = new GameEngine({ near: far, far }, { mode: 'match', bestOf: 7, pointsPerGame: 11, firstServer: 'far' });
  const mouse = new MouseDriver(game.predictor, game.solver, 'destro', seed);
  game.drivers.near = mouse;
  const st = { target: null as THREE.Vector3 | null };
  let mouseHits = 0;
  let mouseIn = 0;
  let awaiting = false;
  game.bus.on('game:hit', (h) => {
    if (h.side === 'near') {
      mouseHits++;
      awaiting = true;
      st.target = null;
      return;
    }
    awaiting = false;
    // Onde a bola vai cruzar o plano de contato depois de quicar do nosso lado.
    const pred = game.predictor.run(game.physics.cloneBall(), 2.4, h.serve ? 3 : 2, 1);
    const plane = mouse.contactPlaneZ;
    const bounce = pred.events.find((e) => e.type === 'table' && e.side === 'near');
    const after = pred.samples.filter((s) => !bounce || s.t > bounce.time);
    const cross = after.find((s) => s.p.z >= plane);
    st.target = cross ? cross.p.clone() : null;
  });
  game.bus.on('game:bounce', (b) => {
    if (awaiting && b.side === 'far') {
      mouseIn++;
      awaiting = false;
    }
  });
  game.start();
  // Movimento do mouse em m/s no plano (define o tipo de golpe).
  let prev = new THREE.Vector2();
  while (game.pointsPlayed < points && game.time < 400) {
    const t = game.time;
    if (game.state === 'serve-wait' && game.server === 'near') {
      const hold = mouse.holdPosition();
      mouse.setAim(hold.x + 0.14, 1.02);
      if (t % 1 < FIXED_DT * 2) mouse.requestToss();
    } else if (st.target) {
      const s = swing(t);
      const aim = new THREE.Vector2(st.target.x + s.x, st.target.y + s.y);
      mouse.setAim(aim.x, aim.y);
      prev = aim;
    } else mouse.setAim(prev.x, prev.y);
    game.step(FIXED_DT);
  }
  return { mouseHits, mouseIn, points: game.pointsPlayed };
}

describe('MouseDriver', () => {
  it('devolve bolas quando o mouse está na bola e a maioria cai na mesa', () => {
    // Mouse subindo de leve (topspin) perto do contato.
    const r = playWithMouse(3, 10, (t) => new THREE.Vector2(0.02, Math.sin(t * 30) * 0.03));
    expect(r.mouseHits).toBeGreaterThan(8);
    expect(r.mouseIn / r.mouseHits).toBeGreaterThan(0.6);
  });

  it('o tipo de golpe vem do movimento: parado vira bloqueio, subindo vira topspin', () => {
    const game = new GameEngine(
      { near: new AIDriver(new AIEngine('iniciante', new PlayerModel(), 1), 'near'), far: new AIDriver(new AIEngine('iniciante', new PlayerModel(), 2), 'far') },
      { mode: 'match', bestOf: 1, pointsPerGame: 11, firstServer: 'far' },
    );
    const mouse = new MouseDriver(game.predictor, game.solver, 'destro', 5);
    const kinds: string[] = [];
    let base = 0;
    for (const vy of [0, 1.6, -1.4]) {
      base += 10;
      // Prepara uma bola chegando no plano de contato.
      const ball = { p: new THREE.Vector3(0.2, 1.0, 0.6), v: new THREE.Vector3(0, -0.2, 5), w: new THREE.Vector3() };
      mouse.onPointStart('far', 0);
      mouse.onOpponentHit({ p: new THREE.Vector3(0, 1, -1.5), v: new THREE.Vector3(0, 1, 6), w: new THREE.Vector3() });
      const body = game.bodies.near;
      // A raquete passa pela altura da bola no instante do contato (~0,15 s depois).
      let y = 0.97 - vy * 0.15 + 0.01;
      for (let i = 0; i < 60; i++) {
        mouse.setAim(0.2, y - vy * (60 - i) * 0);
        mouse.step(body, { ball: { p: new THREE.Vector3(0.2, 1.0, 0.5), v: new THREE.Vector3(0, 0, 5), w: new THREE.Vector3() }, ballInPlay: true, state: 'rally', serving: false, receiving: true, time: base + i * FIXED_DT, opponentHitTime: 0, opponentHitWasServe: false }, FIXED_DT);
      }
      let hitKind: string | null = null;
      const p = ball.p.clone();
      for (let i = 0; i < 80 && !hitKind; i++) {
        y += vy * FIXED_DT;
        mouse.setAim(0.2, y);
        p.addScaledVector(ball.v, FIXED_DT);
        const hit = mouse.step(body, { ball: { p: p.clone(), v: ball.v.clone(), w: new THREE.Vector3() }, ballInPlay: true, state: 'rally', serving: false, receiving: true, time: base + 1 + i * FIXED_DT, opponentHitTime: 0, opponentHitWasServe: false }, FIXED_DT);
        if (hit) hitKind = hit.kind;
      }
      kinds.push(hitKind ?? 'nenhum');
    }
    expect(kinds[0]).toBe('block');
    expect(kinds[1]).toBe('topspin');
    expect(kinds[2]).toBe('backspin');
  });
});
