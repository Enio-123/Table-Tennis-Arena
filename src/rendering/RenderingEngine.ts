import * as THREE from 'three';
import { EffectComposer } from 'three/examples/jsm/postprocessing/EffectComposer.js';
import { RenderPass } from 'three/examples/jsm/postprocessing/RenderPass.js';
import { UnrealBloomPass } from 'three/examples/jsm/postprocessing/UnrealBloomPass.js';
import { OutputPass } from 'three/examples/jsm/postprocessing/OutputPass.js';
import { PLAYER_VIEW, TABLE } from '../core/constants';
import { PALETTE } from './palette';
import { createNeonFloor } from './NeonFloor';
import { createTable } from './TableModel';
import { HumanOpponent, OPPONENT_VARIANTS, type OpponentVariant } from './humanoid/HumanOpponent';
import { OpponentAnimator, type OpponentFrameInput } from './humanoid/OpponentAnimator';
import { applyPaddlePose, createProceduralPaddle, loadPaddle, setPaddleGhost } from './PaddleModel';
import { BallView } from './BallView';
import type { PaddlePose } from '../ai/StrokeAnimator';

export type Quality = 'baixa' | 'media' | 'alta';
export type View = 'menu' | 'arena';

/**
 * Cenário da arena (primeira pessoa) e palco do menu (atleta no pedestal).
 * Só desenha: não conhece regras, física nem rastreamento.
 */
export class RenderingEngine {
  readonly scene = new THREE.Scene();
  readonly menuScene = new THREE.Scene();
  readonly camera: THREE.PerspectiveCamera;
  readonly menuCamera: THREE.PerspectiveCamera;
  readonly renderer: THREE.WebGLRenderer;
  readonly opponent = new HumanOpponent();
  readonly animator = new OpponentAnimator(this.opponent);
  readonly ball = new BallView();
  playerPaddle: THREE.Group = createProceduralPaddle({ edgeColor: 0x2b3446, edgeGlow: 0.25 });
  private composer: EffectComposer;
  private renderPass: RenderPass;
  private bloom: UnrealBloomPass;
  private quality: Quality = 'alta';
  private resScale = 1;
  private view: View = 'menu';
  private pedestalRing!: THREE.Mesh;
  private pedestalPool!: THREE.Mesh;
  private menuTime = 0;
  private baseFov = 62;
  /** Deslocamento lateral da câmera (cabeça do jogador rastreada). */
  private headOffset = new THREE.Vector3();
  readonly cameraHome: THREE.Vector3;

  constructor(private readonly canvas: HTMLCanvasElement) {
    this.renderer = new THREE.WebGLRenderer({ canvas, antialias: true, powerPreference: 'high-performance', preserveDrawingBuffer: false });
    this.renderer.setClearColor(PALETTE.background, 1);
    this.renderer.shadowMap.enabled = true;
    this.renderer.shadowMap.type = THREE.PCFShadowMap;
    this.renderer.toneMapping = THREE.ACESFilmicToneMapping;
    this.renderer.toneMappingExposure = 1.0;

    this.scene.background = new THREE.Color(PALETTE.background);
    this.scene.fog = new THREE.FogExp2(PALETTE.background, 0.035);
    this.menuScene.background = new THREE.Color(0x000000);

    const playerZ = TABLE.length / 2 + PLAYER_VIEW.distanceFromEdge;
    this.cameraHome = new THREE.Vector3(0, PLAYER_VIEW.eyeHeight, playerZ);
    this.camera = new THREE.PerspectiveCamera(this.baseFov, 1, 0.02, 80);
    this.camera.position.copy(this.cameraHome);
    this.camera.lookAt(0, 0.74, 0.1);

    this.menuCamera = new THREE.PerspectiveCamera(34, 1, 0.05, 60);

    this.buildArena();
    this.buildMenuStage();

    this.composer = new EffectComposer(this.renderer);
    this.renderPass = new RenderPass(this.menuScene, this.menuCamera);
    this.composer.addPass(this.renderPass);
    this.bloom = new UnrealBloomPass(new THREE.Vector2(1, 1), 0.28, 0.45, 0.9);
    this.composer.addPass(this.bloom);
    this.composer.addPass(new OutputPass());
    this.setView('menu');
    this.resize();
  }

  private buildArena(): void {
    this.scene.add(createNeonFloor());
    this.scene.add(createTable());
    this.scene.add(this.ball.group);
    this.ball.visible = false;
    this.playerPaddle.visible = false;
    this.scene.add(this.playerPaddle);

    // Luz: ambiente quase nula, luz principal fria de cima e contra-luzes azuis.
    this.scene.add(new THREE.HemisphereLight(0x5a7ab0, 0x000000, 0.35));
    const key = new THREE.SpotLight(PALETTE.lightKey, 18, 10, Math.PI / 4.2, 0.9, 1.4);
    key.position.set(-0.9, 4.4, 0.3);
    key.target.position.set(0, TABLE.height, 0);
    key.castShadow = true;
    key.shadow.mapSize.set(2048, 2048);
    key.shadow.bias = -0.0004;
    this.scene.add(key, key.target);
    for (const sx of [-1, 1]) {
      const rim = new THREE.PointLight(PALETTE.lightRim, 6, 7, 1.8);
      rim.position.set(sx * 2.4, 1.6, -2.2);
      this.scene.add(rim);
    }
    // Luz frontal suave no adversário, para ele não sumir no escuro.
    const opp = new THREE.SpotLight(PALETTE.lightKey, 6, 9, Math.PI / 6, 0.9, 1.2);
    opp.position.set(0, 2.6, 0.6);
    opp.target.position.set(0, 1.1, -(TABLE.length / 2 + 0.8));
    this.scene.add(opp, opp.target);
  }

  /**
   * Palco do menu, no estilo do lobby do x1: fundo preto total, um único
   * pedestal com anel de luz azul e uma poça de luz embaixo do atleta.
   */
  private buildMenuStage(): void {
    const s = this.menuScene;
    const ped = new THREE.Group();
    ped.position.set(0, 0, 0);
    const top = new THREE.Mesh(
      new THREE.CylinderGeometry(0.78, 0.84, 0.16, 96),
      new THREE.MeshStandardMaterial({ color: 0x0b0f18, roughness: 0.35, metalness: 0.6 }),
    );
    top.position.y = 0.08;
    top.receiveShadow = true;
    ped.add(top);
    this.pedestalRing = new THREE.Mesh(
      new THREE.TorusGeometry(0.79, 0.012, 12, 160),
      new THREE.MeshBasicMaterial({ color: 0x5fb4ff }),
    );
    this.pedestalRing.rotation.x = Math.PI / 2;
    this.pedestalRing.position.y = 0.161;
    ped.add(this.pedestalRing);
    const disc = new THREE.Mesh(
      new THREE.CircleGeometry(0.77, 96),
      new THREE.MeshStandardMaterial({ color: 0x0d1424, roughness: 0.5, metalness: 0.3, emissive: 0x0a2a66, emissiveIntensity: 0.35 }),
    );
    disc.rotation.x = -Math.PI / 2;
    disc.position.y = 0.1605;
    disc.receiveShadow = true;
    ped.add(disc);
    this.pedestalPool = new THREE.Mesh(
      new THREE.PlaneGeometry(5.5, 5.5),
      new THREE.MeshBasicMaterial({ map: radialTexture('rgba(70,140,255,0.55)', 'rgba(0,0,0,0)'), transparent: true, depthWrite: false, blending: THREE.AdditiveBlending }),
    );
    this.pedestalPool.rotation.x = -Math.PI / 2;
    this.pedestalPool.position.y = 0.002;
    ped.add(this.pedestalPool);
    s.add(ped);
    const spot = new THREE.SpotLight(0xd9ecff, 34, 9, Math.PI / 7.5, 0.55, 1.2);
    spot.position.set(0.4, 4.6, 1.4);
    spot.target.position.set(0, 1.0, 0);
    spot.castShadow = true;
    spot.shadow.mapSize.set(1024, 1024);
    s.add(spot, spot.target);
    const rim = new THREE.SpotLight(0x3d7bff, 26, 8, Math.PI / 6, 0.6, 1.2);
    rim.position.set(-1.2, 2.6, -2.2);
    rim.target.position.set(0, 1.1, 0);
    s.add(rim, rim.target);
    s.add(new THREE.HemisphereLight(0x284a8a, 0x000000, 0.25));
    this.menuCamera.position.set(-0.3, 1.32, 4.35);
    this.menuCamera.lookAt(-0.78, 0.98, 0);
  }

  /** Troca entre o palco do menu e a arena (o atleta muda de lugar junto). */
  setView(v: View): void {
    this.view = v;
    const root = this.opponent.root;
    root.removeFromParent();
    if (v === 'menu') {
      this.menuScene.add(root);
      root.position.set(0, 0.16, 0);
      root.rotation.set(0, -0.42, 0);
      this.renderPass.scene = this.menuScene;
      this.renderPass.camera = this.menuCamera;
      this.ball.visible = false;
      this.playerPaddle.visible = false;
    } else {
      this.scene.add(root);
      root.position.set(0, 0, -(TABLE.length / 2 + 0.78));
      root.rotation.set(0, 0, 0);
      this.renderPass.scene = this.scene;
      this.renderPass.camera = this.camera;
    }
    root.updateMatrixWorld(true);
  }

  getView(): View {
    return this.view;
  }

  /** Carrega o atleta e a raquete. Erros sobem para quem chamou (nada é escondido). */
  async loadAssets(variant: OpponentVariant = OPPONENT_VARIANTS[0]): Promise<void> {
    const paddle = loadPaddle({ edgeColor: 0x2b3446, edgeGlow: 0.25 })
      .then((p) => {
        p.visible = this.playerPaddle.visible;
        this.scene.remove(this.playerPaddle);
        this.playerPaddle = p;
        this.scene.add(p);
      })
      .catch(() => undefined);
    await this.opponent.load(variant);
    await paddle;
    if (this.view === 'menu') this.setView('menu');
  }

  setQuality(q: Quality): void {
    this.quality = q;
    this.renderer.shadowMap.enabled = q !== 'baixa';
    this.bloom.enabled = q !== 'baixa';
    this.applyPixelRatio();
  }

  /** Escala automática de resolução (1 = a resolução da qualidade escolhida). */
  setResolutionScale(scale: number): void {
    const v = THREE.MathUtils.clamp(scale, 0.4, 1);
    if (Math.abs(v - this.resScale) < 0.005) return;
    this.resScale = v;
    this.applyPixelRatio();
  }

  get resolutionScale(): number {
    return this.resScale;
  }

  private applyPixelRatio(): void {
    const q = this.quality;
    const dpr = Math.min(window.devicePixelRatio || 1, q === 'alta' ? 2 : q === 'media' ? 1.25 : 1);
    this.renderer.setPixelRatio(dpr * this.resScale);
    this.resize();
  }

  getQuality(): Quality {
    return this.quality;
  }

  setFov(fov: number): void {
    this.baseFov = fov;
    this.camera.fov = fov;
    this.camera.updateProjectionMatrix();
  }

  /** Câmera acompanha a cabeça do jogador (paralaxe), com limite. */
  setHeadOffset(x: number, y: number): void {
    this.headOffset.set(THREE.MathUtils.clamp(x, -0.6, 0.6), THREE.MathUtils.clamp(y, -0.25, 0.25), 0);
  }

  resize(): void {
    const w = this.canvas.clientWidth || window.innerWidth;
    const h = this.canvas.clientHeight || window.innerHeight;
    this.renderer.setSize(w, h, false);
    this.composer.setSize(w, h);
    for (const cam of [this.camera, this.menuCamera]) {
      cam.aspect = w / h;
      cam.updateProjectionMatrix();
    }
    // Em telas estreitas o atleta do menu vai para o centro, atrás dos botões.
    const narrow = w / h < 1.1;
    this.menuCamera.position.set(narrow ? 0 : -0.3, 1.32, narrow ? 5.6 : 4.35);
    this.menuCamera.lookAt(narrow ? 0 : -0.78, narrow ? 1.3 : 0.98, 0);
  }

  /** Quadro do menu: atleta respirando no pedestal, anel pulsando de leve. */
  updateMenu(dt: number): void {
    this.menuTime += dt;
    this.opponent.idle(dt);
    const pulse = 0.85 + Math.sin(this.menuTime * 1.6) * 0.15;
    (this.pedestalRing.material as THREE.MeshBasicMaterial).color.setRGB(0.37 * pulse, 0.7 * pulse, 1.0 * pulse);
  }

  /** Quadro da arena. */
  updateArena(input: {
    dt: number;
    opponent: OpponentFrameInput | null;
    playerPaddle: PaddlePose | null;
    ball: { pos: THREE.Vector3; vel: THREE.Vector3; visible: boolean } | null;
    trail: boolean;
  }): void {
    if (input.opponent) this.animator.update(input.opponent);
    if (input.playerPaddle) {
      applyPaddlePose(this.playerPaddle, input.playerPaddle);
      setPaddleGhost(this.playerPaddle, !!input.playerPaddle.ghost);
      this.playerPaddle.visible = true;
    } else this.playerPaddle.visible = false;
    if (input.ball && input.ball.visible) {
      this.ball.visible = true;
      this.ball.update(input.ball.pos, input.ball.vel, input.dt, input.trail);
    } else this.ball.visible = false;
    const target = this.cameraHome.clone().add(this.headOffset);
    this.camera.position.lerp(target, 1 - Math.exp(-input.dt * 10));
    this.camera.lookAt(this.headOffset.x * 0.35, 0.74 + this.headOffset.y * 0.3, 0.1);
  }

  render(): void {
    this.composer.render();
  }
}

function radialTexture(inner: string, outer: string): THREE.Texture {
  const c = document.createElement('canvas');
  c.width = c.height = 256;
  const g = c.getContext('2d')!;
  const grad = g.createRadialGradient(128, 128, 8, 128, 128, 128);
  grad.addColorStop(0, inner);
  grad.addColorStop(0.35, inner.replace(/[\d.]+\)$/, '0.22)'));
  grad.addColorStop(1, outer);
  g.fillStyle = grad;
  g.fillRect(0, 0, 256, 256);
  const t = new THREE.CanvasTexture(c);
  t.colorSpace = THREE.SRGBColorSpace;
  return t;
}

