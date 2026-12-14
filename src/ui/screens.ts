import { h, silver, fmtDate, fmtDuration } from './dom';
import { PHONE_CAMERA_ID } from '../vision/CameraManager';
import type { Settings, ControlMode, AssistLevel, CameraMode } from '../app/Settings';
import type { MatchRecord } from '../analysis/History';
import type { MatchReport, MetricSource } from '../analysis/PerformanceAnalyzer';
import type { Difficulty } from '../ai/AIEngine';
import type { MachineConfig } from '../game/GameEngine';

export type Sfx = (name: 'hover' | 'click' | 'back') => void;
export type MenuId = 'jogar' | 'treino' | 'salas' | 'calibracao' | 'historico' | 'estatisticas' | 'config' | 'creditos';

export const DIFF_LABEL: Record<Difficulty, string> = {
  iniciante: 'Iniciante',
  intermediario: 'Intermediário',
  avancado: 'Avançado',
  profissional: 'Profissional',
};

export const STROKE_LABEL: Record<string, string> = {
  topspin: 'Topspin',
  backspin: 'Backspin',
  flat: 'Golpe chapado',
  sidespin: 'Sidespin',
  smash: 'Smash',
  block: 'Bloqueio',
  serve: 'Saque',
};

/** Liga sons de passar o mouse e de clique a todos os botões de uma tela. */
export function wireSounds(root: HTMLElement, sfx: Sfx): void {
  root.addEventListener('pointerover', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (b && !b.disabled && !(b as HTMLElement).dataset.hovered) {
      (b as HTMLElement).dataset.hovered = '1';
      sfx('hover');
    }
  });
  root.addEventListener('pointerout', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (b && !b.contains(e.relatedTarget as Node)) delete (b as HTMLElement).dataset.hovered;
  });
  root.addEventListener('click', (e) => {
    const b = (e.target as HTMLElement).closest('button');
    if (!b || b.disabled) return;
    sfx(b.classList.contains('back-btn') ? 'back' : 'click');
  });
}

/** Setas para cima/baixo navegam entre os botões de uma coluna. */
export function arrowNav(container: HTMLElement): void {
  container.addEventListener('keydown', (e) => {
    if (e.key !== 'ArrowDown' && e.key !== 'ArrowUp') return;
    const items = [...container.querySelectorAll<HTMLButtonElement>('button:not([disabled])')];
    const i = items.indexOf(document.activeElement as HTMLButtonElement);
    const next = items[(i + (e.key === 'ArrowDown' ? 1 : -1) + items.length) % items.length];
    next?.focus();
    e.preventDefault();
  });
}

export function seg<T extends string | number>(
  options: { value: T; label: string; disabled?: boolean }[],
  current: T,
  onPick: (v: T) => void,
): HTMLElement {
  const wrap = h('div', { class: 'seg', role: 'radiogroup' });
  for (const o of options) {
    const b = h('button', { role: 'radio', 'aria-checked': String(o.value === current), class: o.value === current ? 'on' : '', disabled: !!o.disabled }, h('span', {}, o.label));
    b.addEventListener('click', () => {
      for (const x of wrap.querySelectorAll('button')) {
        x.classList.remove('on');
        x.setAttribute('aria-checked', 'false');
      }
      b.classList.add('on');
      b.setAttribute('aria-checked', 'true');
      onPick(o.value);
    });
    wrap.append(b);
  }
  return wrap;
}

export function group(label: string, control: HTMLElement, note?: string | HTMLElement): HTMLElement {
  return h('div', { class: 'group' }, h('div', { class: 'label' }, label), control, note ? h('div', { class: 'note' }, note) : null);
}

export function subScreen(title: string, onBack: () => void, body: HTMLElement, actions?: HTMLElement, wide = false): HTMLElement {
  const back = h('button', { class: 'back-btn', 'aria-label': 'Voltar' }, h('span', {}, 'VOLTAR'));
  back.addEventListener('click', onBack);
  body.classList.add('body');
  if (wide) body.classList.add('wide');
  // Telas de dados (relatório, histórico, estatísticas) ocupam a largura toda: fundo escuro, sem o atleta atrás dos números.
  const el = h('div', { class: wide ? 'screen sub data' : 'screen sub dim' }, h('div', { class: 'head' }, back, h('h2', {}, silver(title))), body, actions ? h('div', { class: 'actions' }, actions) : null);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onBack();
    }
  });
  return el;
}

export function mainButton(label: string, small: string, onClick: () => void, disabled = false): HTMLButtonElement {
  const lines = small ? small.split('\n') : [];
  const smallEl = lines.length ? h('small', {}, ...lines.flatMap((l, i) => (i ? [h('br'), l] : [l]))) : null;
  const b = h('button', { class: 'btn-main', disabled }, h('span', { class: 'lbl' }, label), smallEl);
  b.addEventListener('click', onClick);
  return b;
}

// ---------------------------------------------------------------- Menu

export interface MenuData {
  wins: number;
  losses: number;
  streak: number;
  accuracy: number;
  calibrated: boolean;
  control: ControlMode;
  difficulty: Difficulty;
  version: string;
}

export function menuScreen(d: MenuData, go: (id: MenuId) => void): HTMLElement {
  const items: { id: MenuId; label: string; small?: string }[] = [
    { id: 'treino', label: 'Treino' },
    { id: 'salas', label: 'Salas privadas', small: '1 contra 1' },
    { id: 'calibracao', label: 'Calibração', small: d.calibrated ? 'Feita' : 'Pendente' },
    { id: 'historico', label: 'Histórico' },
    { id: 'estatisticas', label: 'Estatísticas' },
    { id: 'config', label: 'Configurações' },
    { id: 'creditos', label: 'Créditos' },
  ];
  const nav = h('nav', { class: 'menu-buttons', 'aria-label': 'Menu principal' });
  nav.append(mainButton('JOGAR', `Contra a IA\n${DIFF_LABEL[d.difficulty]}`, () => go('jogar')));
  for (const it of items) {
    const b = h('button', { class: 'btn' }, h('span', {}, it.label), it.small ? h('small', {}, it.small) : null);
    b.addEventListener('click', () => go(it.id));
    nav.append(b);
  }
  arrowNav(nav);
  const board = h(
    'aside',
    { class: 'board', 'aria-label': 'Seu retrospecto' },
    h('div', { class: 'row' }, h('div', { class: 'bar on' }), h('div', { class: 'k' }, 'Você'), h('div', { class: 'v accent' }, h('span', {}, String(d.wins)))),
    h('div', { class: 'row' }, h('div', { class: 'bar' }), h('div', { class: 'k' }, 'Adversários'), h('div', { class: 'v' }, String(d.losses))),
    h(
      'div',
      { class: 'row' },
      h('div', { class: 'bar' }),
      h('div', { class: 'k' }, `Sequência ${d.streak} · Precisão ${d.accuracy}%`),
    ),
  );
  return h(
    'div',
    { class: 'screen menu dim' },
    h(
      'div',
      { class: 'col' },
      h('header', { class: 'brand' }, silver('Table Tennis', 't1'), silver('Arena', 't2'), h('span', { class: 'tag' }, d.control === 'camera' ? 'CONTROLE: CÂMERA E RAQUETE REAL' : 'CONTROLE: MOUSE (ASSISTIDO)')),
      nav,
    ),
    board,
    h('div', { class: 'hints' }, h('span', {}, h('kbd', {}, '↑↓'), 'navegar'), h('span', {}, h('kbd', {}, 'Enter'), 'escolher'), h('span', {}, h('kbd', {}, 'F3'), 'desempenho')),
    h('div', { class: 'version' }, d.version),
  );
}

// ---------------------------------------------------------------- Jogar

export interface PlaySetup {
  difficulty: Difficulty;
  bestOf: number;
  firstServer: 'sorteio' | 'eu' | 'adversario';
  control: ControlMode;
  assist: AssistLevel;
  cameraMode: CameraMode;
}

const CAMERA_MODE_OPTIONS = [
  { value: '2d' as const, label: '2D estável' },
  { value: '3d' as const, label: '3D' },
];
const CAMERA_MODE_NOTE =
  '2D (recomendado): a raquete do jogo segue a sua raquete na tela, para os lados e para cima, como o mouse. A profundidade e o ângulo são automáticos e a direção é assistida; força e efeito vêm do seu movimento. 3D (experimental): tenta medir também a distância e a inclinação, que uma webcam erra muito.';
const CAMERA_MODE_SHORT = '2D (recomendado): a raquete segue a sua na tela, como o mouse. 3D (experimental): tenta medir também a distância e o ângulo.';

/** Escolha de como a câmera move a raquete. */
function cameraModeGroup(value: CameraMode, onChange: (v: CameraMode) => void, note?: string): HTMLElement {
  return group('Raquete pela câmera', seg(CAMERA_MODE_OPTIONS, value, onChange), note);
}

/** Dois grupos curtos lado a lado, com uma nota só embaixo (telas sem rolagem). */
function pair(a: HTMLElement, b: HTMLElement, note: HTMLElement): HTMLElement {
  return h('div', {}, h('div', { class: 'pair' }, a, b), note);
}

export function playScreen(init: PlaySetup, calibrated: boolean, onBack: () => void, onStart: (p: PlaySetup) => void): HTMLElement {
  const p = { ...init };
  const controlNote = h('div', { class: 'pair-note' }, calibrated ? 'Mouse: o toque é assistido e aparece assim no placar e no relatório.' : 'A câmera ainda não foi calibrada: ao começar com a câmera, a calibração abre antes. Mouse: o toque é assistido.');
  const camRow = pair(
    cameraModeGroup(p.cameraMode, (v) => (p.cameraMode = v)),
    group('Assistência', seg([{ value: 'nenhuma' as const, label: 'Nenhuma' }, { value: 'leve' as const, label: 'Leve' }, { value: 'media' as const, label: 'Média' }, { value: 'alta' as const, label: 'Alta' }], p.assist, (v) => (p.assist = v))),
    h('div', { class: 'pair-note' }, `${CAMERA_MODE_SHORT} Mais assistência deixa a devolução mais precisa; aparece no placar e no relatório.`),
  );
  const body = h(
    'div',
    {},
    group('Adversário', seg((Object.keys(DIFF_LABEL) as Difficulty[]).map((d) => ({ value: d, label: DIFF_LABEL[d] })), p.difficulty, (v) => (p.difficulty = v)), 'A IA lê o efeito, se posiciona, varia os golpes e aprende onde você erra mais.'),
    group('Partida', seg([1, 3, 5, 7].map((n) => ({ value: n, label: `Melhor de ${n}` })), p.bestOf, (v) => (p.bestOf = v)), 'Games de 11 pontos com 2 de vantagem, saque troca a cada 2 pontos (regras da ITTF).'),
    pair(
      group('Primeiro saque', seg([{ value: 'sorteio' as const, label: 'Sorteio' }, { value: 'eu' as const, label: 'Eu' }, { value: 'adversario' as const, label: 'IA' }], p.firstServer, (v) => (p.firstServer = v))),
      group('Controle', seg([{ value: 'camera' as const, label: 'Câmera + raquete' }, { value: 'mouse' as const, label: 'Mouse' }], p.control, (v) => (p.control = v))),
      controlNote,
    ),
    camRow,
  );
  const sync = () => (camRow.style.display = p.control === 'camera' ? '' : 'none');
  body.addEventListener('click', () => queueMicrotask(sync));
  sync();
  return subScreen('Jogar', onBack, body, mainButton('COMEÇAR', '', () => onStart(p)));
}

// ---------------------------------------------------------------- Treino

export type TrainingMode = 'maquina' | 'saque' | 'rally';
export interface TrainingSetup {
  mode: TrainingMode;
  machine: MachineConfig;
  difficulty: Difficulty;
  control: ControlMode;
  cameraMode: CameraMode;
}

export function trainingScreen(init: TrainingSetup, onBack: () => void, onStart: (t: TrainingSetup) => void): HTMLElement {
  const t: TrainingSetup = { ...init, machine: { ...init.machine } };
  const machineBox = h(
    'div',
    {},
    group(
      'Efeito da máquina',
      seg(
        [
          { value: 'topspin' as const, label: 'Topspin' },
          { value: 'backspin' as const, label: 'Backspin' },
          { value: 'flat' as const, label: 'Sem efeito' },
          { value: 'sidespin' as const, label: 'Lateral' },
          { value: 'aleatorio' as const, label: 'Aleatório' },
        ],
        t.machine.spin,
        (v) => (t.machine.spin = v),
      ),
    ),
    group('Velocidade', seg([{ value: 'lenta' as const, label: 'Lenta' }, { value: 'media' as const, label: 'Média' }, { value: 'rapida' as const, label: 'Rápida' }], t.machine.speed, (v) => (t.machine.speed = v))),
    group(
      'Colocação',
      seg(
        [
          { value: 'forehand' as const, label: 'Forehand' },
          { value: 'meio' as const, label: 'Meio' },
          { value: 'backhand' as const, label: 'Backhand' },
          { value: 'aleatorio' as const, label: 'Aleatória' },
        ],
        t.machine.placement,
        (v) => (t.machine.placement = v),
      ),
    ),
  );
  const rallyBox = group('Parceiro de rally (IA)', seg((Object.keys(DIFF_LABEL) as Difficulty[]).map((d) => ({ value: d, label: DIFF_LABEL[d] })), t.difficulty, (v) => (t.difficulty = v)), 'Rally sem placar: o saque alterna a cada ponto e nada conta no seu retrospecto.');
  const serveNote = h('div', { class: 'group' }, h('div', { class: 'note' }, 'Treino de saque: lance a bola, bata na descida e acerte o outro lado. O jogo conta quantos saques foram válidos.'));
  const show = () => {
    machineBox.style.display = t.mode === 'maquina' ? '' : 'none';
    rallyBox.style.display = t.mode === 'rally' ? '' : 'none';
    serveNote.style.display = t.mode === 'saque' ? '' : 'none';
  };
  const modeGroup = cameraModeGroup(t.cameraMode, (v) => (t.cameraMode = v));
  const camNote = h('div', { class: 'pair-note' }, CAMERA_MODE_SHORT);
  const showCam = () => {
    const cam = t.control === 'camera' ? '' : 'none';
    modeGroup.style.display = cam;
    camNote.style.display = cam;
  };
  const body = h(
    'div',
    {},
    group(
      'Modo',
      seg(
        [
          { value: 'maquina' as const, label: 'Máquina de bolas' },
          { value: 'saque' as const, label: 'Treino de saque' },
          { value: 'rally' as const, label: 'Rally livre' },
        ],
        t.mode,
        (v) => {
          t.mode = v;
          show();
        },
      ),
    ),
    machineBox,
    rallyBox,
    serveNote,
    pair(
      group(
        'Controle',
        seg([{ value: 'camera' as const, label: 'Câmera + raquete' }, { value: 'mouse' as const, label: 'Mouse' }], t.control, (v) => {
          t.control = v;
          showCam();
        }),
      ),
      modeGroup,
      camNote,
    ),
  );
  show();
  showCam();
  return subScreen('Treino', onBack, body, mainButton('COMEÇAR', '', () => onStart(t)));
}

// ---------------------------------------------------------------- Relatório

function tag(src: MetricSource): HTMLElement {
  const label = src === 'medido' ? 'Medido' : src === 'estimado' ? 'Estimado' : 'Assistido';
  return h('span', { class: `tag ${src}` }, label);
}

function kpi(label: string, value: string, unit: string, src: MetricSource, sub?: string): HTMLElement {
  return h('div', { class: 'kpi' }, h('div', { class: 'k' }, h('span', {}, label), tag(src)), h('div', { class: 'v' }, value, unit ? h('small', {}, unit) : null), sub ? h('div', { class: 's' }, sub) : null);
}

/** Barras horizontais de uma série só (uma cor, valor na ponta, dica ao passar o mouse). */
export function barList(entries: [string, number][], unit = ''): HTMLElement {
  const max = Math.max(1, ...entries.map((e) => e[1]));
  const total = entries.reduce((s, e) => s + e[1], 0);
  const box = h('div', { class: 'bars' });
  if (!entries.length) box.append(h('div', { class: 'empty' }, 'Sem dados nesta partida.'));
  for (const [label, v] of entries) {
    const pct = total ? Math.round((v / total) * 100) : 0;
    box.append(
      h(
        'div',
        { class: 'b', 'data-tip': `${label}: ${v}${unit} (${pct}% do total)` },
        h('span', {}, label),
        h('div', { class: 'track' }, h('div', { class: 'fill', style: `width:${(v / max) * 100}%` })),
        h('span', { class: 'val' }, String(v)),
      ),
    );
  }
  return box;
}

export function reportScreen(m: MatchRecord, onBack: () => void, onAgain: (() => void) | null, againLabel = 'DE NOVO'): HTMLElement {
  const r: MatchReport = m.report;
  const win = m.result === 'vitoria';
  const title = m.result === 'treino' ? 'Treino' : m.result === 'abandonada' ? 'Abandonada' : win ? 'Vitória' : 'Derrota';
  const body = h('div', {});
  body.append(h('div', {}, silver(title, `result-title ${win ? 'win' : ''}`)));
  const line = h('div', { class: 'scoreline' });
  if (m.games.length) {
    m.games.forEach((g, i) => line.append(h('div', { class: `g ${g.near > g.far ? 'won' : ''}` }, h('span', {}, `G${i + 1}  ${g.near}-${g.far}`))));
  }
  line.append(h('div', { class: 'g' }, h('span', {}, `${m.opponent} · ${fmtDuration(m.durationSec)} · ${m.control === 'camera' ? 'Câmera' : 'Mouse'}`)));
  body.append(line);
  if (m.confirmed !== undefined) {
    body.append(h('div', { class: 'status-line' }, h('span', { class: `dot ${m.confirmed ? 'ok' : 'warn'}` }), m.confirmed ? 'Resultado confirmado pelos dois jogadores.' : m.result === 'abandonada' ? 'Partida interrompida antes do fim: sem confirmação do adversário.' : 'Resultado não confirmado: o placar do adversário não chegou ou ficou diferente (conexão instável).'));
  }
  const grid = h('div', { class: 'grid', style: 'margin-top:14px' });
  grid.append(
    kpi('Pontos ganhos', `${r.points.won}`, `de ${r.points.played}`, 'medido'),
    kpi('Precisão', `${r.accuracy.pct}`, '%', 'medido', `${r.accuracy.inTable} de ${r.accuracy.hits} bolas na mesa`),
    kpi('Rally médio', `${r.rally.avgHits}`, 'toques', 'medido', `Maior rally: ${r.rally.maxHits}`),
    kpi('Velocidade da bola', `${r.ballSpeed.max}`, 'm/s máx.', 'estimado', `Média ${r.ballSpeed.avg} m/s, calculada pela física no toque`),
    kpi('Efeito', `${r.spinRpm.max}`, 'rpm máx.', 'estimado', `Média ${r.spinRpm.avg} rpm`),
    kpi('Tempo de reação', r.reaction.samples ? `${r.reaction.avgMs}` : '—', r.reaction.samples ? 'ms' : '', 'medido', `${r.reaction.samples} medições (do toque do adversário ao início do seu movimento)`),
    kpi('Saques', `${r.serves.total}`, '', 'medido', `${r.serves.faults} perdidos`),
    kpi('Toques', `${r.physicalHits}`, 'físicos', r.assistedHits ? 'assistido' : 'medido', `${r.assistedHits} com assistência`),
  );
  if (r.tracking) {
    grid.append(
      kpi('Raquete detectada', `${r.tracking.paddlePct}`, '%', 'medido', `${r.tracking.lostEvents} perdas · confiança média ${r.tracking.avgConfidence}`),
      kpi('Corpo detectado', `${r.tracking.bodyPct}`, '%', 'medido', `${r.tracking.frames} quadros analisados`),
      kpi('Câmera', `${r.tracking.avgFps}`, 'fps', 'medido', `Atraso médio ${r.tracking.avgLatencyMs} ms`),
    );
  }
  if (r.motion) grid.append(kpi('Velocidade do braço', `${r.motion.maxSwing}`, 'm/s máx.', 'medido', `Média ${r.motion.avgSwing} m/s · ${r.motion.classified} golpes reconhecidos`));
  body.append(grid);
  const strokes = Object.entries(r.strokes).map(([k, v]) => [STROKE_LABEL[k] ?? k, v ?? 0] as [string, number]).sort((a, b) => b[1] - a[1]);
  const cols = h('div', { class: 'grid', style: 'margin-top:12px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr))' });
  cols.append(
    h('div', { class: 'card' }, h('h4', {}, 'Seus golpes', tag(r.strokeSource)), barList(strokes)),
    h('div', { class: 'card' }, h('h4', {}, 'Onde suas bolas caíram', tag('medido')), barList([['Esquerda', r.placement.left], ['Meio', r.placement.middle], ['Direita', r.placement.right], ['Curtas', r.placement.short], ['Longas', r.placement.long]])),
    h('div', { class: 'card' }, h('h4', {}, 'Como você perdeu pontos', tag('medido')), barList(Object.entries(r.lostBy).sort((a, b) => b[1] - a[1]))),
    h('div', { class: 'card' }, h('h4', {}, 'Como você ganhou pontos', tag('medido')), barList(Object.entries(r.wonBy).sort((a, b) => b[1] - a[1]))),
  );
  body.append(cols);
  const notes: string[] = [];
  if (m.control === 'mouse') notes.push('Modo mouse: o toque e o tipo de golpe são assistidos. A velocidade e o efeito vêm da física do jogo.');
  else if (m.cameraMode === '2d')
    notes.push('Câmera 2D: o lado e a altura da raquete e a velocidade do golpe foram medidos pela câmera. A profundidade e o ângulo são automáticos e a direção da devolução é assistida, por isso os toques aparecem como assistidos.');
  else notes.push('Modo câmera: a posição da raquete e o tipo de golpe vêm da câmera. A profundidade é estimada (uma câmera só), por isso velocidade e efeito da bola são calculados pela física a partir do toque.');
  if (r.assistedHits && m.control === 'camera' && m.cameraMode !== '2d') notes.push(`Assistência de contato "${m.assist}": ${r.assistedHits} devoluções tiveram a direção corrigida.`);
  body.append(h('div', { class: 'card' }, h('h4', {}, 'Como medimos'), ...notes.map((n) => h('p', {}, n))));
  const actions = h('div', { style: 'display:flex;gap:14px' });
  if (onAgain) actions.append(mainButton(againLabel, '', onAgain));
  return subScreen('Relatório', onBack, body, actions, true);
}

// ---------------------------------------------------------------- Histórico

export function historyScreen(list: MatchRecord[], onBack: () => void, onOpen: (id: string) => void, onClear: () => void): HTMLElement {
  const body = h('div', {});
  if (!list.length) body.append(h('div', { class: 'empty' }, 'Nenhuma partida ainda. Jogue contra a IA ou treine para começar o histórico.'));
  const box = h('div', { class: 'list' });
  for (const m of list) {
    const label = m.kind === 'ia' ? 'Contra a IA' : m.kind === 'online' ? 'Online' : m.kind === 'maquina' ? 'Máquina de bolas' : m.kind === 'saque' ? 'Treino de saque' : 'Rally livre';
    const res = m.result === 'vitoria' ? 'Vitória' : m.result === 'derrota' ? 'Derrota' : m.result === 'treino' ? 'Treino' : 'Abandonada';
    const score = m.games.length ? `${m.gamesWon.near}-${m.gamesWon.far}` : `${m.report.accuracy.inTable}/${m.report.accuracy.hits} na mesa`;
    const b = h('button', { class: 'item' }, h('span', { class: 'd' }, fmtDate(m.date)), h('span', {}, `${label} · ${m.opponent}`), h('span', {}, score), h('span', { class: `r ${m.result}` }, res));
    b.addEventListener('click', () => onOpen(m.id));
    box.append(b);
  }
  body.append(box);
  const actions = h('div', {});
  if (list.length) {
    const clear = h('button', { class: 'btn' }, h('span', {}, 'Apagar histórico'));
    let armed = false;
    clear.addEventListener('click', () => {
      if (!armed) {
        armed = true;
        (clear.firstChild as HTMLElement).textContent = 'Clique de novo para apagar tudo';
        setTimeout(() => {
          armed = false;
          (clear.firstChild as HTMLElement).textContent = 'Apagar histórico';
        }, 3500);
        return;
      }
      onClear();
    });
    actions.append(clear);
  }
  return subScreen('Histórico', onBack, body, actions, true);
}

// ---------------------------------------------------------------- Estatísticas

export function statsScreen(list: MatchRecord[], summary: { matches: number; wins: number; losses: number; winRate: number; streak: number; trainings: number; accuracy: number; totalHits: number }, onBack: () => void): HTMLElement {
  const body = h('div', {});
  if (!list.length) {
    body.append(h('div', { class: 'empty' }, 'As estatísticas aparecem depois da primeira partida ou treino.'));
    return subScreen('Estatísticas', onBack, body, undefined, true);
  }
  const avg = (a: number[]) => (a.length ? a.reduce((x, y) => x + y, 0) / a.length : 0);
  const maxSpeed = Math.max(0, ...list.map((m) => m.report.ballSpeed.max));
  const rally = avg(list.filter((m) => m.report.rally.avgHits > 0).map((m) => m.report.rally.avgHits));
  const reactions = list.filter((m) => m.report.reaction.samples > 0);
  const reaction = reactions.length ? Math.round(avg(reactions.map((m) => m.report.reaction.avgMs))) : 0;
  const grid = h('div', { class: 'grid' });
  grid.append(
    kpi('Partidas', `${summary.matches}`, '', 'medido', `${summary.wins} vitórias · ${summary.losses} derrotas`),
    kpi('Aproveitamento', `${summary.winRate}`, '%', 'medido', `Sequência atual: ${summary.streak}`),
    kpi('Precisão geral', `${summary.accuracy}`, '%', 'medido', `${summary.totalHits} toques no total`),
    kpi('Rally médio', `${Math.round(rally * 10) / 10}`, 'toques', 'medido'),
    kpi('Bola mais rápida', `${maxSpeed}`, 'm/s', 'estimado'),
    kpi('Reação média', reaction ? `${reaction}` : '—', reaction ? 'ms' : '', 'medido'),
    kpi('Treinos', `${summary.trainings}`, '', 'medido'),
  );
  body.append(grid);
  const recent = list.filter((m) => m.result === 'vitoria' || m.result === 'derrota').slice(0, 20).reverse();
  const seq = h('div', { class: 'seq', role: 'img', 'aria-label': 'Resultados das últimas partidas, da mais antiga para a mais recente' });
  for (const m of recent) seq.append(h('i', { class: m.result === 'vitoria' ? 'w' : 'l', 'data-tip': `${fmtDate(m.date)} · ${m.opponent} · ${m.gamesWon.near}-${m.gamesWon.far}` }, m.result === 'vitoria' ? 'V' : 'D'));
  const strokes: Record<string, number> = {};
  const lost: Record<string, number> = {};
  for (const m of list) {
    for (const [k, v] of Object.entries(m.report.strokes)) strokes[STROKE_LABEL[k] ?? k] = (strokes[STROKE_LABEL[k] ?? k] ?? 0) + (v ?? 0);
    for (const [k, v] of Object.entries(m.report.lostBy)) lost[k] = (lost[k] ?? 0) + v;
  }
  const cols = h('div', { class: 'grid', style: 'margin-top:12px;grid-template-columns:repeat(auto-fill,minmax(320px,1fr))' });
  cols.append(
    h('div', { class: 'card' }, h('h4', {}, 'Últimas partidas'), recent.length ? seq : h('div', { class: 'empty' }, 'Sem partidas contra a IA ou online ainda.')),
    h('div', { class: 'card' }, h('h4', {}, 'Golpes usados (todas as partidas)'), barList(Object.entries(strokes).sort((a, b) => b[1] - a[1]))),
    h('div', { class: 'card' }, h('h4', {}, 'Seus erros mais comuns'), barList(Object.entries(lost).sort((a, b) => b[1] - a[1]).slice(0, 6))),
  );
  body.append(cols);
  return subScreen('Estatísticas', onBack, body, undefined, true);
}

// ---------------------------------------------------------------- Configurações

export function settingsScreen(
  s: Settings,
  cameras: { id: string; label: string }[],
  onBack: () => void,
  set: <K extends keyof Settings>(k: K, v: Settings[K]) => void,
): HTMLElement {
  const slider = (key: 'fov' | 'reach' | 'volumeMaster' | 'volumeEffects' | 'volumeUi', min: number, max: number, step: number, fmt: (v: number) => string) => {
    const input = h('input', { type: 'range', min, max, step, value: s[key], 'aria-label': key });
    const out = h('output', {}, fmt(s[key]));
    input.addEventListener('input', () => {
      const v = Number(input.value);
      out.textContent = fmt(v);
      set(key, v);
    });
    return h('div', { class: 'field' }, input, out);
  };
  const pct = (v: number) => `${Math.round(v * 100)}%`;
  const camSel = h('select', { class: 'text-input', 'aria-label': 'Câmera' });
  camSel.append(h('option', { value: '' }, 'Câmera padrão do sistema'));
  for (const c of cameras) camSel.append(h('option', { value: c.id, selected: c.id === s.cameraId }, c.label || 'Câmera sem nome'));
  camSel.append(h('option', { value: PHONE_CAMERA_ID, selected: s.cameraId === PHONE_CAMERA_ID }, 'Celular (QR code, pelo Wi-Fi)'));
  camSel.addEventListener('change', () => set('cameraId', camSel.value));
  const camNote =
    (cameras.length ? '' : 'A lista de webcams aparece depois que o navegador permite o uso da câmera (na calibração). ') +
    'Celular: o jogo mostra um QR code; abra no celular, no mesmo Wi-Fi do PC, e o vídeo vai direto para o PC. Calibre de novo ao trocar de câmera.';
  const name = h('input', { class: 'text-input', value: s.playerName, maxlength: 16, 'aria-label': 'Seu nome' });
  name.addEventListener('change', () => set('playerName', name.value.trim().slice(0, 16) || 'Jogador'));
  const body = h(
    'div',
    {},
    group('Seu nome (salas privadas)', name),
    group('Gráficos', seg([{ value: 'baixa' as const, label: 'Baixa' }, { value: 'media' as const, label: 'Média' }, { value: 'alta' as const, label: 'Alta' }], s.quality, (v) => set('quality', v)), 'Baixa desliga sombras e brilho para manter 60 FPS em computadores mais simples.'),
    group('Resolução automática', seg([{ value: 1, label: 'Ligada' }, { value: 0, label: 'Desligada' }], s.autoResolution ? 1 : 0, (v) => set('autoResolution', v === 1)), 'Baixa a resolução sozinha quando o jogo cai abaixo de 50 FPS e volta quando fica estável. A física não muda.'),
    group('Campo de visão', slider('fov', 50, 80, 1, (v) => `${v}°`)),
    group('Controle padrão', seg([{ value: 'camera' as const, label: 'Câmera + raquete' }, { value: 'mouse' as const, label: 'Mouse' }], s.control, (v) => set('control', v))),
    group('Mão dominante', seg([{ value: 'destro' as const, label: 'Destro' }, { value: 'canhoto' as const, label: 'Canhoto' }], s.handedness, (v) => set('handedness', v))),
    group('Câmera', camSel, camNote),
    group('Prévia da câmera na partida', seg([{ value: true, label: 'Mostrar' } as { value: boolean; label: string }, { value: false, label: 'Esconder' }].map((o) => ({ value: o.value ? 1 : 0, label: o.label })), s.cameraPreview ? 1 : 0, (v) => set('cameraPreview', v === 1))),
    cameraModeGroup(s.cameraMode, (v) => set('cameraMode', v), CAMERA_MODE_NOTE),
    group(
      'Movimento da raquete (câmera 2D)',
      seg([{ value: 'equilibrado' as const, label: 'Equilibrado' }, { value: 'liso' as const, label: 'Liso' }, { value: 'rapido' as const, label: 'Menor atraso' }], s.cameraSmooth, (v) => set('cameraSmooth', v)),
      'A câmera manda de 15 a 30 posições por segundo; o jogo desenha a raquete entre elas para não andar em degraus. Equilibrado: pouco atraso e pode passar até 6 cm do ponto quando você para de repente. Liso: quase não passa do ponto, com um pouco mais de atraso. Menor atraso: responde mais rápido e passa mais do ponto.',
    ),
    group(
      'Manter 30 quadros com pouca luz',
      seg([{ value: 1, label: 'Ligado' }, { value: 0, label: 'Desligado' }], s.keep30Auto ? 1 : 0, (v) => set('keep30Auto', v === 1)),
      'Ligado por padrão. Com pouca luz muita webcam cai de 30 para 15 quadros por segundo. O jogo percebe sozinho e trava a exposição da câmera para manter os quadros, só se a câmera deixar e se melhorar de verdade (mede antes e depois e desfaz se não ajudar). A imagem fica mais escura; ao sair, a câmera volta ao automático.',
    ),
    group('Alcance (salas pequenas)', slider('reach', 0.8, 1.8, 0.05, (v) => `${v.toFixed(2)}x`), 'Multiplica o seu movimento. No 3D, 1,00x = movimento real e acima disso um passo curto cobre mais mesa. No 2D, 1,00x já alcança as duas pontas da mesa com o braço.'),
    group('Assistência de contato (câmera)', seg([{ value: 'nenhuma' as const, label: 'Nenhuma' }, { value: 'leve' as const, label: 'Leve' }, { value: 'media' as const, label: 'Média' }, { value: 'alta' as const, label: 'Alta' }], s.assist, (v) => set('assist', v))),
    group('Rastro da bola', seg([{ value: 1, label: 'Ligado' }, { value: 0, label: 'Desligado' }], s.ballTrail ? 1 : 0, (v) => set('ballTrail', v === 1))),
    group('Volume geral', slider('volumeMaster', 0, 1, 0.05, pct)),
    group('Efeitos (bola, mesa, rede)', slider('volumeEffects', 0, 1, 0.05, pct)),
    group('Interface', slider('volumeUi', 0, 1, 0.05, pct)),
  );
  return subScreen('Configurações', onBack, body);
}

// ---------------------------------------------------------------- Créditos

export function creditsScreen(onBack: () => void): HTMLElement {
  const body = h(
    'div',
    {},
    h('div', { class: 'card' }, h('h4', {}, 'Jogo'), h('p', {}, 'Table Tennis Arena: física, regras, IA, rastreamento e interface feitos para este projeto.')),
    h(
      'div',
      { class: 'card' },
      h('h4', {}, 'Atleta 3D'),
      h('p', {}, 'Gerado com MakeHuman / MPFB 2 no Blender. Corpo, pele, olhos e camiseta: MakeHuman system assets e Elvaerwyn (CC0).'),
      h('p', {}, 'Bermuda "elvs male trouser short 1" por Elvaerwyn, licença CC-BY 4.0.'),
      h('p', {}, 'Tênis "punkduck tennis shoes" por punkduck, licença CC-BY 4.0.'),
      h('p', {}, 'Fonte dos assets: static.makehumancommunity.org/assets/assetpacks'),
    ),
    h('div', { class: 'card' }, h('h4', {}, 'Raquete'), h('p', {}, 'Modelada do zero no Blender por script (lâmina 15 x 15,8 cm, cabo anatômico).')),
    h('div', { class: 'card' }, h('h4', {}, 'Tecnologia'), h('p', {}, 'Three.js (MIT), MediaPipe Tasks Vision (Apache 2.0), qrcode-generator por Kazuhiko Arase (MIT), fonte Saira Semi Condensed (SIL Open Font License), Vite e TypeScript.')),
  );
  return subScreen('Créditos', onBack, body);
}

// ---------------------------------------------------------------- Carregando / erro

export function loadingScreen(text: string): HTMLElement {
  return h('div', { class: 'screen' }, h('div', { class: 'loading' }, silver('Arena'), h('div', { class: 'bar' }, h('i', {})), h('p', {}, text)));
}

export function errorScreen(title: string, message: string, actions: { label: string; run: () => void }[] = []): HTMLElement {
  const box = h('div', { class: 'error-box', role: 'alert' }, h('h3', {}, title), h('p', {}, message));
  if (actions.length) {
    const row = h('div', { style: 'display:flex;gap:10px;margin-top:16px' });
    for (const a of actions) {
      const b = h('button', { class: 'btn' }, h('span', {}, a.label));
      b.addEventListener('click', a.run);
      row.append(b);
    }
    box.append(row);
  }
  return h('div', { class: 'screen' }, box);
}

export function pauseOverlay(items: { label: string; run: () => void; main?: boolean }[], onResume: () => void): HTMLElement {
  const box = h('div', { class: 'pause-box' }, h('h2', {}, silver('Pausa')));
  for (const it of items) {
    const b = it.main ? mainButton(it.label, '', it.run) : h('button', { class: 'btn' }, h('span', {}, it.label));
    if (!it.main) b.addEventListener('click', it.run);
    box.append(b);
  }
  arrowNav(box);
  const el = h('div', { class: 'overlay' }, box);
  el.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') {
      e.stopPropagation();
      onResume();
    }
  });
  return el;
}

/** Dica flutuante única para todos os elementos com data-tip. */
export function installTooltips(): void {
  const tip = h('div', { class: 'tip', role: 'tooltip' });
  document.body.append(tip);
  document.addEventListener('pointermove', (e) => {
    const t = (e.target as HTMLElement).closest?.('[data-tip]') as HTMLElement | null;
    if (!t) {
      tip.classList.remove('on');
      return;
    }
    tip.textContent = t.dataset.tip ?? '';
    tip.classList.add('on');
    const x = Math.min(window.innerWidth - tip.offsetWidth - 8, e.clientX + 14);
    tip.style.left = `${x}px`;
    tip.style.top = `${e.clientY + 16}px`;
  });
}
