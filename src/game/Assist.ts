import * as THREE from 'three';
import { GEOM, type BallState } from '../physics/PhysicsEngine';
import type { Predictor } from '../ai/Predictor';
import type { ShotSolver } from '../ai/ShotSolver';
import type { Player } from './Referee';

/** Quadra útil de cada lado (margem de 10 cm das linhas). */
export function courtBounds(side: Player) {
  const s = side === 'near' ? 1 : -1;
  const zNear = 0.28 * s;
  const zFar = (GEOM.HALF_L - 0.12) * s;
  return { xMax: GEOM.HALF_W - 0.1, zMin: Math.min(zNear, zFar), zMax: Math.max(zNear, zFar) };
}

/**
 * Saque genérico: procura a velocidade que faz o primeiro quique cair do lado
 * de quem saca e o segundo perto de `target2`, do outro lado.
 */
export function solveServe(
  from: THREE.Vector3,
  target2: THREE.Vector3,
  spin: THREE.Vector3,
  predictor: Predictor,
  solver: ShotSolver,
): THREE.Vector3 | null {
  const own: Player = from.z >= 0 ? 'near' : 'far';
  const s = own === 'near' ? 1 : -1;
  let best: { v: THREE.Vector3; err: number } | null = null;
  for (const z1 of [0.95, 0.75, 0.55, 0.4]) {
    for (const speed of [4.2, 5.2, 6.4, 7.6]) {
      const b1 = new THREE.Vector3(from.x + (target2.x - from.x) * 0.3, GEOM.TOP, z1 * s);
      const sol = solver.solve({ from, target: b1, spin, speed, netClearance: -10 });
      if (!sol) continue;
      const pred = predictor.run({ p: from, v: sol.velocity, w: spin }, 2, 2, 2);
      if (pred.events.some((e) => e.type === 'net')) continue;
      const tables = pred.events.filter((e) => e.type === 'table');
      if (tables.length < 2) continue;
      const a = tables[0], b = tables[1];
      if (a.type !== 'table' || b.type !== 'table' || a.side !== own || b.side === own) continue;
      const err = Math.hypot(b.point.x - target2.x, b.point.z - target2.z);
      if (!best || err < best.err) best = { v: sol.velocity, err };
    }
  }
  return best ? best.v : null;
}

/**
 * Assistência de contato (opcional e sempre informada na tela e no relatório):
 * depois de um toque real da raquete, aproxima a velocidade de saída da
 * devolução "pretendida" (mesma direção e força, corrigida para cair na mesa).
 * `amount` 0 = física pura; 1 = devolução ideal.
 */
export function assistReturn(
  ball: BallState,
  hitter: Player,
  amount: number,
  serve: boolean,
  predictor: Predictor,
  solver: ShotSolver,
): THREE.Vector3 | null {
  if (amount <= 0) return null;
  const target = hitter === 'near' ? 'far' : 'near';
  const b = courtBounds(target);
  const pred = predictor.run(ball, 2.0, serve ? 2 : 1, 2);
  const tables = pred.events.filter((e) => e.type === 'table');
  let aim: THREE.Vector3;
  const landing = serve ? tables[1] : tables[0];
  if (landing && landing.type === 'table') aim = landing.point.clone();
  else {
    // Sem quique na mesa: usa o rumo da bola para achar a intenção.
    const dir = new THREE.Vector3(ball.v.x, 0, ball.v.z);
    const sz = target === 'far' ? -1 : 1;
    if (dir.z * sz <= 0.1) dir.set(0, 0, sz);
    dir.normalize();
    const dist = Math.abs((sz * (GEOM.HALF_L * 0.7)) - ball.p.z) / Math.max(0.2, Math.abs(dir.z));
    aim = ball.p.clone().addScaledVector(dir, dist);
  }
  aim.x = THREE.MathUtils.clamp(aim.x, -b.xMax, b.xMax);
  aim.z = THREE.MathUtils.clamp(aim.z, b.zMin, b.zMax);
  aim.y = GEOM.TOP;
  let ideal: THREE.Vector3 | null;
  if (serve) ideal = solveServe(ball.p, aim, ball.w, predictor, solver);
  else {
    const speed = THREE.MathUtils.clamp(ball.v.length(), 3.5, 15);
    ideal = solver.solve({ from: ball.p, target: aim, spin: ball.w, speed, netClearance: 0.03 })?.velocity ?? null;
  }
  if (!ideal) return null;
  return ball.v.clone().lerp(ideal, THREE.MathUtils.clamp(amount, 0, 1));
}
