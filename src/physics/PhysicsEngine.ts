import * as THREE from 'three';
import { BALL, NET, TABLE } from '../core/constants';
import { BALL_INERTIA, BALL_RADIUS, DEFAULT_PARAMS, dragK, magnusK, type PhysicsParams } from './params';

export type Side = 'near' | 'far';
/** near = lado do jogador local (z > 0); far = lado do adversário (z < 0). */
export function sideOfZ(z: number): Side {
  return z >= 0 ? 'near' : 'far';
}

export interface BallState {
  p: THREE.Vector3;
  v: THREE.Vector3;
  /** Velocidade angular (rad/s). */
  w: THREE.Vector3;
}

export type PaddleId = 'near' | 'far';

/** Raquete como corpo cinemático: pose e velocidade vêm do rastreamento ou da IA. */
export interface PaddleBody {
  id: PaddleId;
  /** Centro da lâmina no início e no fim do passo atual. */
  center0: THREE.Vector3;
  center1: THREE.Vector3;
  /** Normal da face vermelha no início e no fim do passo. */
  normal0: THREE.Vector3;
  normal1: THREE.Vector3;
  /** Eixo "para cima" da lâmina (do cabo para a ponta). */
  up: THREE.Vector3;
  /** Velocidade linear estimada do centro (m/s). */
  velocity: THREE.Vector3;
  /** Raios da lâmina (m). */
  halfWidth: number;
  halfHeight: number;
  enabled: boolean;
  /** 0..1, confiança do rastreamento. Abaixo do mínimo o contato não vale. */
  confidence: number;
  /** Idade da amostra de rastreamento (s). Amostra velha não pode bater na bola. */
  sampleAge: number;
}

export type PhysicsEvent =
  | { type: 'table'; side: Side; point: THREE.Vector3; speed: number; time: number }
  | { type: 'net'; point: THREE.Vector3; cord: boolean; speed: number; time: number }
  | { type: 'paddle'; paddle: PaddleId; point: THREE.Vector3; relSpeed: number; face: 'red' | 'black'; time: number }
  | { type: 'floor'; point: THREE.Vector3; speed: number; time: number };

const TOP = TABLE.height;
const HALF_W = TABLE.width / 2;
const HALF_L = TABLE.length / 2;
const NET_HALF_SPAN = HALF_W + NET.overhang;
const NET_TOP = TABLE.height + NET.height;

/**
 * Confiança mínima do rastreamento para o toque valer. Na 1.1 era 0,35: com a
 * mão borrada no golpe (só punho ou braço) o toque era barrado mesmo com a
 * raquete passando pela bola na tela. A raquete agora fica translúcida quando
 * não pode bater, para isso nunca ficar escondido.
 */
export const MIN_CONTACT_CONFIDENCE = 0.2;
/**
 * Idade máxima da imagem usada no toque (s). Na 1.1 era 0,12 s, e o atraso da
 * análise num PC comum passa disso às vezes: o toque falhava "do nada".
 */
export const MAX_SAMPLE_AGE = 0.25;
const PADDLE_COOLDOWN = 0.08;

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _n = new THREE.Vector3();

/**
 * Simulação da bola com passo fixo. Integração RK4 para gravidade, arrasto e
 * Magnus; colisões resolvidas por impulso (normal com restituição, tangencial
 * com atrito de Coulomb e acoplamento com o giro).
 */
export class PhysicsEngine {
  readonly ball: BallState = {
    p: new THREE.Vector3(0, 1, 1),
    v: new THREE.Vector3(),
    w: new THREE.Vector3(),
  };
  /** Estado no início do último passo (para interpolação visual). */
  readonly prevP = new THREE.Vector3(0, 1, 1);
  readonly paddles: PaddleBody[] = [];
  time = 0;
  active = false;
  private lastPaddleHit: Record<PaddleId, number> = { near: -1, far: -1 };
  private readonly kd: number;
  private readonly km: number;
  readonly events: PhysicsEvent[] = [];

  constructor(readonly params: PhysicsParams = DEFAULT_PARAMS) {
    this.kd = dragK(params);
    this.km = magnusK(params);
  }

  reset(p: THREE.Vector3, v = new THREE.Vector3(), w = new THREE.Vector3()): void {
    this.ball.p.copy(p);
    this.ball.v.copy(v);
    this.ball.w.copy(w);
    this.prevP.copy(p);
    this.active = true;
    this.lastPaddleHit = { near: -1, far: -1 };
  }

  /** Aceleração total sobre a bola. */
  accel(v: THREE.Vector3, w: THREE.Vector3, out: THREE.Vector3): THREE.Vector3 {
    const speed = v.length();
    out.set(0, -this.params.gravity, 0);
    out.addScaledVector(v, -this.kd * speed);
    _c.crossVectors(w, v).multiplyScalar(this.km);
    return out.add(_c);
  }

  /** Um passo RK4 sem colisões (usado também na previsão de trajetória). */
  integrate(s: BallState, dt: number): void {
    const p = s.p, v = s.v;
    const a1 = this.accel(v, s.w, new THREE.Vector3());
    const v2 = v.clone().addScaledVector(a1, dt / 2);
    const a2 = this.accel(v2, s.w, new THREE.Vector3());
    const v3 = v.clone().addScaledVector(a2, dt / 2);
    const a3 = this.accel(v3, s.w, new THREE.Vector3());
    const v4 = v.clone().addScaledVector(a3, dt);
    const a4 = this.accel(v4, s.w, new THREE.Vector3());
    p.addScaledVector(v, dt / 6).addScaledVector(v2, dt / 3).addScaledVector(v3, dt / 3).addScaledVector(v4, dt / 6);
    v.addScaledVector(a1, dt / 6).addScaledVector(a2, dt / 3).addScaledVector(a3, dt / 3).addScaledVector(a4, dt / 6);
    s.w.multiplyScalar(Math.exp(-this.params.spinDecay * dt));
  }

  /** Avança a simulação em `dt`, gerando eventos de contato. */
  step(dt: number): void {
    this.events.length = 0;
    if (!this.active) {
      this.time += dt;
      return;
    }
    this.prevP.copy(this.ball.p);
    const before = this.cloneBall();
    this.integrate(this.ball, dt);
    this.time += dt;
    this.resolvePaddles(before, dt);
    this.resolveNet(before);
    this.resolveTable(before, dt);
    this.resolveFloor();
  }

  cloneBall(s: BallState = this.ball): BallState {
    return { p: s.p.clone(), v: s.v.clone(), w: s.w.clone() };
  }

  /** Impulso de contato com superfície de normal `n` que se move com `surfVel`. */
  applyContact(n: THREE.Vector3, surfVel: THREE.Vector3, restitution: number, friction: number): number {
    return contactImpulse(this.ball, n, surfVel, restitution, friction);
  }

  private resolveTable(before: BallState, dt: number): void {
    const b = this.ball;
    if (b.v.y >= 0 && b.p.y - BALL_RADIUS >= TOP) return;
    if (b.p.y - BALL_RADIUS >= TOP) return;
    // Só quica se cruzou o plano do tampo por cima, dentro da mesa.
    if (before.p.y - BALL_RADIUS < TOP - 0.001) return;
    const t = (before.p.y - BALL_RADIUS - TOP) / Math.max(1e-9, before.p.y - b.p.y);
    const hit = before.p.clone().lerp(b.p, THREE.MathUtils.clamp(t, 0, 1));
    if (Math.abs(hit.x) > HALF_W + BALL_RADIUS * 0.3 || Math.abs(hit.z) > HALF_L + BALL_RADIUS * 0.3) return;
    const tc = THREE.MathUtils.clamp(t, 0, 1);
    // Velocidade no instante do impacto (interpolada) e resto do passo já com a velocidade nova.
    b.v.lerpVectors(before.v, b.v, tc);
    const speed = this.applyContact(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), this.params.tableRestitution, this.params.tableFriction);
    b.p.copy(hit).setY(TOP + BALL_RADIUS).addScaledVector(b.v, dt * (1 - tc));
    if (speed > 0) this.events.push({ type: 'table', side: sideOfZ(hit.z), point: hit.clone().setY(TOP), speed, time: this.time });
  }

  private resolveNet(before: BallState): void {
    const b = this.ball;
    const z0 = before.p.z, z1 = b.p.z;
    const r = BALL_RADIUS;
    // A bola toca a rede se a casca cruza o plano z = 0 dentro da faixa da rede.
    const crosses = (z0 > r && z1 <= r) || (z0 < -r && z1 >= -r) || Math.abs(z1) < r;
    if (!crosses) return;
    const t = Math.abs(z1 - z0) < 1e-9 ? 1 : THREE.MathUtils.clamp((Math.sign(z0) * r - z0) / (z1 - z0), 0, 1);
    const hit = before.p.clone().lerp(b.p, t);
    if (Math.abs(hit.x) > NET_HALF_SPAN + r) return;
    if (hit.y - r > NET_TOP || hit.y + r < TOP) return;
    const dirZ = Math.sign(z0) || 1;
    if (hit.y > NET_TOP - r * 0.2) {
      // Fita superior: normal do cordão até o centro da bola.
      const n = new THREE.Vector3(0, hit.y - NET_TOP, hit.z === 0 ? dirZ * 0.001 : hit.z).normalize();
      if (n.y < 0) n.y = Math.abs(n.y) * 0.2;
      n.normalize();
      b.p.copy(hit).addScaledVector(n, 0.002);
      const speed = this.applyContact(n, new THREE.Vector3(), 0.45, 0.1);
      if (speed > 0) this.events.push({ type: 'net', point: hit, cord: true, speed, time: this.time });
    } else {
      // Corpo da rede: absorve quase toda a energia, a bola cai do mesmo lado.
      b.p.set(hit.x, hit.y, dirZ * (r + 0.001));
      const speed = Math.abs(b.v.z);
      b.v.z = -b.v.z * this.params.netRestitution;
      b.v.x *= 0.5;
      b.v.y *= 0.5;
      b.w.multiplyScalar(0.3);
      this.events.push({ type: 'net', point: hit, cord: false, speed, time: this.time });
    }
  }

  private resolveFloor(): void {
    const b = this.ball;
    if (b.p.y - BALL_RADIUS > 0) return;
    b.p.y = BALL_RADIUS;
    const speed = this.applyContact(new THREE.Vector3(0, 1, 0), new THREE.Vector3(), this.params.floorRestitution, this.params.floorFriction);
    if (speed > 0.15) this.events.push({ type: 'floor', point: b.p.clone().setY(0), speed, time: this.time });
  }

  /**
   * Contato bola-raquete com varredura contínua: a raquete se move durante o
   * passo (center0 -> center1). O contato só vale se: a bola cruza o plano da
   * lâmina (ou está a menos de um raio dele) se aproximando, o ponto cai dentro
   * da elipse da lâmina, a confiança do rastreamento é suficiente, a amostra é
   * recente e a mesma raquete não bateu há menos de 80 ms.
   */
  private resolvePaddles(before: BallState, dt: number): void {
    for (const pd of this.paddles) {
      if (!pd.enabled) continue;
      if (pd.confidence < MIN_CONTACT_CONFIDENCE || pd.sampleAge > MAX_SAMPLE_AGE) continue;
      if (this.time - this.lastPaddleHit[pd.id] < PADDLE_COOLDOWN) continue;
      const r = BALL_RADIUS;
      const d0 = _a.copy(before.p).sub(pd.center0).dot(pd.normal0);
      const d1 = _b.copy(this.ball.p).sub(pd.center1).dot(pd.normal1);
      const side = Math.sign(d0) || 1;
      // Cruzou a casca da lâmina (distância passa por +-r) neste passo?
      const s0 = d0 * side, s1 = d1 * side;
      if (!(s0 >= r * 0.5 && s1 < r) && !(Math.abs(d1) < r && Math.abs(d0) < r)) continue;
      const t = s0 - s1 > 1e-9 ? THREE.MathUtils.clamp((s0 - r) / (s0 - s1), 0, 1) : 1;
      const center = pd.center0.clone().lerp(pd.center1, t);
      const normal = pd.normal0.clone().lerp(pd.normal1, t).normalize();
      const ballAt = before.p.clone().lerp(this.ball.p, t);
      // Dentro da elipse da lâmina?
      const rel = ballAt.clone().sub(center);
      const up = pd.up.clone().sub(normal.clone().multiplyScalar(pd.up.dot(normal))).normalize();
      const right = new THREE.Vector3().crossVectors(up, normal);
      const ex = rel.dot(right) / (pd.halfWidth + r * 0.6);
      const ey = rel.dot(up) / (pd.halfHeight + r * 0.6);
      if (ex * ex + ey * ey > 1) continue;
      const n = normal.clone().multiplyScalar(side);
      const relVel = this.ball.v.clone().sub(pd.velocity);
      if (relVel.dot(n) >= 0) continue;
      // Posiciona a bola encostada na face e aplica o impulso.
      this.ball.p.copy(ballAt).add(n.clone().multiplyScalar(r - rel.dot(n) + 0.0005));
      const relSpeed = this.applyContact(n, pd.velocity, this.params.paddleRestitution, this.params.paddleFriction);
      if (relSpeed <= 0) continue;
      // Termina o resto do passo com a nova velocidade.
      this.ball.p.addScaledVector(this.ball.v, dt * (1 - t));
      this.lastPaddleHit[pd.id] = this.time;
      this.events.push({
        type: 'paddle',
        paddle: pd.id,
        point: ballAt,
        relSpeed,
        face: side > 0 ? 'red' : 'black',
        time: this.time,
      });
    }
  }
}

/**
 * Impulso de contato (puro): altera `b` como se tocasse uma superfície de
 * normal `n` (para fora da superfície) que se move com `surfVel`. Normal com
 * restituição; tangencial com atrito de Coulomb e acoplamento com o giro.
 * Devolve a velocidade normal de aproximação (0 se não havia aproximação).
 */
export function contactImpulse(b: BallState, n: THREE.Vector3, surfVel: THREE.Vector3, restitution: number, friction: number): number {
  const vRel = _a.copy(b.v).sub(surfVel);
  const vn = vRel.dot(n);
  if (vn >= 0) return 0;
  const m = BALL.mass;
  const jn = -(1 + restitution) * vn * m;
  // Velocidade do ponto de contato (r = -R n): v + w x r
  const rc = _b.copy(n).multiplyScalar(-BALL_RADIUS);
  const contactVel = _c.crossVectors(b.w, rc).add(vRel);
  const vt = contactVel.sub(_n.copy(n).multiplyScalar(contactVel.dot(n)));
  const vtLen = vt.length();
  // Massa efetiva tangencial de uma esfera oca: 1 / (1/m + R^2/I) = 2/5 m
  const mEff = 1 / (1 / m + (BALL_RADIUS * BALL_RADIUS) / BALL_INERTIA);
  const jtStop = mEff * vtLen;
  const jt = Math.min(friction * jn, jtStop);
  const impulse = new THREE.Vector3().copy(n).multiplyScalar(jn);
  if (vtLen > 1e-6) impulse.addScaledVector(vt, -jt / vtLen);
  b.v.addScaledVector(impulse, 1 / m);
  // dw = (r x J) / I
  const dw = new THREE.Vector3().crossVectors(rc, impulse).multiplyScalar(1 / BALL_INERTIA);
  b.w.add(dw);
  return -vn;
}

export function createPaddleBody(id: PaddleId): PaddleBody {
  return {
    id,
    center0: new THREE.Vector3(),
    center1: new THREE.Vector3(),
    normal0: new THREE.Vector3(0, 0, -1),
    normal1: new THREE.Vector3(0, 0, -1),
    up: new THREE.Vector3(0, 1, 0),
    velocity: new THREE.Vector3(),
    halfWidth: 0.075,
    halfHeight: 0.08,
    enabled: true,
    confidence: 1,
    sampleAge: 0,
  };
}

/** Constantes geométricas úteis para regras e IA. */
export const GEOM = { TOP, HALF_W, HALF_L, NET_TOP, NET_HALF_SPAN };
