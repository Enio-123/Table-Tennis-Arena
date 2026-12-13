import * as THREE from 'three';

/**
 * Utilitários de esqueleto para rigs humanoides. Os nomes seguem o padrão
 * Mixamo ("RightArm", "LeftHandIndex1"...); esqueletos no padrão Unreal/MPFB
 * ("upperarm_r", "index_01_l"...) são traduzidos na leitura. Tudo é feito em
 * espaço de mundo e convertido para o espaço local de cada osso, então
 * funciona com qualquer escala ou orientação do modelo.
 */
export type Side = 'Left' | 'Right';

const UE_BODY: Record<string, string> = {
  pelvis: 'Hips',
  spine_01: 'Spine',
  spine_02: 'Spine1',
  spine_03: 'Spine2',
  neck_01: 'Neck',
  head: 'Head',
  clavicle: 'Shoulder',
  upperarm: 'Arm',
  lowerarm: 'ForeArm',
  hand: 'Hand',
  thigh: 'UpLeg',
  calf: 'Leg',
  foot: 'Foot',
  ball: 'ToeBase',
};
const FINGERS = ['Thumb', 'Index', 'Middle', 'Ring', 'Pinky'] as const;

/** Nome canônico (Mixamo) de um osso, aceitando os padrões Mixamo e Unreal/MPFB. */
export function canonicalBoneName(name: string): string {
  const mixamo = name.replace(/^mixamorig[:_]?/, '');
  if (mixamo !== name) return mixamo;
  const lower = name.toLowerCase();
  if (UE_BODY[lower] && !/_[lr]$/.test(lower)) return UE_BODY[lower];
  const finger = /^(thumb|index|middle|ring|pinky)_0?(\d)_([lr])$/.exec(lower);
  if (finger) {
    const side = finger[3] === 'l' ? 'Left' : 'Right';
    const f = finger[1][0].toUpperCase() + finger[1].slice(1);
    return `${side}Hand${f}${finger[2]}`;
  }
  const sided = /^([a-z]+)_([lr])$/.exec(lower);
  if (sided && UE_BODY[sided[1]]) {
    const side = sided[2] === 'l' ? 'Left' : 'Right';
    return side + UE_BODY[sided[1]];
  }
  return name;
}

const _a = new THREE.Vector3();
const _b = new THREE.Vector3();
const _c = new THREE.Vector3();
const _q = new THREE.Quaternion();
const _q2 = new THREE.Quaternion();
const _m = new THREE.Matrix4();
const _m2 = new THREE.Matrix4();

export class Rig {
  private readonly bones = new Map<string, THREE.Bone>();
  private readonly rest = new Map<THREE.Bone, { q: THREE.Quaternion; p: THREE.Vector3 }>();

  constructor(root: THREE.Object3D) {
    root.traverse((o) => {
      if ((o as THREE.Bone).isBone) {
        const b = o as THREE.Bone;
        const key = canonicalBoneName(b.name);
        if (!this.bones.has(key)) this.bones.set(key, b);
        this.rest.set(b, { q: b.quaternion.clone(), p: b.position.clone() });
      }
    });
    this.addFingerTips();
  }

  /**
   * Esqueletos com 3 falanges por dedo não têm o osso da ponta. Cria uma ponta
   * virtual (não deforma a malha) no prolongamento da última falange, com
   * 85% do comprimento da falange anterior, para a IK e as pegadas.
   */
  private addFingerTips(): void {
    for (const side of ['Left', 'Right'] as const) {
      for (const f of FINGERS) {
        const n3 = `${side}Hand${f}3`;
        const n4 = `${side}Hand${f}4`;
        const n2 = `${side}Hand${f}2`;
        if (!this.bones.has(n3) || this.bones.has(n4) || !this.bones.has(n2)) continue;
        const b3 = this.bones.get(n3)!;
        const len = b3.position.length() * 0.85;
        // A falange aponta para onde fica o filho na pose de descanso: aqui, o eixo do osso anterior.
        const dir = b3.position.clone().normalize();
        if (dir.lengthSq() < 1e-8) continue;
        const tip = new THREE.Bone();
        tip.name = n4;
        // Em espaço local da falange 3, a direção do osso é a mesma convenção do osso 2 -> 3.
        tip.position.copy(dir.multiplyScalar(len));
        b3.add(tip);
        this.bones.set(n4, tip);
        this.rest.set(tip, { q: tip.quaternion.clone(), p: tip.position.clone() });
      }
    }
  }

  has(name: string): boolean {
    return this.bones.has(name);
  }

  bone(name: string): THREE.Bone {
    const b = this.bones.get(name);
    if (!b) throw new Error(`Osso "${name}" não existe neste modelo`);
    return b;
  }

  /** Volta todos os ossos à pose de descanso do arquivo. */
  reset(): void {
    for (const [b, r] of this.rest) {
      b.quaternion.copy(r.q);
      b.position.copy(r.p);
    }
  }

  pos(name: string, out = new THREE.Vector3()): THREE.Vector3 {
    return this.bone(name).getWorldPosition(out);
  }

  /** Aplica uma rotação em espaço de mundo ao osso (mantendo a hierarquia). */
  rotateWorld(bone: THREE.Bone, worldRot: THREE.Quaternion): void {
    bone.updateWorldMatrix(true, false);
    const boneWorld = bone.getWorldQuaternion(_q);
    const newWorld = _q2.copy(worldRot).multiply(boneWorld);
    this.setWorldQuaternion(bone, newWorld);
  }

  setWorldQuaternion(bone: THREE.Bone, worldQ: THREE.Quaternion): void {
    const parentQ = new THREE.Quaternion();
    if (bone.parent) bone.parent.getWorldQuaternion(parentQ);
    bone.quaternion.copy(parentQ.invert().multiply(worldQ));
    bone.updateMatrixWorld(true);
  }

  /** Gira `bone` para que o osso filho fique na direção de `target` (mundo). */
  aim(bone: THREE.Bone, child: THREE.Bone, target: THREE.Vector3): void {
    bone.updateWorldMatrix(true, true);
    const p = bone.getWorldPosition(_a);
    const cur = child.getWorldPosition(_b).sub(p).normalize();
    const des = _c.copy(target).sub(p).normalize();
    if (cur.lengthSq() < 1e-10 || des.lengthSq() < 1e-10) return;
    this.rotateWorld(bone, new THREE.Quaternion().setFromUnitVectors(cur, des));
  }

  /**
   * IK de dois ossos (braço ou perna). `pole` indica para onde o cotovelo
   * ou o joelho deve apontar. Distâncias fora do alcance são limitadas.
   */
  twoBoneIK(upper: string, mid: string, end: string, target: THREE.Vector3, pole: THREE.Vector3): void {
    const A = this.bone(upper);
    const B = this.bone(mid);
    const C = this.bone(end);
    A.updateWorldMatrix(true, true);
    const a = A.getWorldPosition(new THREE.Vector3());
    const b = B.getWorldPosition(new THREE.Vector3());
    const c = C.getWorldPosition(new THREE.Vector3());
    const l1 = a.distanceTo(b);
    const l2 = b.distanceTo(c);
    const toT = target.clone().sub(a);
    const d = THREE.MathUtils.clamp(toT.length(), Math.abs(l1 - l2) + 1e-4, l1 + l2 - 1e-4);
    const dir = toT.normalize();
    const cosA = THREE.MathUtils.clamp((l1 * l1 + d * d - l2 * l2) / (2 * l1 * d), -1, 1);
    const sinA = Math.sqrt(1 - cosA * cosA);
    const poleDir = pole.clone().sub(a);
    poleDir.sub(dir.clone().multiplyScalar(poleDir.dot(dir)));
    if (poleDir.lengthSq() < 1e-8) poleDir.set(0, 0, 1);
    poleDir.normalize();
    const elbow = a.clone().addScaledVector(dir, l1 * cosA).addScaledVector(poleDir, l1 * sinA);
    const hand = a.clone().addScaledVector(dir, d);
    this.aim(A, B, elbow);
    this.aim(B, C, hand);
  }

  /** Base da mão em mundo: f = direção dos dedos, s = lado do polegar, n = palma. */
  handFrame(side: Side): { f: THREE.Vector3; s: THREE.Vector3; n: THREE.Vector3; palm: THREE.Vector3 } {
    const h = this.pos(`${side}Hand`);
    const mid = this.pos(`${side}HandMiddle1`);
    const idx = this.pos(`${side}HandIndex1`);
    const pinkyName = this.has(`${side}HandPinky1`) ? `${side}HandPinky1` : `${side}HandRing1`;
    const pk = this.pos(pinkyName);
    const f = mid.clone().sub(h).normalize();
    const s = idx.clone().sub(pk);
    s.sub(f.clone().multiplyScalar(s.dot(f))).normalize();
    // Mão direita: palma = s x f. Mão esquerda é espelhada.
    const n = side === 'Right' ? s.clone().cross(f) : f.clone().cross(s);
    const palm = h.clone().lerp(mid, 0.7);
    return { f, s, n: n.normalize(), palm };
  }

  /** Orienta a mão para que os dedos apontem para `f` e a palma para `n` (mundo). */
  orientHand(side: Side, f: THREE.Vector3, n: THREE.Vector3): void {
    const hand = this.bone(`${side}Hand`);
    const cur = this.handFrame(side);
    const n2 = n.clone().sub(f.clone().multiplyScalar(n.dot(f))).normalize();
    const curM = _m.makeBasis(cur.f, cur.n, cur.f.clone().cross(cur.n));
    const desM = _m2.makeBasis(f.clone().normalize(), n2, f.clone().normalize().cross(n2));
    const rot = new THREE.Quaternion().setFromRotationMatrix(desM.multiply(curM.transpose()));
    this.rotateWorld(hand, rot);
  }

  /** Dobra uma cadeia de falanges em direção à palma. Ângulos em radianos. */
  curlFinger(side: Side, finger: 'Thumb' | 'Index' | 'Middle' | 'Ring' | 'Pinky', angles: number[]): void {
    const first = `${side}Hand${finger}1`;
    const second = `${side}Hand${finger}2`;
    if (!this.has(first) || !this.has(second)) return;
    // Eixo fixo para o dedo todo: com dobras fortes, recalcular por falange degenera.
    const n = this.handFrame(side).n;
    const axis = this.pos(second).sub(this.pos(first)).normalize().cross(n).normalize();
    for (let i = 0; i < angles.length; i++) {
      const name = `${side}Hand${finger}${i + 1}`;
      if (!this.has(name) || !this.has(`${side}Hand${finger}${i + 2}`)) return;
      this.rotateWorld(this.bone(name), new THREE.Quaternion().setFromAxisAngle(axis, angles[i]));
    }
  }
}
