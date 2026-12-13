import { h, silver } from './dom';
import type { ScoreSnapshot } from '../game/types';
import type { Player } from '../game/Referee';

export interface TrackingStatus {
  camera: 'ok' | 'warn' | 'bad';
  body: 'ok' | 'warn' | 'bad';
  paddle: 'ok' | 'warn' | 'bad';
  fps: number;
  latencyMs: number;
  message: string | null;
  /** Texto do indicador da câmera (quadros da câmera e da análise); sem ele, mostra a análise. */
  chip?: string;
}

/**
 * HUD da partida: só o essencial. Placar de duas linhas no canto (estilo
 * BLACKOUTZ), pílula no topo com o modo, estado do rastreamento quando a
 * câmera está em uso e mensagens de ponto.
 */
export class Hud {
  readonly el: HTMLElement;
  private pill: HTMLElement;
  private rows: Record<Player, { bar: HTMLElement; name: HTMLElement; games: HTMLElement; points: HTMLElement }>;
  private msg: HTMLElement;
  private hint: HTMLElement;
  private alert: HTMLElement;
  private track: HTMLElement;
  private chips: { camera: HTMLElement; body: HTMLElement; paddle: HTMLElement; net: HTMLElement };
  readonly pip: HTMLCanvasElement;
  private msgTimer = 0;
  readonly pauseBtn: HTMLButtonElement;

  constructor(names: Record<Player, string>, pill: string, assistLabel: string | null) {
    this.pill = h('div', { class: 'pill' }, h('span', {}, pill, assistLabel ? h('span', { class: 'assist' }, ` · ${assistLabel}`) : null));
    const row = (p: Player, accent: boolean) => {
      const bar = h('div', { class: 'bar' });
      const name = h('div', { class: 'k' }, names[p]);
      const games = h('div', { class: 'v' }, '0');
      const points = h('div', { class: `v ${accent ? 'accent' : ''}` }, h('span', {}, '0'));
      return { el: h('div', { class: 'row' }, bar, name, games, points), bar, name, games, points };
    };
    const a = row('near', true);
    const b = row('far', true);
    this.rows = { near: a, far: b };
    const board = h('div', { class: 'board', 'aria-label': 'Placar', role: 'status' }, a.el, b.el);
    this.msg = h('div', { class: 'msg', 'aria-live': 'polite' });
    this.hint = h('div', { class: 'hint' });
    this.hint.style.display = 'none';
    this.alert = h('div', { class: 'alert', role: 'alert' });
    const chip = (label: string) => h('div', { class: 'chip' }, h('span', { class: 'dot' }), h('span', {}, label));
    this.chips = { camera: chip('Câmera'), body: chip('Corpo'), paddle: chip('Raquete'), net: chip('Conexão') };
    this.track = h('div', { class: 'track' });
    this.pip = h('canvas', { class: 'pip', width: 320, height: 180 });
    this.pauseBtn = h('button', { class: 'back-btn pause-btn', 'aria-label': 'Pausar' }, h('span', {}, 'PAUSA  ·  ESC'));
    this.el = h('div', { class: 'hud' }, this.pill, board, this.track, this.alert, this.msg, this.hint, this.pip, this.pauseBtn);
  }

  setScore(s: ScoreSnapshot, showGames = true): void {
    for (const p of ['near', 'far'] as const) {
      const r = this.rows[p];
      (r.points.firstChild as HTMLElement).textContent = String(s.points[p]);
      r.games.textContent = showGames ? String(s.games[p]) : '';
      r.games.style.display = showGames ? '' : 'none';
      r.bar.classList.toggle('on', s.server === p);
    }
  }

  setNames(names: Record<Player, string>): void {
    this.rows.near.name.textContent = names.near;
    this.rows.far.name.textContent = names.far;
  }

  /** Placar do treino: uma linha de contagem no lugar do placar oficial. */
  setTraining(label: string, a: number, b: number): void {
    this.rows.near.name.textContent = label;
    (this.rows.near.points.firstChild as HTMLElement).textContent = String(a);
    this.rows.near.games.textContent = '';
    this.rows.near.games.style.display = 'none';
    this.rows.far.name.textContent = 'Total';
    (this.rows.far.points.firstChild as HTMLElement).textContent = String(b);
    this.rows.far.games.style.display = 'none';
    this.rows.near.bar.classList.remove('on');
    this.rows.far.bar.classList.remove('on');
  }

  flash(big: string, small = '', ms = 1600): void {
    clearTimeout(this.msgTimer);
    this.msg.replaceChildren(silver(big, 'big'), small ? h('span', { class: 'small' }, small) : '');
    this.msg.classList.remove('show');
    void this.msg.offsetWidth;
    this.msg.classList.add('show');
    this.msgTimer = window.setTimeout(() => this.msg.replaceChildren(), ms);
  }

  setHint(text: string | null): void {
    this.hint.style.display = text ? '' : 'none';
    if (text) this.hint.textContent = text;
  }

  setAlert(text: string | null): void {
    this.alert.classList.toggle('on', !!text);
    this.alert.textContent = text ?? '';
  }

  /** Mostra os indicadores de rastreamento (só no modo câmera). */
  setTracking(t: TrackingStatus | null): void {
    if (!t) {
      this.track.replaceChildren();
      return;
    }
    if (!this.track.childElementCount) this.track.append(this.chips.camera, this.chips.body, this.chips.paddle);
    const set = (c: HTMLElement, st: 'ok' | 'warn' | 'bad', text?: string) => {
      (c.firstChild as HTMLElement).className = `dot ${st}`;
      if (text) (c.lastChild as HTMLElement).textContent = text;
    };
    set(this.chips.camera, t.camera, t.chip ?? `Câmera ${Math.round(t.fps)} fps · ${Math.round(t.latencyMs)} ms`);
    set(this.chips.body, t.body);
    set(this.chips.paddle, t.paddle);
    this.setAlert(t.message);
  }

  setConnection(state: 'ok' | 'warn' | 'bad', text: string): void {
    if (!this.chips.net.isConnected) this.track.append(this.chips.net);
    (this.chips.net.firstChild as HTMLElement).className = `dot ${state}`;
    (this.chips.net.lastChild as HTMLElement).textContent = text;
  }

  showPip(on: boolean): void {
    this.pip.classList.toggle('on', on);
  }
}
