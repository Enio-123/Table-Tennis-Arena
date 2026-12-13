import { FIXED_DT } from '../core/constants';
import { FixedLoop } from '../core/FixedLoop';
import { PerfMonitor } from '../core/PerfMonitor';
import { AdaptiveResolution } from '../core/AdaptiveResolution';
import { RenderingEngine } from '../rendering/RenderingEngine';
import { AudioEngine } from '../audio/AudioEngine';
import { PlayerModel } from '../ai/PlayerModel';
import { MatchHistory, type MatchRecord } from '../analysis/History';
import { SettingsStore, type Settings } from './Settings';
import { Session, type LocalDriverFactory, type SessionConfig } from './Session';
import { h } from '../ui/dom';
import {
  creditsScreen,
  errorScreen,
  historyScreen,
  installTooltips,
  loadingScreen,
  menuScreen,
  pauseOverlay,
  playScreen,
  reportScreen,
  settingsScreen,
  statsScreen,
  trainingScreen,
  wireSounds,
  type MenuId,
  type PlaySetup,
  type TrainingSetup,
} from '../ui/screens';
import type { Player } from '../game/Referee';
import type { Room, StartInfo } from '../net/Room';
import type { OnlineChoice } from '../ui/roomsScreen';

export const VERSION = 'v1.3.1';

/** Pontos de extensão: câmera/calibração e salas online entram aqui. */
export interface AppModules {
  cameraFactory(app: App): LocalDriverFactory | null;
  isCalibrated(): boolean;
  showCalibration(app: App, then: (() => void) | null): void;
  showRooms(app: App): void;
  listCameras(): Promise<{ id: string; label: string }[]>;
  /** Linha da câmera para o painel de desempenho (null com a câmera desligada). */
  cameraStats?(): string | null;
}

/**
 * Controlador do aplicativo: telas, troca menu/arena com fade preto, laço de
 * passo fixo, configurações, histórico e a partida em andamento.
 */
export class App {
  readonly settings = new SettingsStore();
  readonly history = new MatchHistory();
  readonly audio = new AudioEngine();
  readonly playerModel = PlayerModel.load();
  readonly rendering: RenderingEngine;
  session: Session | null = null;
  private readonly loop: FixedLoop;
  private readonly perf = new PerfMonitor();
  private readonly adaptive = new AdaptiveResolution();
  private perfEl: HTMLElement | null = null;
  private steps = 0;
  private overlay: HTMLElement | null = null;
  private lastPlay: PlaySetup;
  private lastTraining: TrainingSetup;
  private lastConfig: SessionConfig | null = null;
  /** Hook por quadro para módulos (ex.: prévia da calibração). */
  frameHooks = new Set<(dt: number) => void>();
  modules: AppModules | null = null;
  /** Sala privada aberta (continua aberta entre as partidas). */
  room: Room | null = null;
  onlineChoice: OnlineChoice;
  /** Para de desenhar a cena 3D (calibração). */
  scenePaused = false;
  /** Limpeza da tela da sala quando outra tela entra no lugar. */
  onRoomScreenLeave: (() => void) | null = null;

  constructor(readonly canvas: HTMLCanvasElement, readonly uiRoot: HTMLElement, private readonly fadeEl: HTMLElement) {
    this.rendering = new RenderingEngine(canvas);
    const s = this.settings.get();
    this.applySettings(s);
    this.settings.onChange((v) => this.applySettings(v));
    this.lastPlay = { difficulty: s.difficulty, bestOf: s.bestOf, firstServer: 'sorteio', control: s.control, assist: s.assist, cameraMode: s.cameraMode };
    this.lastTraining = { mode: 'maquina', machine: { spin: 'topspin', speed: 'media', placement: 'aleatorio' }, difficulty: s.difficulty, control: s.control, cameraMode: s.cameraMode };
    this.onlineChoice = { control: s.control, assist: s.assist, bestOf: s.bestOf, first: 'sorteio' };
    this.loop = new FixedLoop({
      dt: FIXED_DT,
      maxStepsPerFrame: 24,
      step: (dt) => {
        this.session?.step(dt);
        this.steps++;
      },
      render: (alpha, frameMs) => this.renderFrame(alpha, frameMs),
    });
    window.addEventListener('resize', () => this.rendering.resize());
    const unlock = () => this.audio.unlock();
    window.addEventListener('pointerdown', unlock, { capture: true });
    window.addEventListener('keydown', unlock, { capture: true });
    window.addEventListener('keydown', (e) => {
      if (e.key === 'F3') {
        e.preventDefault();
        this.settings.set('showPerf', !this.settings.get().showPerf);
      }
    });
    wireSounds(uiRoot, (n) => this.audio.play(n));
    installTooltips();
  }

  private applySettings(s: Settings): void {
    if (this.rendering.getQuality() !== s.quality) this.rendering.setQuality(s.quality);
    if (!s.autoResolution && this.adaptive.scale !== 1) {
      this.adaptive.reset();
      this.rendering.setResolutionScale(1);
    }
    this.rendering.setFov(s.fov);
    this.audio.setVolumes({ master: s.volumeMaster, effects: s.volumeEffects, ui: s.volumeUi });
    if (s.showPerf && !this.perfEl) {
      this.perfEl = h('div', { class: 'perf' });
      document.body.append(this.perfEl);
    } else if (!s.showPerf && this.perfEl) {
      this.perfEl.remove();
      this.perfEl = null;
    }
  }

  private renderFrame(alpha: number, frameMs: number): void {
    const dt = Math.min(0.05, frameMs / 1000);
    this.perf.push(frameMs);
    for (const fn of this.frameHooks) fn(dt);
    // Na calibração a cena 3D fica parada atrás da tela: sobra placa de vídeo para a câmera.
    if (this.scenePaused && !this.session) return;
    if (this.settings.get().autoResolution) {
      const sc = this.adaptive.push(frameMs);
      if (sc !== null) this.rendering.setResolutionScale(sc);
    }
    if (this.session) this.session.frame(dt, alpha);
    else this.rendering.updateMenu(dt);
    this.rendering.render();
    if (this.perfEl) {
      const info = this.rendering.renderer.info;
      this.perfEl.textContent = `${this.perf.fps.toFixed(0)} FPS  ${this.perf.frameMs.toFixed(1)} ms\nfísica 240 Hz  passos ${this.steps}\ndesenhos ${info.render.calls}  triângulos ${info.render.triangles}\nqualidade ${this.rendering.getQuality()}  resolução ${Math.round(this.rendering.resolutionScale * 100)}%`;
      const cam = this.modules?.cameraStats?.();
      if (cam) this.perfEl.textContent += `\n${cam}`;
    }
  }

  async boot(): Promise<void> {
    this.mount(loadingScreen('Carregando atleta e raquete'));
    this.fadeIn();
    this.loop.start();
    try {
      await this.rendering.loadAssets();
    } catch (err) {
      console.error(err);
      this.mount(errorScreen('Não foi possível carregar o atleta 3D', 'Verifique a conexão e recarregue a página. Detalhe: ' + String((err as Error)?.message ?? err), [{ label: 'Recarregar', run: () => location.reload() }]));
      return;
    }
    await this.fade(() => this.showMenu());
  }

  mount(el: HTMLElement): void {
    const leave = this.onRoomScreenLeave;
    this.onRoomScreenLeave = null;
    leave?.();
    this.overlay = null;
    // Tela de dados com fundo opaco: não precisa desenhar a cena 3D atrás (a calibração controla isso sozinha).
    if (el.classList.contains('data')) this.scenePaused = true;
    else if (!el.classList.contains('calib')) this.scenePaused = false;
    this.uiRoot.replaceChildren(el);
    const first = el.querySelector<HTMLElement>('.btn-main, .btn, button');
    first?.focus({ preventScroll: true });
  }

  toast(text: string): void {
    const t = h('div', { class: 'toast', role: 'status' }, text);
    this.uiRoot.append(t);
    setTimeout(() => t.remove(), 3200);
  }

  private fadeIn(): void {
    requestAnimationFrame(() => this.fadeEl.classList.add('out'));
  }

  /** Fade preto: escurece, troca o conteúdo, clareia. */
  async fade(action: () => void | Promise<void>): Promise<void> {
    this.fadeEl.classList.remove('out');
    await new Promise((r) => setTimeout(r, 430));
    await action();
    await new Promise((r) => requestAnimationFrame(() => r(null)));
    this.fadeEl.classList.add('out');
  }

  // ------------------------------------------------------------ Telas

  showMenu(): void {
    if (this.rendering.getView() !== 'menu') this.rendering.setView('menu');
    const s = this.settings.get();
    const sum = this.history.summary();
    this.mount(
      menuScreen(
        { wins: sum.wins, losses: sum.losses, streak: sum.streak, accuracy: sum.accuracy, calibrated: this.modules?.isCalibrated() ?? false, control: s.control, difficulty: s.difficulty, version: VERSION },
        (id) => this.go(id),
      ),
    );
  }

  go(id: MenuId): void {
    const back = () => this.showMenu();
    switch (id) {
      case 'jogar':
        this.mount(
          playScreen(this.lastPlay, this.modules?.isCalibrated() ?? false, back, (p) => {
            this.lastPlay = p;
            this.settings.set('difficulty', p.difficulty);
            this.settings.set('bestOf', p.bestOf);
            this.settings.set('control', p.control);
            this.settings.set('assist', p.assist);
            this.settings.set('cameraMode', p.cameraMode);
            this.lastTraining = { ...this.lastTraining, cameraMode: p.cameraMode };
            const first: Player = p.firstServer === 'eu' ? 'near' : p.firstServer === 'adversario' ? 'far' : Math.random() < 0.5 ? 'near' : 'far';
            this.startSession({ kind: 'ia', control: p.control, difficulty: p.difficulty, bestOf: p.bestOf, firstServer: first, assist: p.assist });
          }),
        );
        break;
      case 'treino':
        this.mount(
          trainingScreen(this.lastTraining, back, (t) => {
            this.lastTraining = t;
            this.settings.set('control', t.control);
            this.settings.set('cameraMode', t.cameraMode);
            this.lastPlay = { ...this.lastPlay, cameraMode: t.cameraMode };
            const kind = t.mode === 'maquina' ? 'maquina' : t.mode === 'saque' ? 'saque' : 'rally';
            this.startSession({ kind, control: t.control, difficulty: t.difficulty, bestOf: 1, firstServer: 'near', machine: t.machine, assist: this.settings.get().assist });
          }),
        );
        break;
      case 'salas':
        if (this.modules) this.modules.showRooms(this);
        break;
      case 'calibracao':
        if (this.modules) this.modules.showCalibration(this, null);
        break;
      case 'historico':
        this.showHistory();
        break;
      case 'estatisticas':
        this.mount(statsScreen(this.history.list(), this.history.summary(), back));
        break;
      case 'config':
        void this.showSettings();
        break;
      case 'creditos':
        this.mount(creditsScreen(back));
        break;
    }
  }

  /** Troca para o modo mouse (quando a câmera não está disponível) e abre a tela de jogo. */
  useMouse(): void {
    this.settings.set('control', 'mouse');
    this.lastPlay = { ...this.lastPlay, control: 'mouse' };
    this.lastTraining = { ...this.lastTraining, control: 'mouse' };
    this.go('jogar');
  }

  showHistory(): void {
    this.mount(
      historyScreen(
        this.history.list(),
        () => this.showMenu(),
        (id) => {
          const rec = this.history.get(id);
          if (rec) this.mount(reportScreen(rec, () => this.showHistory(), null));
        },
        () => {
          this.history.clear();
          this.toast('Histórico apagado.');
          this.showHistory();
        },
      ),
    );
  }

  async showSettings(): Promise<void> {
    const cams = (await this.modules?.listCameras().catch(() => [])) ?? [];
    this.mount(
      settingsScreen(this.settings.get(), cams, () => this.showMenu(), (k, v) => {
        this.settings.set(k, v);
        // As telas Jogar e Treino abrem com o que foi escolhido aqui.
        const s = this.settings.get();
        this.lastPlay = { ...this.lastPlay, control: s.control, assist: s.assist, cameraMode: s.cameraMode };
        this.lastTraining = { ...this.lastTraining, control: s.control, cameraMode: s.cameraMode };
      }),
    );
  }

  // ------------------------------------------------------------ Partida

  /** Guarda a sala aberta e começa a partida quando o anfitrião mandar. */
  setRoom(room: Room): void {
    this.room = room;
    room.onStart((info) => {
      if (this.room === room) this.startOnline(room, info);
    });
  }

  private startOnline(room: Room, info: StartInfo): void {
    if (this.session) return;
    const c = this.onlineChoice;
    const calibrated = this.modules?.isCalibrated() ?? false;
    const control: 'camera' | 'mouse' = c.control === 'camera' && calibrated ? 'camera' : 'mouse';
    const firstServer: Player = (room.role === 'host') === info.hostServes ? 'near' : 'far';
    this.startSession({ kind: 'online', control, difficulty: this.settings.get().difficulty, bestOf: info.bestOf, firstServer, assist: c.assist }, { room, info });
  }

  startSession(cfg: SessionConfig, online: { room: Room; info: StartInfo } | null = null): void {
    this.adaptive.hold(3);
    if (cfg.control === 'camera' && this.modules && !this.modules.isCalibrated()) {
      this.modules.showCalibration(this, () => this.startSession(cfg));
      return;
    }
    const factory = cfg.control === 'camera' ? (this.modules?.cameraFactory(this) ?? null) : null;
    if (cfg.control === 'camera' && !factory) {
      this.mount(errorScreen('Câmera indisponível', 'Não foi possível usar a câmera agora. Faça a calibração de novo ou jogue com o mouse.', [{ label: 'Voltar', run: () => this.showMenu() }]));
      return;
    }
    if (!online) this.lastConfig = cfg;
    void this.fade(() => {
      this.endSession();
      const session = new Session(
        cfg,
        this.rendering,
        this.audio,
        this.settings.get(),
        this.playerModel,
        this.canvas,
        {
          onFinish: (rec) => this.onFinish(rec),
          onPause: () => this.togglePause(),
          onAbort: (reason) => {
            this.toast(reason);
            this.quit(() => this.modules?.showRooms(this));
          },
        },
        factory,
        online,
      );
      this.session = session;
      this.mount(session.hud.el);
      session.start();
    });
  }

  private endSession(): void {
    if (!this.session) return;
    this.session.dispose();
    this.session = null;
  }

  togglePause(): void {
    const s = this.session;
    if (!s) return;
    if (this.overlay) {
      this.resume();
      return;
    }
    s.pause(true);
    this.audio.play('back');
    const recenter = s.cfg.control === 'camera' ? [{ label: 'Centralizar raquete', run: () => (s.recenter(), this.resume()) }] : [];
    const items = s.online
      ? [
          { label: 'CONTINUAR', run: () => this.resume(), main: true },
          ...recenter,
          {
            label: 'Sair da partida',
            run: () => {
              s.online?.quit();
              this.quit(() => this.modules?.showRooms(this));
            },
          },
        ]
      : [
      { label: 'CONTINUAR', run: () => this.resume(), main: true },
      ...recenter,
      ...(s.cfg.control === 'camera' && this.modules ? [{ label: 'Recalibrar câmera', run: () => this.quit(() => this.modules!.showCalibration(this, this.lastConfig ? () => this.startSession(this.lastConfig!) : null)) }] : []),
      { label: 'Recomeçar', run: () => this.quit(() => this.lastConfig && this.startSession(this.lastConfig), false) },
      { label: 'Sair para o menu', run: () => this.quit(() => this.showMenu()) },
        ];
    this.overlay = pauseOverlay(items, () => this.resume());
    this.uiRoot.append(this.overlay);
    this.overlay.querySelector<HTMLElement>('button')?.focus();
  }

  private resume(): void {
    this.overlay?.remove();
    this.overlay = null;
    this.session?.pause(false);
  }

  /** Sai da partida no meio: salva no histórico se já houve jogo. */
  quit(next: () => void, save = true): void {
    const s = this.session;
    if (!s) return next();
    const rec = s.finish('quit');
    if (rec && save) this.history.add(rec);
    void this.fade(() => {
      this.endSession();
      this.rendering.setView('menu');
      next();
    });
  }

  private onFinish(rec: MatchRecord): void {
    this.history.add(rec);
    const cfg = this.lastConfig;
    void this.fade(() => {
      this.endSession();
      this.rendering.setView('menu');
      if (rec.kind === 'online') this.mount(reportScreen(rec, () => this.showMenu(), () => this.modules?.showRooms(this), 'VOLTAR PARA A SALA'));
      else this.mount(reportScreen(rec, () => this.showMenu(), cfg ? () => this.startSession(cfg) : null));
    });
  }
}
