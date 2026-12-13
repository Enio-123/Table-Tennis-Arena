import * as THREE from 'three';

/**
 * Pose da raquete em mundo. `normal` é a normal da face vermelha (forehand),
 * `up` aponta do cabo para a ponta da lâmina.
 */
export interface PaddlePose {
  center: THREE.Vector3;
  normal: THREE.Vector3;
  up: THREE.Vector3;
  /** Raquete que não pode bater agora (desenhada translúcida). */
  ghost?: boolean;
}

export type StrokeSide = 'forehand' | 'backhand';
export type AnimStrokeKind = 'topspin' | 'backspin' | 'flat' | 'sidespin' | 'smash' | 'block' | 'serve';

export interface StrokeKeyInput {
  kind: AnimStrokeKind;
  side: StrokeSide;
  tStart: number;
  tContact: number;
  tEnd: number;
  contact: THREE.Vector3;
  outVelocity: THREE.Vector3;
}

interface Key {
  t: number;
  p: THREE.Vector3;
  q: THREE.Quaternion;
}

/** Duração do movimento de ida (do fim do recuo até o contato), em segundos. */
const SWING: Record<AnimStrokeKind, number> = {
  topspin: 0.17,
  smash: 0.15,
  flat: 0.15,
  sidespin: 0.16,
  block: 0.09,
  backspin: 0.2,
  serve: 0.16,
};

/** Recuo e terminação relativos ao contato, em coordenadas do corpo (x = esquerda do jogador da IA). */
const SHAPE: Record<AnimStrokeKind, { back: [number, number, number]; follow: [number, number, number] }> = {
  // [lateral (para fora do corpo no forehand), altura, profundidade (+ = para a frente)]
  topspin: { back: [0.2, -0.24, -0.34], follow: [-0.36, 0.38, 0.22] },
  smash: { back: [0.26, 0.22, -0.42], follow: [-0.36, -0.32, 0.3] },
  flat: { back: [0.18, -0.06, -0.3], follow: [-0.3, 0.12, 0.26] },
  sidespin: { back: [0.22, -0.1, -0.28], follow: [-0.34, 0.1, 0.18] },
  block: { back: [0.05, 0.0, -0.1], follow: [-0.06, 0.03, 0.12] },
  backspin: { back: [0.1, 0.16, -0.24], follow: [-0.12, -0.12, 0.26] },
  serve: { back: [0.18, 0.1, -0.3], follow: [-0.28, -0.08, 0.24] },
};

/** Inclinação da face no contato: negativo fecha (topspin), positivo abre (backspin). */
const TILT: Record<AnimStrokeKind, number> = {
  topspin: -0.55,
  smash: -0.35,
  flat: -0.12,
  sidespin: -0.2,
  block: -0.25,
  backspin: 0.65,
  serve: 0.25,
};

const UP = new THREE.Vector3(0, 1, 0);

function quatFromPose(normal: THREE.Vector3, up: THREE.Vector3): THREE.Quaternion {
  const n = normal.clone().normalize();
  const u = up.clone().sub(n.clone().multiplyScalar(up.dot(n))).normalize();
  const x = u.clone().cross(n);
  return new THREE.Quaternion().setFromRotationMatrix(new THREE.Matrix4().makeBasis(x, u, n));
}

export function poseFromQuat(center: THREE.Vector3, q: THREE.Quaternion): PaddlePose {
  return {
    center: center.clone(),
    normal: new THREE.Vector3(0, 0, 1).applyQuaternion(q),
    up: new THREE.Vector3(0, 1, 0).applyQuaternion(q),
  };
}

/**
 * Pose de espera da raquete do adversário (lado far, olhando para +Z):
 * à frente do corpo, um pouco do lado do forehand, face vermelha para a frente.
 * `facing` = +1 quando o jogador olha para +Z (IA), -1 para o lado near.
 */
export function readyPose(rootX: number, rootZ: number, facing: 1 | -1 = 1): PaddlePose {
  // Mão direita da IA fica em -X (facing +1); para quem olha para -Z, em +X.
  const right = -facing;
  const center = new THREE.Vector3(rootX + right * 0.2, 1.0, rootZ + facing * 0.42);
  const normal = new THREE.Vector3(right * 0.15, -0.15, facing).normalize();
  const up = new THREE.Vector3(right * 0.55, 0.8, facing * 0.2).normalize();
  return { center, normal, up };
}

/**
 * Trajetória da raquete num golpe: espera -> recuo -> contato -> terminação ->
 * volta à espera. A posição passa EXATAMENTE pelo ponto de contato no instante
 * do contato (spline de Hermite por quadros-chave) e a orientação gira por
 * interpolação esférica. É a mesma função que a física usa para validar o
 * toque da IA e que a animação do corpo usa para posicionar a mão.
 */
export class StrokeTrajectory {
  private readonly keys: Key[];
  readonly input: StrokeKeyInput;

  constructor(input: StrokeKeyInput, start: PaddlePose, startTime: number, rootX: number, rootZ: number, facing: 1 | -1 = 1) {
    this.input = input;
    const right = -facing; // lado do forehand em x
    const fh = input.side === 'forehand';
    const out = fh ? right : -right; // "para fora do corpo" no golpe
    const shape = SHAPE[input.kind];
    const toBody = (v: [number, number, number]) => new THREE.Vector3(v[0] * out, v[1], v[2] * facing);
    const dir = new THREE.Vector3(input.outVelocity.x, 0, input.outVelocity.z);
    if (dir.lengthSq() < 1e-6) dir.set(0, 0, facing);
    dir.normalize();
    // Face no contato: forehand mostra a vermelha para o alvo, backhand mostra a preta.
    const faceForward = dir.clone().setY(TILT[input.kind]).normalize();
    const nContact = fh ? faceForward.clone() : faceForward.clone().negate();
    const upContact = new THREE.Vector3(out * 0.85, fh ? 0.15 : 0.35, facing * 0.15);
    if (input.kind === 'smash' || input.kind === 'serve') upContact.set(out * 0.5, 0.75, facing * 0.1);
    if (input.kind === 'backspin') upContact.set(out * 0.8, 0.1, facing * 0.35);
    const qContact = quatFromPose(nContact, upContact);

    const tB = input.tContact - SWING[input.kind];
    const tF = input.tContact + 0.18;
    const back = input.contact.clone().add(toBody(shape.back));
    const follow = input.contact.clone().add(toBody(shape.follow));
    // Terminação e recuo com a face girando um pouco além/aquém do contato.
    const qBack = quatFromPose(
      nContact.clone().applyAxisAngle(UP, out * 0.35 * facing).add(new THREE.Vector3(0, -TILT[input.kind] * 0.4, 0)),
      upContact.clone().add(new THREE.Vector3(0, -0.25, 0)),
    );
    const qFollow = quatFromPose(
      nContact.clone().applyAxisAngle(UP, -out * 0.5 * facing).add(new THREE.Vector3(0, TILT[input.kind] * 0.3, 0)),
      upContact.clone().add(new THREE.Vector3(-out * 0.4, 0.6, 0)),
    );
    const ready = readyPose(rootX, rootZ, facing);
    const qReady = quatFromPose(ready.normal, ready.up);
    const qStart = quatFromPose(start.normal, start.up);
    const t0 = Math.min(startTime, tB - 0.06);
    this.keys = [
      { t: t0, p: start.center.clone(), q: qStart },
      { t: Math.max(t0 + 0.05, tB), p: back, q: qBack },
      { t: input.tContact, p: input.contact.clone(), q: qContact },
      { t: tF, p: follow, q: qFollow },
      { t: Math.max(tF + 0.12, input.tEnd), p: ready.center, q: qReady },
    ];
  }

  get startTime(): number {
    return this.keys[0].t;
  }

  get endTime(): number {
    return this.keys[this.keys.length - 1].t;
  }

  /** Posição do centro da lâmina no instante t. */
  centerAt(t: number, out = new THREE.Vector3()): THREE.Vector3 {
    const k = this.keys;
    if (t <= k[0].t) return out.copy(k[0].p);
    if (t >= k[k.length - 1].t) return out.copy(k[k.length - 1].p);
    let i = 0;
    while (i < k.length - 2 && t > k[i + 1].t) i++;
    const a = k[i], b = k[i + 1];
    const h = b.t - a.t;
    const s = (t - a.t) / h;
    // Tangentes de Catmull-Rom com tempos não uniformes (velocidade contínua).
    const ma = this.tangent(i), mb = this.tangent(i + 1);
    const s2 = s * s, s3 = s2 * s;
    const h00 = 2 * s3 - 3 * s2 + 1, h10 = s3 - 2 * s2 + s, h01 = -2 * s3 + 3 * s2, h11 = s3 - s2;
    return out
      .copy(a.p)
      .multiplyScalar(h00)
      .addScaledVector(ma, h10 * h)
      .addScaledVector(b.p, h01)
      .addScaledVector(mb, h11 * h);
  }

  private tangent(i: number): THREE.Vector3 {
    const k = this.keys;
    // Parada no início e no fim; no contato, velocidade na direção do golpe.
    if (i === 0 || i === k.length - 1) return new THREE.Vector3();
    const prev = k[i - 1], next = k[i + 1];
    return next.p.clone().sub(prev.p).multiplyScalar(1 / (next.t - prev.t));
  }

  /** Velocidade do centro (m/s) por diferença central. */
  velocityAt(t: number, out = new THREE.Vector3()): THREE.Vector3 {
    const e = 1 / 480;
    const a = this.centerAt(t - e, new THREE.Vector3());
    return this.centerAt(t + e, out).sub(a).multiplyScalar(1 / (2 * e));
  }

  quaternionAt(t: number, out = new THREE.Quaternion()): THREE.Quaternion {
    const k = this.keys;
    if (t <= k[0].t) return out.copy(k[0].q);
    if (t >= k[k.length - 1].t) return out.copy(k[k.length - 1].q);
    let i = 0;
    while (i < k.length - 2 && t > k[i + 1].t) i++;
    const a = k[i], b = k[i + 1];
    const s = THREE.MathUtils.smoothstep((t - a.t) / (b.t - a.t), 0, 1);
    return out.slerpQuaternions(a.q, b.q, s);
  }

  poseAt(t: number): PaddlePose {
    return poseFromQuat(this.centerAt(t), this.quaternionAt(t));
  }
}
