import { h, silver } from './dom';
import { group, mainButton, seg, subScreen } from './screens';
import type { App } from '../app/App';
import type { AssistLevel, ControlMode } from '../app/Settings';
import { Room } from '../net/Room';
import { makeSignal } from '../net/config';
import { CODE_LENGTH, isValidCode, normalizeCode } from '../net/protocol';

export interface OnlineChoice {
  control: ControlMode;
  assist: AssistLevel;
  bestOf: number;
  first: 'sorteio' | 'eu' | 'adversario';
}

let pagehideBound = false;

/** Salas privadas: entra na sala aberta (se houver) ou mostra criar/entrar. */
export function openRooms(app: App): void {
  if (!pagehideBound) {
    pagehideBound = true;
    window.addEventListener('pagehide', () => app.room?.leave());
  }
  const r = app.room;
  if (r && r.phase !== 'fechada' && !(r.phase === 'erro' && !r.peer)) showRoom(app, r);
  else {
    if (r) r.leave();
    app.room = null;
    showEntry(app);
  }
}

function statusLine(state: 'ok' | 'warn' | 'bad' | 'busy', text: string): HTMLElement {
  return h('div', { class: 'status-line', role: 'status' }, h('span', { class: `dot ${state}` }), text);
}

function showEntry(app: App, message?: string): void {
  const s = app.settings.get();
  const name = h('input', { class: 'text-input', maxlength: 20, value: s.playerName, autocomplete: 'nickname', 'aria-label': 'Seu nome na sala' });
  name.addEventListener('change', () => app.settings.set('playerName', name.value.trim().slice(0, 20) || 'Jogador'));
  const code = h('input', { class: 'text-input code', maxlength: CODE_LENGTH + 2, placeholder: 'CÓDIGO', autocomplete: 'off', spellcheck: 'false', 'aria-label': 'Código da sala' });
  code.addEventListener('input', () => {
    code.value = normalizeCode(code.value);
  });
  const status = h('div', {});
  if (message) status.replaceChildren(statusLine('bad', message));
  let busy = false;
  const playerName = () => name.value.trim().slice(0, 20) || 'Jogador';

  const create = async () => {
    if (busy) return;
    busy = true;
    status.replaceChildren(statusLine('busy', 'Criando a sala no servidor...'));
    try {
      const room = await Room.create(makeSignal(), playerName());
      app.setRoom(room);
      showRoom(app, room);
    } catch (err) {
      status.replaceChildren(statusLine('bad', (err as Error).message));
    } finally {
      busy = false;
    }
  };
  const join = async () => {
    if (busy) return;
    const c = normalizeCode(code.value);
    if (!isValidCode(c)) {
      status.replaceChildren(statusLine('bad', `Código inválido: são ${CODE_LENGTH} letras ou números (o jogo não usa O, 0, I nem 1).`));
      code.focus();
      return;
    }
    busy = true;
    status.replaceChildren(statusLine('busy', `Procurando a sala ${c}...`));
    try {
      const room = await Room.join(makeSignal(), c, playerName());
      app.setRoom(room);
      showRoom(app, room);
    } catch (err) {
      status.replaceChildren(statusLine('bad', (err as Error).message));
    } finally {
      busy = false;
    }
  };
  code.addEventListener('keydown', (e) => {
    if (e.key === 'Enter') void join();
  });
  const joinBtn = h('button', { class: 'btn' }, h('span', {}, 'ENTRAR'));
  joinBtn.addEventListener('click', () => void join());
  const createBtn = mainButton('CRIAR SALA', 'Você recebe um código\npara mandar ao seu amigo', () => void create());
  createBtn.style.width = 'min(420px, 100%)';

  const body = h(
    'div',
    {},
    group('Seu nome', name, 'É o nome que o adversário vê no placar.'),
    group('Criar', createBtn),
    group('Entrar numa sala', h('div', { class: 'join-row' }, code, joinBtn), 'Digite o código que o seu amigo mandou.'),
    status,
    h(
      'div',
      { class: 'card', style: 'margin-top:14px' },
      h('h4', {}, 'Como a partida online funciona'),
      h('p', {}, 'Conexão direta entre os navegadores quando a rede deixa; se não, pelo servidor das salas. Quem recebe a bola decide o ponto, e os dois confirmam o placar no fim.'),
    ),
  );
  app.mount(subScreen('Salas privadas', () => app.showMenu(), body));
}

function showRoom(app: App, room: Room): void {
  const choice = app.onlineChoice;
  const host = room.role === 'host';
  const codeEl = silver(room.code, 'room-code');
  const copyBtn = h('button', { class: 'btn' }, h('span', {}, 'Copiar código'));
  copyBtn.addEventListener('click', () => {
    void navigator.clipboard
      ?.writeText(room.code)
      .then(() => app.toast('Código copiado. Mande para o seu amigo.'))
      .catch(() => app.toast(`Código da sala: ${room.code}`));
  });
  const status = h('div', { class: 'room-status' });
  const calibrated = app.modules?.isCalibrated() ?? false;
  const controlNote = calibrated ? 'Cada jogador escolhe o próprio controle.' : 'A câmera ainda não foi calibrada (menu Calibração): até lá, use o mouse.';
  const body = h(
    'div',
    {},
    h('div', { class: 'room-head' }, h('div', {}, h('div', { class: 'label' }, host ? 'Código da sala' : 'Sala'), codeEl), host ? copyBtn : null),
    status,
    group(
      'Seu controle',
      seg([{ value: 'camera' as const, label: 'Câmera + raquete', disabled: !calibrated }, { value: 'mouse' as const, label: 'Mouse' }], calibrated ? choice.control : 'mouse', (v) => (choice.control = v)),
      controlNote,
    ),
  );
  if (!calibrated) choice.control = 'mouse';
  if (host) {
    body.append(
      group('Partida', seg([1, 3, 5, 7].map((n) => ({ value: n, label: `Melhor de ${n}` })), choice.bestOf, (v) => (choice.bestOf = v)), 'Games de 11 pontos com 2 de vantagem (regras da ITTF).'),
      group('Primeiro saque', seg([{ value: 'sorteio' as const, label: 'Sorteio' }, { value: 'eu' as const, label: 'Eu' }, { value: 'adversario' as const, label: 'Adversário' }], choice.first, (v) => (choice.first = v))),
    );
  } else {
    body.append(h('p', { class: 'note', style: 'margin-top:10px' }, 'O anfitrião escolhe o número de games e quem saca primeiro.'));
  }
  const startBtn = host ? mainButton('COMEÇAR PARTIDA', '', () => room.start(choice.bestOf, choice.first), true) : null;
  const actions = startBtn ?? h('div', { class: 'wait-note' }, 'Aguardando o anfitrião começar a partida');

  const render = () => {
    const mode = room.linkMode;
    const ms = room.link ? Math.round(room.link.rtt * 1000) : 0;
    const peer = room.peer?.name;
    let el: HTMLElement;
    switch (room.phase) {
      case 'conectando':
        el = statusLine('busy', 'Conectando ao servidor das salas...');
        break;
      case 'aguardando':
        el = host ? statusLine('busy', room.error ? `${room.error} Aguardando outro adversário...` : 'Aguardando o adversário entrar com o código...') : statusLine('busy', `Procurando a sala ${room.code}...`);
        break;
      case 'pareando':
        el = statusLine('busy', `Conectando com ${peer}...`);
        break;
      case 'pronto':
        el = statusLine(mode === 'direto' ? 'ok' : ms > 180 ? 'warn' : 'ok', `Conectado com ${peer} · ${mode === 'direto' ? 'conexão direta' : 'pelo servidor'}${ms ? ` · ${ms} ms` : ''}`);
        break;
      case 'caiu':
        el = statusLine('bad', `${peer ?? 'O adversário'} parou de responder. Esperando voltar...`);
        break;
      case 'erro':
        el = statusLine('bad', room.error ?? 'Erro na sala.');
        break;
      default:
        el = statusLine('bad', 'Sala fechada.');
    }
    status.replaceChildren(el);
    if (startBtn) startBtn.disabled = room.phase !== 'pronto';
    if (room.phase === 'erro' && !room.peer && room.role === 'guest') {
      cleanup();
      room.leave();
      app.room = null;
      showEntry(app, room.error ?? undefined);
    }
  };
  const unsub = room.onChange(render);
  const timer = window.setInterval(render, 1000);
  const cleanup = () => {
    unsub();
    window.clearInterval(timer);
  };
  const leave = () => {
    cleanup();
    room.leave();
    app.room = null;
    showEntry(app);
  };
  app.mount(subScreen(host ? 'Sua sala' : 'Sala privada', leave, body, actions));
  app.onRoomScreenLeave = cleanup;
  const back = document.querySelector<HTMLElement>('.screen.sub .back-btn span');
  if (back) back.textContent = 'SAIR DA SALA';
  render();
}
