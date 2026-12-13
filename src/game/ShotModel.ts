import * as THREE from 'three';
import { spinFor, type ShotSolver } from '../ai/ShotSolver';
import type { SpinKind } from '../ai/PlayerModel';
import type { Predictor } from '../ai/Predictor';
import { solveServe } from './Assist';

/**
 * Golpe "guiado": o jogador decide onde a raquete encontra a bola e como ela
 * se move (para cima, para baixo, para o lado, rápido ou parada); a direção
 * de saída é resolvida para cair na mesa. É o modelo do modo mouse, usado
 * também pela câmera no modo 2D (aí a raquete e o movimento são os medidos
 * da raquete de verdade). Sempre informado como "direção assistida".
 */

export const BASE_SPEED: Record<SpinKind, number> = { block: 5.5, flat: 8, topspin: 10, backspin: 6.5, sidespin: 8.5, smash: 14 };

/** Tipo e força do golpe pelo movimento da raquete (m/s, no plano de lado e altura). */
export function strokeFromMotion(vx: number, vy: number, ballY: number): { kind: SpinKind; power: number } {
  const speed = Math.hypot(vx, vy);
  let kind: SpinKind = 'flat';
  if (vy > 2.5 && ballY > 1.02) kind = 'smash';
  else if (vy > 0.9 && vy >= Math.abs(vx) * 0.7) kind = 'topspin';
  else if (vy < -0.8 && -vy >= Math.abs(vx) * 0.7) kind = 'backspin';
  else if (Math.abs(vx) > 1.4) kind = 'sidespin';
  else if (speed < 0.4) kind = 'block';
  return { kind, power: THREE.MathUtils.clamp(0.85 + speed * 0.08, 0.85, 1.25) };
}

/**
 * Devolução: raquete à direita da bola manda a bola para a esquerda (face
 * angulada), o movimento lateral também puxa, e golpe mais rápido vai mais
 * fundo. `gauss` dá o erro natural do golpe; `errScale` multiplica esse erro.
 */
export function returnShot(opts: {
  at: THREE.Vector3;
  paddleX: number;
  velX: number;
  kind: SpinKind;
  power: number;
  gauss: () => number;
  solver: ShotSolver;
  errScale?: number;
}): { velocity: THREE.Vector3; spin: THREE.Vector3 } {
  const { at, kind } = opts;
  const speed = BASE_SPEED[kind] * opts.power;
  const tx = THREE.MathUtils.clamp(-(opts.paddleX - at.x) * 3.2 + opts.velX * 0.12 + at.x * 0.25, -0.62, 0.62);
  const depth = THREE.MathUtils.clamp((speed - 5) / 9, 0, 1);
  const target = new THREE.Vector3(tx, 0.76, -(0.42 + depth * 0.78));
  const err = (0.035 + (speed / 14) * 0.1) * (opts.errScale ?? 1);
  target.x += opts.gauss() * err;
  target.z += opts.gauss() * err;
  const dir = Math.sign(opts.velX) || 1;
  const spin = spinFor(kind, -1, 0.95);
  if (kind === 'sidespin') spin.y *= dir;
  const sol = opts.solver.solve({ from: at, target, spin, speed, netClearance: kind === 'smash' ? 0.02 : 0.04 });
  return { velocity: sol ? sol.velocity : new THREE.Vector3(0, 0.6, -speed * 0.8), spin };
}

/** Saque: quica do seu lado e depois do outro; rápido = longo, devagar = curto. */
export function serveShot(opts: {
  ball: THREE.Vector3;
  paddleX: number;
  velX: number;
  speed2d: number;
  kind: SpinKind;
  gauss: () => number;
  predictor: Predictor;
  solver: ShotSolver;
  errScale?: number;
}): { velocity: THREE.Vector3; spin: THREE.Vector3; kind: SpinKind } | null {
  const serveKind: SpinKind = opts.kind === 'smash' ? 'topspin' : opts.kind === 'block' ? 'flat' : opts.kind;
  const long = opts.speed2d > 1.6;
  const e = 0.05 * (opts.errScale ?? 1);
  const target2 = new THREE.Vector3(THREE.MathUtils.clamp(opts.paddleX * 0.7, -0.55, 0.55), 0.76, long ? -1.12 : -0.52);
  target2.x += opts.gauss() * e;
  target2.z += opts.gauss() * e;
  const spin = spinFor(serveKind, -1, 0.8);
  if (serveKind === 'sidespin') spin.y *= Math.sign(opts.velX) || 1;
  const v = solveServe(opts.ball.clone(), target2, spin, opts.predictor, opts.solver);
  return v ? { velocity: v, spin, kind: serveKind } : null;
}
