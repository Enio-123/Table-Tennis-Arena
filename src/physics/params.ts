import { BALL } from '../core/constants';

/**
 * Parâmetros físicos calibráveis. Valores de referência:
 * - Bola: 40 mm, 2,7 g (ITTF 2.3).
 * - Quique na mesa: bola solta de 30 cm deve subir 23 a 25 cm (ITTF 2.1.3)
 *   => restituição ~ 0,915 (0,89 sem ar; com o arrasto do ar a altura fica em ~24 cm).
 * - Arrasto: Cd ~ 0,45 dá velocidade terminal ~ 8,8 m/s (bola real ~ 8,5 a 9 m/s).
 * - Magnus: F = 0,5 * Cm * rho * A * r * (w x v), Cm ~ 0,6 (modelo usado em
 *   estudos de trajetória de tênis de mesa e robôs de tênis de mesa).
 */
export interface PhysicsParams {
  gravity: number;
  airDensity: number;
  dragCoefficient: number;
  magnusCoefficient: number;
  /** Decaimento do giro no ar (1/s). */
  spinDecay: number;
  tableRestitution: number;
  tableFriction: number;
  netRestitution: number;
  floorRestitution: number;
  floorFriction: number;
  /** Borracha lisa invertida: devolve bem a bola e agarra muito (giro). */
  paddleRestitution: number;
  paddleFriction: number;
}

export const DEFAULT_PARAMS: PhysicsParams = {
  gravity: 9.81,
  airDensity: 1.204,
  dragCoefficient: 0.45,
  magnusCoefficient: 0.6,
  spinDecay: 0.08,
  tableRestitution: 0.915,
  tableFriction: 0.25,
  netRestitution: 0.18,
  floorRestitution: 0.72,
  floorFriction: 0.4,
  paddleRestitution: 0.82,
  paddleFriction: 0.9,
};

export const BALL_RADIUS = BALL.diameter / 2;
export const BALL_AREA = Math.PI * BALL_RADIUS * BALL_RADIUS;
/** Esfera oca de parede fina: I = 2/3 m r^2. */
export const BALL_INERTIA = (2 / 3) * BALL.mass * BALL_RADIUS * BALL_RADIUS;

export function dragK(p: PhysicsParams): number {
  return (0.5 * p.airDensity * p.dragCoefficient * BALL_AREA) / BALL.mass;
}

export function magnusK(p: PhysicsParams): number {
  return (0.5 * p.magnusCoefficient * p.airDensity * BALL_AREA * BALL_RADIUS) / BALL.mass;
}
