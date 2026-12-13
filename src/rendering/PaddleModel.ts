import * as THREE from 'three';
import { PALETTE } from './palette';
import { loadModelCached } from './assets';
import type { PaddlePose } from '../ai/StrokeAnimator';

/**
 * Raquete em escala real (lâmina 15 x 15,8 cm, cabo anatômico de 10 cm,
 * borracha vermelha de um lado e preta do outro, regra 2.4.6), modelada no
 * Blender (raquete.glb). Origem no centro do cabo; +Y vai do cabo para a
 * ponta; a face vermelha aponta para +Z.
 */
export const PADDLE_URL = 'models/raquete.json';
/** Centro da lâmina medido a partir da origem do modelo (m). */
export const BLADE_CENTER_Y = 0.109;
export const BLADE_HALF_W = 0.075;
export const BLADE_HALF_H = 0.079;

export interface PaddleOptions {
  /** Cor da fita de borda. Na raquete do adversário ela brilha um pouco para ser vista de longe. */
  edgeColor?: number;
  edgeGlow?: number;
}

function edgeRing(opts: PaddleOptions): THREE.Mesh {
  const ring = new THREE.EllipseCurve(0, 0, BLADE_HALF_W + 0.0006, BLADE_HALF_H + 0.0006, 0, Math.PI * 2, false, 0);
  const pts = ring.getPoints(96).map((p) => new THREE.Vector3(p.x, p.y, 0));
  const geo = new THREE.TubeGeometry(new THREE.CatmullRomCurve3(pts, true), 96, 0.0034, 6, true);
  const color = opts.edgeColor ?? 0x1a1d24;
  const edge = new THREE.Mesh(geo, new THREE.MeshStandardMaterial({ color, emissive: color, emissiveIntensity: opts.edgeGlow ?? 0, roughness: 0.5 }));
  edge.position.y = BLADE_CENTER_Y;
  edge.name = 'PaddleEdge';
  return edge;
}

/** Raquete desenhada por código (usada só se o modelo não carregar). */
export function createProceduralPaddle(opts: PaddleOptions = {}): THREE.Group {
  const g = new THREE.Group();
  g.name = 'Paddle';
  const shape = new THREE.Shape();
  shape.absellipse(0, 0, BLADE_HALF_W, BLADE_HALF_H, 0, Math.PI * 2, false, 0);
  const bladeGeo = new THREE.ExtrudeGeometry(shape, { depth: 0.006, bevelEnabled: false, curveSegments: 48 });
  bladeGeo.translate(0, 0, -0.003);
  const wood = new THREE.MeshStandardMaterial({ color: PALETTE.paddleWood, roughness: 0.6 });
  const blade = new THREE.Mesh(bladeGeo, wood);
  blade.position.y = BLADE_CENTER_Y;
  const rubberGeo = new THREE.ShapeGeometry(shape, 48);
  const red = new THREE.Mesh(rubberGeo, new THREE.MeshStandardMaterial({ color: PALETTE.paddleRubberRed, roughness: 0.45 }));
  red.position.set(0, BLADE_CENTER_Y, 0.0035);
  const black = new THREE.Mesh(rubberGeo, new THREE.MeshStandardMaterial({ color: PALETTE.paddleRubberBlack, roughness: 0.4, side: THREE.BackSide }));
  black.position.set(0, BLADE_CENTER_Y, -0.0035);
  const handle = new THREE.Mesh(new THREE.BoxGeometry(0.03, 0.1, 0.024), wood);
  g.add(blade, red, black, handle, edgeRing(opts));
  g.traverse((o) => {
    if ((o as THREE.Mesh).isMesh) (o as THREE.Mesh).castShadow = true;
  });
  return g;
}

/** Carrega o modelo da raquete e devolve uma instância nova (com a fita de borda). */
export async function loadPaddle(opts: PaddleOptions = {}): Promise<THREE.Group> {
  const gltf = await loadModelCached(PADDLE_URL);
  const g = new THREE.Group();
  g.name = 'Paddle';
  const model = gltf.scene.clone(true);
  model.traverse((o) => {
    const m = o as THREE.Mesh;
    if (m.isMesh) {
      m.castShadow = true;
      m.material = (m.material as THREE.Material).clone();
      const mat = m.material as THREE.MeshPhysicalMaterial;
      // Borracha vermelha um pouco emissiva para ser lida no escuro da arena.
      if (/vermelha/i.test(mat.name)) {
        mat.emissive = new THREE.Color(PALETTE.paddleRubberRed);
        mat.emissiveIntensity = 0.16;
      }
    }
  });
  g.add(model, edgeRing(opts));
  return g;
}

const _m = new THREE.Matrix4();
const _x = new THREE.Vector3();
const _u = new THREE.Vector3();
const _n = new THREE.Vector3();

/** Matriz de mundo da raquete para que o centro da lâmina fique na pose dada. */
export function paddleMatrixFromPose(pose: PaddlePose, out = new THREE.Matrix4()): THREE.Matrix4 {
  _n.copy(pose.normal).normalize();
  _u.copy(pose.up).addScaledVector(_n, -pose.up.dot(_n)).normalize();
  _x.crossVectors(_u, _n);
  out.makeBasis(_x, _u, _n);
  const origin = pose.center.clone().addScaledVector(_u, -BLADE_CENTER_Y);
  out.setPosition(origin);
  return out;
}

/** Coloca um objeto de raquete (sem pai, ou com pai na origem) na pose dada. */
export function applyPaddlePose(obj: THREE.Object3D, pose: PaddlePose): void {
  paddleMatrixFromPose(pose, _m);
  _m.decompose(obj.position, obj.quaternion, obj.scale);
}

/**
 * Raquete "fantasma" (translúcida) quando ela não pode bater na bola:
 * centralizando, sem rastreamento, confiança baixa ou imagem atrasada. Na
 * primeira vez os materiais viram cópias só desta raquete (a do adversário
 * usa o mesmo modelo e não pode ficar translúcida junto).
 */
export function setPaddleGhost(obj: THREE.Object3D, ghost: boolean): void {
  if (!obj.userData.ownMaterials) {
    obj.traverse((o) => {
      const mesh = o as THREE.Mesh;
      if (!mesh.isMesh) return;
      mesh.material = Array.isArray(mesh.material) ? mesh.material.map((m) => m.clone()) : mesh.material.clone();
    });
    obj.userData.ownMaterials = true;
  }
  if ((obj.userData.ghost ?? false) === ghost) return;
  obj.userData.ghost = ghost;
  obj.traverse((o) => {
    const mesh = o as THREE.Mesh;
    if (!mesh.isMesh) return;
    for (const m of Array.isArray(mesh.material) ? mesh.material : [mesh.material]) {
      const u = m.userData as { baseOpacity?: number; baseTransparent?: boolean; baseDepthWrite?: boolean };
      if (u.baseOpacity === undefined) {
        u.baseOpacity = m.opacity;
        u.baseTransparent = m.transparent;
        u.baseDepthWrite = m.depthWrite;
      }
      m.transparent = ghost || !!u.baseTransparent;
      m.opacity = ghost ? 0.35 * u.baseOpacity : u.baseOpacity;
      m.depthWrite = ghost ? false : !!u.baseDepthWrite;
      m.needsUpdate = true;
    }
  });
}
