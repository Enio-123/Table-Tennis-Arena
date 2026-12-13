import * as THREE from 'three';
import { Rig, type Side } from './Rig';
import { createHologramMaterial } from './HologramMaterial';
import { applyPaddlePose, BLADE_CENTER_Y, createProceduralPaddle, loadPaddle, paddleMatrixFromPose } from '../PaddleModel';
import { loadModel } from '../assets';
import { readyPose, type PaddlePose } from '../../ai/StrokeAnimator';
import { PALETTE } from '../palette';

export interface OpponentVariant {
  id: string;
  label: string;
  url: string;
}

/** Atleta gerado no MakeHuman/MPFB (corpo, camiseta, short e tênis), sem texturas. */
export const OPPONENT_VARIANTS: OpponentVariant[] = [{ id: 'atleta', label: 'Atleta', url: 'models/atleta.json' }];

/** Tons de azul por peça (mesma família da imagem de referência). */
const PART_COLORS: { test: RegExp; color: number; rim: number }[] = [
  { test: /shirt|camis/i, color: 0x7fb2ff, rim: 0.6 },
  { test: /trouser|short|pants/i, color: 0x1d4fd0, rim: 0.5 },
  { test: /shoe|tenis/i, color: 0xa9cdff, rim: 0.55 },
  { test: /low-poly|eye/i, color: 0x0c1c4a, rim: 0.2 },
];

/** Estado de corpo pedido a cada quadro (vem da IA ou do menu). */
export interface OpponentPose {
  rootX: number;
  rootZ: number;
  /** Velocidade lateral (m/s), para os passos. */
  velX: number;
  /** Pose desejada da raquete (mundo). */
  paddle: PaddlePose;
  /** Para onde a cabeça olha (bola), ou null. */
  lookAt: THREE.Vector3 | null;
  /** Mão livre segurando/lançando a bola do saque (mundo), ou null. */
  freeHand: THREE.Vector3 | null;
  /** Rotação extra do tronco (rad, + = para a esquerda dele). */
  twist: number;
  /** 0..1: quanto o tronco se inclina sobre a mesa para alcançar. */
  reach: number;
  /** 0..1: joelhos mais dobrados. */
  crouch: number;
}

const UP = new THREE.Vector3(0, 1, 0);


/**
 * Adversário humano realista com esqueleto. Tudo é IK a cada quadro: base de
 * tênis de mesa, passos laterais, tronco que gira com o golpe, cabeça
 * acompanhando a bola e a mão da raquete levada até a pose exata da lâmina
 * (a mesma trajetória que a física usa para validar o toque da IA).
 */
export class HumanOpponent {
  readonly root = new THREE.Group();
  paddle: THREE.Group = createProceduralPaddle({ edgeColor: 0x8fe3ff, edgeGlow: 0.9 });
  private rig!: Rig;
  private model!: THREE.Object3D;
  private t = 0;
  private stepPhase = 0;
  private ready = false;
  /** Pegada: matriz da raquete no espaço do osso da mão. */
  private grip = new THREE.Matrix4();
  private gripInv = new THREE.Matrix4();
  readonly height = 1.8;

  constructor() {
    this.root.name = 'Opponent';
  }

  get isReady(): boolean {
    return this.ready;
  }

  async load(variant: OpponentVariant): Promise<void> {
    const [gltf, paddle] = await Promise.all([
      loadModel(variant.url),
      loadPaddle({ edgeColor: 0x8fe3ff, edgeGlow: 0.9 }).catch(() => createProceduralPaddle({ edgeColor: 0x8fe3ff, edgeGlow: 0.9 })),
    ]);
    this.paddle = paddle;
    this.model = gltf.scene;
    const base = createHologramMaterial(PALETTE.hologram);
    const mats = new Map<string, THREE.Material>();
    this.model.traverse((o) => {
      const m = o as THREE.Mesh;
      if (!m.isMesh) return;
      const name = `${m.name} ${Array.isArray(m.material) ? '' : m.material.name}`;
      if (/teeth|headwear|eyebrow|eyelash/i.test(name)) {
        m.visible = false;
        return;
      }
      const part = PART_COLORS.find((p) => p.test.test(name));
      let mat: THREE.Material = base;
      if (part) {
        const key = part.test.source;
        if (!mats.has(key)) mats.set(key, createHologramMaterial(part.color, part.rim));
        mat = mats.get(key)!;
      }
      m.material = mat;
      m.castShadow = true;
      m.frustumCulled = false;
    });
    this.root.add(this.model);
    this.root.updateMatrixWorld(true);
    // Pés no chão (o modelo já está em metros).
    const box = new THREE.Box3().setFromObject(this.model);
    this.model.position.y -= box.min.y;
    this.root.updateMatrixWorld(true);
    this.rig = new Rig(this.model);
    this.ready = true;
    this.attachPaddle();
    this.applyPose(this.defaultPose());
  }

  /** Pose de espera, de frente para +Z local. */
  defaultPose(): OpponentPose {
    const rp = readyPose(0, 0, 1);
    return {
      rootX: 0,
      rootZ: 0,
      velX: 0,
      paddle: this.toWorldPose(rp),
      lookAt: null,
      freeHand: null,
      twist: 0,
      reach: 0,
      crouch: 0,
    };
  }

  /** Converte uma pose de raquete local (relativa à raiz) para mundo. */
  private toWorldPose(p: PaddlePose): PaddlePose {
    const m = this.root.matrixWorld;
    return {
      center: p.center.clone().applyMatrix4(m),
      normal: p.normal.clone().transformDirection(m),
      up: p.up.clone().transformDirection(m),
    };
  }

  private local(x: number, y: number, z: number): THREE.Vector3 {
    return this.root.localToWorld(new THREE.Vector3(x, y, z));
  }

  private dir(x: number, y: number, z: number): THREE.Vector3 {
    return new THREE.Vector3(x, y, z).normalize().transformDirection(this.root.matrixWorld);
  }


  /** Base de espera usada para medir a pegada uma vez. */
  private baseStance(): void {
    const r = this.rig;
    r.reset();
    this.root.updateMatrixWorld(true);
    r.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', this.local(-0.27, 1.02, 0.38), this.local(-0.75, 0.9, -0.2));
    r.orientHand('Right', this.dir(0.45, 0.25, 0.85), this.dir(0.85, 0, -0.45));
  }


  /**
   * Fecha médio, anelar e mínimo em volta do cabo: cada falange dobra até
   * encostar na superfície do cabo (busca binária do ângulo), então os dedos
   * se moldam ao cabo onde quer que a mão esteja.
   */
  private wrapFingers(): void {
    const r = this.rig;
    this.paddle.updateMatrixWorld(true);
    const m = this.paddle.matrixWorld;
    const axisP = new THREE.Vector3().setFromMatrixPosition(m);
    const axisU = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize();
    const n = r.handFrame('Right').n;
    const limit = 0.0145 + 0.0085; // raio do cabo + meia espessura do dedo
    const segDist = (a: THREE.Vector3, b: THREE.Vector3) => {
      let best = Infinity;
      for (let k = 0; k <= 4; k++) {
        const q = a.clone().lerp(b, k / 4).sub(axisP);
        const along = q.dot(axisU);
        if (along < -0.06 || along > 0.06) continue;
        best = Math.min(best, q.addScaledVector(axisU, -along).length());
      }
      return best;
    };
    for (const finger of ['Middle', 'Ring', 'Pinky'] as const) {
      // Eixo de dobra fixo para o dedo todo (perpendicular ao plano do dedo e da palma).
      const dir1 = r.pos(`RightHand${finger}2`).sub(r.pos(`RightHand${finger}1`)).normalize();
      const axis = dir1.clone().cross(n).normalize();
      for (let i = 1; i <= 3; i++) {
        const bone = r.bone(`RightHand${finger}${i}`);
        const next = `RightHand${finger}${i + 1}`;
        const base = bone.quaternion.clone();
        const maxA = i === 1 ? 1.75 : i === 2 ? 1.9 : 1.4;
        let lo = 0, hi = maxA;
        const apply = (a: number) => {
          bone.quaternion.copy(base);
          bone.updateMatrixWorld(true);
          r.rotateWorld(bone, new THREE.Quaternion().setFromAxisAngle(axis, a));
        };
        apply(maxA);
        if (segDist(r.pos(`RightHand${finger}${i}`), r.pos(next)) > limit && i > 1) continue;
        for (let it = 0; it < 10; it++) {
          const mid = (lo + hi) / 2;
          apply(mid);
          if (segDist(r.pos(`RightHand${finger}${i}`), r.pos(next)) < limit) hi = mid;
          else lo = mid;
        }
        apply(lo);
      }
    }
  }

  /**
   * Encaixa o cabo dentro dos dedos médio, anelar e mínimo dobrados, na
   * diagonal da palma, com a lâmina saindo entre o polegar e o indicador
   * (pegada clássica). A face vermelha (forehand) fica do lado da palma.
   */
  private attachPaddle(): void {
    const saved = this.root.matrix.clone();
    this.root.position.set(0, 0, 0);
    this.root.quaternion.identity();
    this.root.updateMatrixWorld(true);
    this.baseStance();
    const { f, s: thumbSide, n } = this.rig.handFrame('Right');
    // Cabo na diagonal da palma: do "calcanhar" da mão (lado do mínimo) até a
    // dobra entre polegar e indicador, encostado na pele da palma.
    const u = thumbSide.clone().multiplyScalar(0.72).addScaledVector(f, 0.69).normalize();
    const nOrtho = n.clone().sub(u.clone().multiplyScalar(n.dot(u))).normalize();
    const x = u.clone().cross(nOrtho);
    const h = this.rig.pos('RightHand');
    const mid = this.rig.pos('RightHandMiddle1');
    const center = h.clone().lerp(mid, 0.78).addScaledVector(n, 0.028).addScaledVector(thumbSide, -0.004);
    const world = new THREE.Matrix4().makeBasis(x, u, nOrtho);
    world.setPosition(center);
    const hand = this.rig.bone('RightHand');
    hand.updateMatrixWorld(true);
    this.grip.copy(hand.matrixWorld).invert().multiply(world);
    this.gripInv.copy(this.grip).invert();
    this.paddle.removeFromParent();
    hand.add(this.paddle);
    this.grip.decompose(this.paddle.position, this.paddle.quaternion, this.paddle.scale);
    this.root.matrix.copy(saved);
    this.root.matrix.decompose(this.root.position, this.root.quaternion, this.root.scale);
    this.root.updateMatrixWorld(true);
  }

  /** Polegar apoiado na face vermelha, indicador esticado no verso (preta). */
  private placeThumbAndIndex(): void {
    const r = this.rig;
    this.paddle.updateMatrixWorld(true);
    const m = this.paddle.matrixWorld;
    const u = new THREE.Vector3().setFromMatrixColumn(m, 1).normalize();
    const n = new THREE.Vector3().setFromMatrixColumn(m, 2).normalize();
    const x = new THREE.Vector3().setFromMatrixColumn(m, 0).normalize();
    const origin = new THREE.Vector3().setFromMatrixPosition(m);
    const f = r.handFrame('Right').f;
    const t1 = r.pos('RightHandThumb1');
    const thumbBase = origin.clone().addScaledVector(u, 0.05).addScaledVector(n, 0.013);
    const tx = thumbBase.clone().addScaledVector(x, 0.012);
    const tx2 = thumbBase.clone().addScaledVector(x, -0.012);
    r.aim(r.bone('RightHandThumb1'), r.bone('RightHandThumb4'), tx.distanceTo(t1) < tx2.distanceTo(t1) ? tx : tx2);
    const i1 = r.pos('RightHandIndex1');
    const cand = [1, -1].map((k) => origin.clone().addScaledVector(u, 0.085).addScaledVector(x, k * 0.045).addScaledVector(n, -0.013));
    const best = cand.sort((a, b) => b.clone().sub(i1).normalize().dot(f) - a.clone().sub(i1).normalize().dot(f))[0];
    r.aim(r.bone('RightHandIndex1'), r.bone('RightHandIndex4'), best);
  }

  /** Aplica a pose do quadro (IK completa). */
  applyPose(p: OpponentPose, dt = 0): void {
    if (!this.ready) return;
    const r = this.rig;
    this.t += dt;
    this.stepPhase += (Math.abs(p.velX) * dt) / 0.32;
    this.root.position.set(p.rootX, 0, p.rootZ);
    this.root.updateMatrixWorld(true);
    r.reset();
    const breathe = Math.sin(this.t * 1.7) * 0.006;
    const bob = Math.sin(this.t * 3.4) * 0.006;
    const moving = THREE.MathUtils.clamp(Math.abs(p.velX) / 1.2, 0, 1);

    // Quadril mais baixo (joelhos dobrados), balanço no sentido do movimento.
    const hips = r.bone('Hips');
    const hp = hips.getWorldPosition(new THREE.Vector3());
    hp.y -= 0.1 + p.crouch * 0.06 + p.reach * 0.05 - bob;
    hp.x += THREE.MathUtils.clamp(p.velX * 0.03, -0.05, 0.05);
    hips.position.copy(hips.parent!.worldToLocal(hp));
    hips.updateMatrixWorld(true);
    r.rotateWorld(hips, new THREE.Quaternion().setFromAxisAngle(UP, p.twist * 0.35));

    // Pernas: base um pouco mais larga que os ombros, passos laterais curtos.
    for (const [side, sx] of [['Left', 1], ['Right', -1]] as const) {
      const ph = this.stepPhase * Math.PI * 2 + (sx === 1 ? 0 : Math.PI);
      const lift = moving * Math.max(0, Math.sin(ph)) * 0.07;
      const slide = moving * Math.cos(ph) * 0.06 * Math.sign(p.velX || 1);
      const footTarget = this.local(sx * 0.31 + slide, 0.085 + lift, sx === 1 ? 0.04 : -0.03);
      const knee = this.local(sx * 0.42, 0.5, 0.6);
      r.twoBoneIK(`${side}UpLeg`, `${side}Leg`, `${side}Foot`, footTarget, knee);
    }

    // Tronco inclinado para a frente (mais quando precisa alcançar a bola) e girando com o golpe.
    const xAxis = new THREE.Vector3(1, 0, 0).transformDirection(this.root.matrixWorld);
    const lean = (name: string, a: number) => r.rotateWorld(r.bone(name), new THREE.Quaternion().setFromAxisAngle(xAxis, a));
    const yaw = (name: string, a: number) => r.rotateWorld(r.bone(name), new THREE.Quaternion().setFromAxisAngle(UP, a));
    lean('Spine', 0.16 + breathe + p.reach * 0.32);
    lean('Spine1', 0.08 + p.reach * 0.18);
    lean('Spine2', 0.04 - breathe + p.reach * 0.1);
    yaw('Spine', p.twist * 0.25);
    yaw('Spine1', p.twist * 0.25);
    yaw('Spine2', p.twist * 0.2);
    lean('Neck', -0.1 - p.reach * 0.2);
    lean('Head', -0.16 - p.reach * 0.25);

    // Cabeça acompanha a bola (limitada).
    if (p.lookAt) this.lookAt(p.lookAt);

    // Mão da raquete: a pose da lâmina define a pose da mão (pela pegada).
    const handTarget = paddleMatrixFromPose(p.paddle).multiply(this.gripInv);
    const hPos = new THREE.Vector3().setFromMatrixPosition(handTarget);
    const local = this.root.worldToLocal(hPos.clone());
    const forehand = local.x < 0.02;
    const pole = forehand ? this.local(-0.85, 0.75, -0.35) : this.local(-0.55, 0.95, 0.55);
    r.twoBoneIK('RightArm', 'RightForeArm', 'RightHand', hPos, pole);
    const hq = new THREE.Quaternion().setFromRotationMatrix(handTarget);
    r.setWorldQuaternion(r.bone('RightHand'), hq);
    this.wrapFingers();
    this.placeThumbAndIndex();

    // Mão livre: segura/lança a bola no saque; senão, equilíbrio.
    if (p.freeHand) {
      const target = p.freeHand.clone().add(new THREE.Vector3(0, -0.045, 0));
      r.twoBoneIK('LeftArm', 'LeftForeArm', 'LeftHand', target, this.local(0.8, 0.8, -0.3));
      r.orientHand('Left', this.dir(-0.15, 0.15, 1), this.dir(0, 1, 0));
      for (const f of ['Index', 'Middle', 'Ring', 'Pinky'] as const) r.curlFinger('Left', f, [0.12, 0.15, 0.1]);
    } else {
      const swing = -p.twist * 0.18;
      r.twoBoneIK('LeftArm', 'LeftForeArm', 'LeftHand', this.local(0.36 + swing * 0.3, 1.0, 0.3 + swing), this.local(0.8, 0.9, -0.2));
      r.orientHand('Left', this.dir(0.2, -0.1, 1), this.dir(-0.4, -0.3, 0.2));
      for (const f of ['Index', 'Middle', 'Ring', 'Pinky'] as const) r.curlFinger('Left', f, [0.35, 0.45, 0.3]);
      r.curlFinger('Left', 'Thumb', [0.15, 0.2, 0.1]);
    }
  }

  private lookAt(target: THREE.Vector3): void {
    const r = this.rig;
    const head = r.bone('Head');
    const hp = head.getWorldPosition(new THREE.Vector3());
    const to = target.clone().sub(hp);
    const local = to.clone().transformDirection(this.root.matrixWorld.clone().invert());
    const yawA = THREE.MathUtils.clamp(Math.atan2(local.x, local.z), -1.0, 1.0);
    const pitchA = THREE.MathUtils.clamp(Math.atan2(-local.y, Math.hypot(local.x, local.z)) - 0.25, -0.5, 0.6);
    const xAxis = new THREE.Vector3(1, 0, 0).transformDirection(this.root.matrixWorld);
    r.rotateWorld(r.bone('Neck'), new THREE.Quaternion().setFromAxisAngle(UP, yawA * 0.45));
    r.rotateWorld(head, new THREE.Quaternion().setFromAxisAngle(UP, yawA * 0.45));
    r.rotateWorld(head, new THREE.Quaternion().setFromAxisAngle(xAxis, pitchA * 0.6));
  }

  /** Para testes e depuração: onde a lâmina de fato ficou depois da IK. */
  bladeCenterWorld(out = new THREE.Vector3()): THREE.Vector3 {
    this.paddle.updateMatrixWorld(true);
    return out.set(0, BLADE_CENTER_Y, 0).applyMatrix4(this.paddle.matrixWorld);
  }

  /** Raquete solta (sem mão), para quando o modelo não carregou. */
  placeLoosePaddle(pose: PaddlePose): void {
    applyPaddlePose(this.paddle, pose);
  }

  /** Chamado a cada quadro quando não há partida (menu): respiração e espera. */
  idle(dt: number): void {
    if (!this.ready) return;
    const base = this.defaultPose();
    base.rootX = this.root.position.x;
    base.rootZ = this.root.position.z;
    base.paddle = this.toWorldPose(readyPose(0, 0, 1));
    this.applyPose(base, dt);
  }

  side(): Side {
    return 'Right';
  }
}
