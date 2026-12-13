import { describe, expect, it } from 'vitest';
import * as THREE from 'three';
import { PhysicsEngine, createPaddleBody } from '../src/physics/PhysicsEngine';
import { BALL_RADIUS } from '../src/physics/params';
import { TABLE } from '../src/core/constants';

const DT = 1 / 240;
const TOP = TABLE.height;

function runUntil(e: PhysicsEngine, pred: (e: PhysicsEngine) => boolean, maxT = 5) {
  const evs: typeof e.events = [];
  for (let t = 0; t < maxT; t += DT) {
    e.step(DT);
    evs.push(...e.events.map((x) => ({ ...x })));
    if (pred(e)) break;
  }
  return evs;
}

describe('Física da bola', () => {
  it('bola solta de 30 cm sobe entre 23 e 25 cm (regra ITTF 2.1.3)', () => {
    const e = new PhysicsEngine();
    e.reset(new THREE.Vector3(0, TOP + 0.3 + BALL_RADIUS, 0.6));
    let bounced = false;
    let peak = 0;
    for (let t = 0; t < 2; t += DT) {
      e.step(DT);
      if (e.events.some((x) => x.type === 'table')) bounced = true;
      if (bounced) {
        peak = Math.max(peak, e.ball.p.y - BALL_RADIUS - TOP);
        if (e.ball.v.y < 0 && peak > 0.05) break;
      }
    }
    expect(peak).toBeGreaterThan(0.23);
    expect(peak).toBeLessThan(0.25);
  });

  it('velocidade terminal perto de 8,8 m/s (arrasto realista)', () => {
    const e = new PhysicsEngine();
    const s = { p: new THREE.Vector3(0, 100, 0), v: new THREE.Vector3(), w: new THREE.Vector3() };
    for (let t = 0; t < 10; t += DT) e.integrate(s, DT);
    expect(-s.v.y).toBeGreaterThan(8.3);
    expect(-s.v.y).toBeLessThan(9.3);
  });

  function landingZ(spinX: number) {
    const e = new PhysicsEngine();
    // Bola saindo da ponta do jogador em direção ao lado adversário.
    e.reset(new THREE.Vector3(0, TOP + 0.25, 1.3), new THREE.Vector3(0, 1.2, -7), new THREE.Vector3(spinX, 0, 0));
    const evs = runUntil(e, (x) => x.events.some((ev) => ev.type === 'table' || ev.type === 'floor'));
    const first = evs.find((ev) => ev.type === 'table' || ev.type === 'floor')!;
    return first.point.z;
  }

  it('topspin cai antes e backspin flutua mais longe (efeito Magnus)', () => {
    const none = landingZ(0);
    // Bola indo para -Z: topspin = rotação em torno de -X (frente da bola desce).
    const top = landingZ(-250);
    const back = landingZ(250);
    expect(top).toBeGreaterThan(none + 0.1);
    expect(back).toBeLessThan(none - 0.1);
  });

  it('sidespin faz a bola curvar para o lado previsto por w x v', () => {
    const e = new PhysicsEngine();
    e.reset(new THREE.Vector3(0, TOP + 0.3, 1.3), new THREE.Vector3(0, 1, -7), new THREE.Vector3(0, 300, 0));
    runUntil(e, (x) => x.ball.p.z < 0);
    // w = +Y, v = -Z  =>  w x v = -X
    expect(e.ball.p.x).toBeLessThan(-0.05);
  });

  it('topspin acelera para frente no quique; backspin freia', () => {
    const run = (wx: number) => {
      const e = new PhysicsEngine();
      e.reset(new THREE.Vector3(0, TOP + 0.1, -0.3), new THREE.Vector3(0, -4, -4), new THREE.Vector3(wx, 0, 0));
      runUntil(e, (x) => x.events.some((ev) => ev.type === 'table'));
      return -e.ball.v.z;
    };
    const none = run(0), top = run(-300), back = run(300);
    expect(top).toBeGreaterThan(none);
    expect(back).toBeLessThan(none);
  });

  it('bola que bate no corpo da rede volta e cai do mesmo lado', () => {
    const e = new PhysicsEngine();
    e.reset(new THREE.Vector3(0, TOP + 0.08, 0.5), new THREE.Vector3(0, 0, -5));
    const evs = runUntil(e, (x) => x.events.some((ev) => ev.type === 'floor'), 3);
    expect(evs.some((ev) => ev.type === 'net')).toBe(true);
    const lands = evs.filter((ev) => ev.type === 'table');
    for (const l of lands) expect(l.type === 'table' && l.side).toBe('near');
  });

  it('bola que passa por cima da rede não toca nela', () => {
    const e = new PhysicsEngine();
    e.reset(new THREE.Vector3(0, TOP + 0.3, 1.2), new THREE.Vector3(0, 0.5, -6));
    const evs = runUntil(e, (x) => x.events.some((ev) => ev.type === 'table'));
    expect(evs.some((ev) => ev.type === 'net')).toBe(false);
    expect(evs.find((ev) => ev.type === 'table')!.type === 'table' && (evs.find((ev) => ev.type === 'table') as { side: string }).side).toBe('far');
  });
});

describe('Contato com a raquete', () => {
  function setup(opts: Partial<ReturnType<typeof createPaddleBody>> = {}) {
    const e = new PhysicsEngine();
    const pd = Object.assign(createPaddleBody('near'), opts);
    pd.center0.set(0, 1.0, 1.6);
    pd.center1.copy(pd.center0);
    // Face vermelha virada para a rede (-Z).
    pd.normal0.set(0, 0, -1);
    pd.normal1.set(0, 0, -1);
    e.paddles.push(pd);
    e.reset(new THREE.Vector3(0, 1.0, 1.2), new THREE.Vector3(0, 0, 5));
    return { e, pd };
  }

  it('raquete parada devolve a bola com perda de energia', () => {
    const { e } = setup();
    const evs = runUntil(e, (x) => x.events.some((ev) => ev.type === 'paddle'), 1);
    expect(evs.some((ev) => ev.type === 'paddle')).toBe(true);
    expect(e.ball.v.z).toBeLessThan(0);
    expect(-e.ball.v.z).toBeGreaterThan(3);
    expect(-e.ball.v.z).toBeLessThan(5);
  });

  it('raquete em movimento acelera a bola', () => {
    const { e, pd } = setup();
    pd.velocity.set(0, 0, -6);
    runUntil(e, (x) => x.events.some((ev) => ev.type === 'paddle'), 1);
    expect(-e.ball.v.z).toBeGreaterThan(8);
  });

  it('raspar a bola para cima gera topspin', () => {
    const { e, pd } = setup();
    pd.velocity.set(0, 5, -2);
    runUntil(e, (x) => x.events.some((ev) => ev.type === 'paddle'), 1);
    // Bola indo para -Z com topspin => w.x negativo.
    expect(e.ball.w.x).toBeLessThan(-50);
  });

  it('não bate com rastreamento de baixa confiança', () => {
    const { e } = setup({ confidence: 0.2 });
    const evs = runUntil(e, (x) => x.ball.p.z > 2, 1);
    expect(evs.some((ev) => ev.type === 'paddle')).toBe(false);
  });

  it('não bate com amostra de rastreamento velha', () => {
    const { e } = setup({ sampleAge: 0.3 });
    const evs = runUntil(e, (x) => x.ball.p.z > 2, 1);
    expect(evs.some((ev) => ev.type === 'paddle')).toBe(false);
  });

  it('não bate se a bola passa fora da lâmina', () => {
    const { e } = setup();
    e.reset(new THREE.Vector3(0.2, 1.0, 1.2), new THREE.Vector3(0, 0, 5));
    const evs = runUntil(e, (x) => x.ball.p.z > 2, 1);
    expect(evs.some((ev) => ev.type === 'paddle')).toBe(false);
  });

  it('raquete rápida não atravessa a bola (varredura contínua)', () => {
    const { e, pd } = setup();
    e.reset(new THREE.Vector3(0, 1.0, 1.5), new THREE.Vector3(0, 0, 0.5));
    // A raquete pula 12 cm dentro de um único passo, de trás da bola para a frente.
    pd.center0.set(0, 1.0, 1.58);
    pd.center1.set(0, 1.0, 1.46);
    pd.velocity.set(0, 0, -28.8);
    e.step(DT);
    expect(e.events.some((ev) => ev.type === 'paddle')).toBe(true);
    expect(e.ball.v.z).toBeLessThan(-10);
  });
});

describe('Passo fixo', () => {
  it('a trajetória não depende do tamanho do passo (240 Hz x 960 Hz)', () => {
    // 0,6 s com um quique na mesa no meio do caminho; mesmo tempo total, passos diferentes.
    const run = (hz: number) => {
      const e = new PhysicsEngine();
      e.reset(new THREE.Vector3(0.1, TOP + 0.3, 1.3), new THREE.Vector3(0.3, 0.5, -6.5), new THREE.Vector3(-150, 40, 0));
      let bounced = false;
      for (let i = 0; i < Math.round(0.6 * hz); i++) {
        e.step(1 / hz);
        if (e.events.some((x) => x.type === 'table')) bounced = true;
      }
      return { p: e.ball.p.clone(), bounced };
    };
    const a = run(240), b = run(960);
    expect(a.bounced && b.bounced).toBe(true);
    expect(a.p.distanceTo(b.p)).toBeLessThan(0.01);
  });
});
