import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { Referee } from '../src/game/Referee';
import { MatchScore } from '../src/game/MatchScore';
import type { PhysicsEvent } from '../src/physics/PhysicsEngine';

const ball = { p: new THREE.Vector3(), v: new THREE.Vector3(), w: new THREE.Vector3() };
const V = new THREE.Vector3();
const hit = (paddle: 'near' | 'far'): PhysicsEvent => ({ type: 'paddle', paddle, point: V, relSpeed: 5, face: 'red', time: 0 });
const table = (side: 'near' | 'far'): PhysicsEvent => ({ type: 'table', side, point: V, speed: 3, time: 0 });
const net: PhysicsEvent = { type: 'net', point: V, cord: true, speed: 1, time: 0 };
const floor: PhysicsEvent = { type: 'floor', point: V, speed: 2, time: 0 };

function play(events: PhysicsEvent[], server: 'near' | 'far' = 'near', landing: 'near' | 'far' | 'out' = 'far') {
  const r = new Referee(() => landing);
  r.startRally(server);
  for (const e of events) {
    const out = r.onEvent(e, ball);
    if (out) return out;
  }
  return null;
}

describe('Juiz (regras ITTF)', () => {
  it('saque válido e rally até dois quiques', () => {
    const out = play([hit('near'), table('near'), table('far'), hit('far'), table('near'), table('near')]);
    expect(out).toEqual({ kind: 'point', winner: 'far', reason: 'Dois quiques sem devolução' });
  });
  it('saque que não quica do próprio lado é falta', () => {
    expect(play([hit('near'), table('far')])).toMatchObject({ winner: 'far' });
  });
  it('saque que toca a rede e cai certo é let', () => {
    expect(play([hit('near'), table('near'), net, table('far')])).toMatchObject({ kind: 'let' });
  });
  it('saque que toca a rede e cai fora é ponto do recebedor', () => {
    expect(play([hit('near'), table('near'), net, floor])).toMatchObject({ kind: 'point', winner: 'far' });
  });
  it('lançamento sem acertar a bola é ponto do recebedor', () => {
    expect(play([table('near')])).toMatchObject({ winner: 'far' });
  });
  it('bola que quica do próprio lado no rally perde o ponto', () => {
    expect(play([hit('near'), table('near'), table('far'), hit('far'), table('far')])).toMatchObject({ winner: 'near' });
  });
  it('bola fora sem quicar do outro lado perde o ponto', () => {
    expect(play([hit('near'), table('near'), table('far'), hit('far'), floor])).toMatchObject({ winner: 'near', reason: 'Bola fora' });
  });
  it('adversário que não devolve perde o ponto', () => {
    expect(play([hit('near'), table('near'), table('far'), floor])).toMatchObject({ winner: 'near' });
  });
  it('dois toques seguidos perdem o ponto', () => {
    expect(play([hit('near'), table('near'), table('far'), hit('far'), hit('far')])).toMatchObject({ winner: 'near' });
  });
  it('voleio sobre a mesa é obstrução', () => {
    expect(play([hit('near'), table('near'), table('far'), hit('far'), hit('near')], 'near', 'near')).toMatchObject({ winner: 'far' });
  });
  it('voleio de bola que ia para fora dá o ponto a quem tocou', () => {
    expect(play([hit('near'), table('near'), table('far'), hit('far'), hit('near')], 'near', 'out')).toMatchObject({ winner: 'near' });
  });
});

describe('Placar', () => {
  it('game de 11 com 2 de vantagem e saque a cada 2 pontos', () => {
    const s = new MatchScore({ bestOf: 3, pointsPerGame: 11, firstServer: 'near' });
    const servers: string[] = [];
    for (let i = 0; i < 6; i++) {
      servers.push(s.server);
      s.award(i % 2 === 0 ? 'near' : 'far');
    }
    expect(servers).toEqual(['near', 'near', 'far', 'far', 'near', 'near']);
  });
  it('no 10 a 10 o saque troca a cada ponto e precisa de 2 de vantagem', () => {
    const s = new MatchScore({ bestOf: 3, pointsPerGame: 11, firstServer: 'near' });
    for (let i = 0; i < 10; i++) {
      s.award('near');
      s.award('far');
    }
    const a = s.server;
    expect(s.award('near')).toBe('point');
    expect(s.server).not.toBe(a);
    expect(s.award('far')).toBe('point');
    s.award('near');
    expect(s.award('near')).toBe('game');
    expect(s.games.near).toBe(1);
    expect(s.history[0]).toEqual({ game: 1, near: 13, far: 11 });
  });
  it('quem recebeu primeiro saca primeiro no game seguinte; melhor de 3 termina em 2 games', () => {
    const s = new MatchScore({ bestOf: 3, pointsPerGame: 11, firstServer: 'near' });
    for (let i = 0; i < 11; i++) s.award('far');
    expect(s.server).toBe('far');
    let r = '';
    for (let i = 0; i < 11; i++) r = s.award('far');
    expect(r).toBe('match');
    expect(s.winner).toBe('far');
  });
});
