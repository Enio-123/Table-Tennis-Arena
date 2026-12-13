import * as THREE from 'three';
import { PhysicsEngine, GEOM } from '../physics/PhysicsEngine';
import { DEFAULT_PARAMS, type PhysicsParams } from '../physics/params';

export interface ShotRequest {
  from: THREE.Vector3;
  /** Ponto do primeiro quique desejado (y é ignorado). */
  target: THREE.Vector3;
  spin: THREE.Vector3;
  /** Velocidade desejada (m/s); o solver reduz se não houver solução. */
  speed: number;
  /** Folga mínima sobre a rede (m). */
  netClearance?: number;
}

export interface ShotSolution {
  velocity: THREE.Vector3;
  landing: THREE.Vector3;
  error: number;
  netMargin: number;
}

/**
 * Encontra a velocidade de saída que faz a bola (com giro, arrasto e Magnus)
 * quicar no alvo: busca em ângulo de elevação (bisseção na distância) e
 * correção de direção lateral (para o desvio do sidespin), testando
 * velocidades menores quando a desejada não passa a rede ou passa da mesa.
 */
export class ShotSolver {
  private readonly sim: PhysicsEngine;
  constructor(params: PhysicsParams = DEFAULT_PARAMS, private readonly dt = 1 / 180) {
    this.sim = new PhysicsEngine(params);
  }

  /** Simula até o primeiro contato com mesa/chão. Retorna ponto e folga na rede. */
  private fly(from: THREE.Vector3, v: THREE.Vector3, w: THREE.Vector3) {
    const s = this.sim;
    s.paddles.length = 0;
    s.reset(from, v, w);
    let netMargin = Infinity;
    let prevZ = from.z;
    for (let t = 0; t < 2.5; t += this.dt) {
      s.step(this.dt);
      const z = s.ball.p.z;
      if (Math.sign(z) !== Math.sign(prevZ) && prevZ !== 0) {
        netMargin = Math.min(netMargin, s.ball.p.y - 0.02 - GEOM.NET_TOP);
      }
      prevZ = z;
      for (const ev of s.events) {
        if (ev.type === 'net') return { point: ev.point.clone(), netMargin: -1, hitNet: true };
        if (ev.type === 'table' || ev.type === 'floor') return { point: ev.point.clone(), netMargin, hitNet: false };
      }
    }
    return { point: s.ball.p.clone(), netMargin, hitNet: false };
  }

  solve(req: ShotRequest): ShotSolution | null {
    const clearance = req.netClearance ?? 0.02;
    const crossesNet = Math.sign(req.from.z) !== Math.sign(req.target.z);
    let best: ShotSolution | null = null;
    for (let speed = req.speed; speed >= 2.5; speed *= 0.88) {
      let az = Math.atan2(req.target.x - req.from.x, req.target.z - req.from.z);
      let sol: ShotSolution | null = null;
      for (let iter = 0; iter < 3; iter++) {
        sol = this.solveElevation(req, speed, az);
        if (!sol) break;
        // Corrige a direção pelo erro lateral (sidespin desvia a bola).
        const want = new THREE.Vector2(req.target.x - req.from.x, req.target.z - req.from.z);
        const got = new THREE.Vector2(sol.landing.x - req.from.x, sol.landing.z - req.from.z);
        const dAng = Math.atan2(want.x, want.y) - Math.atan2(got.x, got.y);
        if (Math.abs(dAng) < 0.002) break;
        az += dAng;
      }
      if (!sol) continue;
      const ok = sol.error < 0.08 && (!crossesNet || sol.netMargin >= clearance);
      if (ok) return sol;
      if (!best || sol.error < best.error) best = sol;
    }
    return best && best.error < 0.25 ? best : null;
  }

  private solveElevation(req: ShotRequest, speed: number, az: number): ShotSolution | null {
    const dir = (el: number) =>
      new THREE.Vector3(Math.sin(az) * Math.cos(el), Math.sin(el), Math.cos(az) * Math.cos(el)).multiplyScalar(speed);
    const wantDist = Math.hypot(req.target.x - req.from.x, req.target.z - req.from.z);
    const distOf = (el: number) => {
      const f = this.fly(req.from, dir(el), req.spin);
      return { d: Math.hypot(f.point.x - req.from.x, f.point.z - req.from.z), f };
    };
    let lo = -0.6, hi = 0.75;
    let flo = distOf(lo), fhi = distOf(hi);
    if (flo.d > wantDist) return null; // forte demais até apontando para baixo
    if (fhi.d < wantDist) {
      // Não alcança nem com o ângulo alto: devolve o mais longe possível.
      return { velocity: dir(hi), landing: fhi.f.point, error: wantDist - fhi.d, netMargin: fhi.f.netMargin };
    }
    let mid = 0, fm = flo;
    for (let i = 0; i < 22; i++) {
      mid = (lo + hi) / 2;
      fm = distOf(mid);
      if (fm.d < wantDist) {
        lo = mid;
        flo = fm;
      } else {
        hi = mid;
        fhi = fm;
      }
      if (Math.abs(fm.d - wantDist) < 0.01) break;
    }
    const landing = fm.f.point;
    const error = Math.hypot(landing.x - req.target.x, landing.z - req.target.z);
    return { velocity: dir(mid), landing, error, netMargin: fm.f.hitNet ? -1 : fm.f.netMargin };
  }
}

/** Giro típico de cada golpe (rad/s), no referencial de uma bola indo para +Z (lado do jogador). */
export function spinFor(kind: 'topspin' | 'backspin' | 'flat' | 'sidespin' | 'smash' | 'block', towardZ: 1 | -1, amount = 1): THREE.Vector3 {
  // Bola indo para +Z: topspin = rotação em torno de +X (frente da bola desce).
  const s = towardZ;
  switch (kind) {
    case 'topspin':
      return new THREE.Vector3(260 * s * amount, 0, 0);
    case 'smash':
      return new THREE.Vector3(120 * s * amount, 0, 0);
    case 'backspin':
      return new THREE.Vector3(-200 * s * amount, 0, 0);
    case 'sidespin':
      return new THREE.Vector3(60 * s * amount, 180 * amount, 0);
    case 'block':
      return new THREE.Vector3(70 * s * amount, 0, 0);
    default:
      return new THREE.Vector3(20 * s * amount, 0, 0);
  }
}
