import * as THREE from 'three';
import { BALL, TABLE } from '../core/constants';
import { PALETTE } from './palette';

const TRAIL = 14;

/**
 * Bola com sombra (no tampo ou no chão), rastro discreto quando está rápida e
 * um anel curto no ponto de contato. Só desenha: a posição vem da física.
 */
export class BallView {
  readonly group = new THREE.Group();
  private readonly ball: THREE.Mesh;
  private readonly shadow: THREE.Mesh;
  private readonly trail: THREE.Line;
  private readonly trailPts: THREE.Vector3[] = [];
  private readonly flashes: { mesh: THREE.Mesh; age: number }[] = [];
  private readonly flashGeo = new THREE.RingGeometry(0.018, 0.026, 32);

  constructor() {
    const r = BALL.diameter / 2;
    this.ball = new THREE.Mesh(
      new THREE.SphereGeometry(r, 24, 16),
      new THREE.MeshStandardMaterial({ color: PALETTE.ball, roughness: 0.35, emissive: 0xffffff, emissiveIntensity: 0.22 }),
    );
    this.ball.castShadow = true;
    this.ball.name = 'Ball';
    const tex = makeShadowTexture();
    this.shadow = new THREE.Mesh(
      new THREE.PlaneGeometry(0.09, 0.09),
      new THREE.MeshBasicMaterial({ map: tex, transparent: true, depthWrite: false, opacity: 0.75 }),
    );
    this.shadow.rotation.x = -Math.PI / 2;
    this.shadow.renderOrder = 2;
    const geo = new THREE.BufferGeometry().setFromPoints(new Array(TRAIL).fill(0).map(() => new THREE.Vector3()));
    const colors = new Float32Array(TRAIL * 3);
    for (let i = 0; i < TRAIL; i++) {
      const k = i / (TRAIL - 1);
      colors.set([0.55 * k, 0.8 * k, 1.0 * k], i * 3);
    }
    geo.setAttribute('color', new THREE.BufferAttribute(colors, 3));
    this.trail = new THREE.Line(geo, new THREE.LineBasicMaterial({ vertexColors: true, transparent: true, opacity: 0.55, blending: THREE.AdditiveBlending, depthWrite: false }));
    this.trail.frustumCulled = false;
    this.group.add(this.ball, this.shadow, this.trail);
  }

  set visible(v: boolean) {
    this.group.visible = v;
  }

  /** Atualiza a posição (interpolada) e a velocidade atual da bola. */
  update(pos: THREE.Vector3, vel: THREE.Vector3, dt: number, showTrail: boolean): void {
    this.ball.position.copy(pos);
    // Sombra no tampo quando a bola está sobre a mesa; no chão, fora dela.
    const overTable = Math.abs(pos.x) <= TABLE.width / 2 && Math.abs(pos.z) <= TABLE.length / 2 && pos.y >= TABLE.height;
    const groundY = overTable ? TABLE.height + 0.0015 : 0.002;
    const h = Math.max(0, pos.y - groundY);
    this.shadow.position.set(pos.x, groundY, pos.z);
    const s = 1 + h * 1.6;
    this.shadow.scale.set(s, s, s);
    (this.shadow.material as THREE.MeshBasicMaterial).opacity = THREE.MathUtils.clamp(0.8 - h * 0.9, 0.08, 0.8);
    this.trailPts.push(pos.clone());
    if (this.trailPts.length > TRAIL) this.trailPts.shift();
    const fast = showTrail && vel.length() > 6;
    this.trail.visible = fast;
    if (fast) {
      const attr = this.trail.geometry.getAttribute('position') as THREE.BufferAttribute;
      for (let i = 0; i < TRAIL; i++) {
        const p = this.trailPts[Math.max(0, this.trailPts.length - TRAIL + i)] ?? pos;
        attr.setXYZ(i, p.x, p.y, p.z);
      }
      attr.needsUpdate = true;
    }
    for (let i = this.flashes.length - 1; i >= 0; i--) {
      const f = this.flashes[i];
      f.age += dt;
      const k = f.age / 0.28;
      f.mesh.scale.setScalar(1 + k * 3);
      (f.mesh.material as THREE.MeshBasicMaterial).opacity = Math.max(0, 0.9 * (1 - k));
      if (k >= 1) {
        this.group.remove(f.mesh);
        (f.mesh.material as THREE.Material).dispose();
        this.flashes.splice(i, 1);
      }
    }
  }

  /** Anel curto no ponto de contato (raquete ou mesa). */
  flash(point: THREE.Vector3, normal: THREE.Vector3, color = 0x9fe0ff): void {
    const mesh = new THREE.Mesh(this.flashGeo, new THREE.MeshBasicMaterial({ color, transparent: true, opacity: 0.9, blending: THREE.AdditiveBlending, depthWrite: false, side: THREE.DoubleSide }));
    mesh.position.copy(point);
    mesh.lookAt(point.clone().add(normal));
    this.group.add(mesh);
    this.flashes.push({ mesh, age: 0 });
  }

  clearTrail(): void {
    this.trailPts.length = 0;
  }
}

function makeShadowTexture(): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 64;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(32, 32, 2, 32, 32, 30);
  grad.addColorStop(0, 'rgba(0,0,0,0.9)');
  grad.addColorStop(1, 'rgba(0,0,0,0)');
  g.fillStyle = grad;
  g.fillRect(0, 0, 64, 64);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}
