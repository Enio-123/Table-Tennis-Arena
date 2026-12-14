import { h, silver } from '../ui/dom';
import { PhoneCamSender } from '../net/PhoneCam';
import { isValidCode, normalizeCode } from '../net/codes';
import { makeSignal } from '../net/config';

/**
 * Página do celular (aberta pelo QR code do PC, com ?celular=CÓDIGO): liga a
 * câmera e manda o vídeo direto para o PC. Leve de propósito: não carrega o
 * jogo 3D, só a câmera e a conexão.
 */
export function startPhonePage(rawCode: string): void {
  document.documentElement.classList.add('phone-page');
  document.title = 'Câmera do celular · Table Tennis Arena';
  document.getElementById('fade')?.classList.add('out');
  const root = document.getElementById('ui') as HTMLElement;

  const code = normalizeCode(rawCode);
  const head = h('header', { class: 'ph-head' }, h('span', { class: 'ph-brand' }, 'Table Tennis Arena'), h('h1', {}, silver('Câmera do celular')));
  if (!isValidCode(code)) {
    root.replaceChildren(
      h('main', { class: 'ph-page' }, head, h('div', { class: 'ph-status bad', role: 'alert' }, h('span', { class: 'dot bad' }), h('span', {}, 'Este link não tem um código válido. Escaneie de novo o QR code que aparece no PC.'))),
    );
    return;
  }

  const sender = new PhoneCamSender(code, () => makeSignal());
  (window as unknown as { __ttaSender?: PhoneCamSender }).__ttaSender = sender;

  const video = h('video', { class: 'ph-video', autoplay: true, muted: true, playsinline: true, 'aria-label': 'Imagem da câmera do celular' });
  video.muted = true;
  const placeholder = h('div', { class: 'ph-placeholder' }, 'A imagem da câmera aparece aqui.');
  const frame = h('div', { class: 'ph-frame' }, video, placeholder);
  const status = h('div', { class: 'ph-status', role: 'status', 'aria-live': 'polite' });
  const stats = h('p', { class: 'ph-stats' });
  const startBtn = h('button', { class: 'btn-main ph-start' }, h('span', { class: 'lbl' }, 'LIGAR CÂMERA'));
  const switchBtn = h('button', { class: 'btn' }, h('span', {}, 'Trocar câmera'));
  const stopBtn = h('button', { class: 'btn' }, h('span', {}, 'Parar'));
  const controls = h('div', { class: 'ph-controls' }, switchBtn, stopBtn);
  const rotate = h('p', { class: 'ph-rotate' }, 'Deite o celular de lado (na horizontal): assim a imagem pega você e o espaço da raquete de ponta a ponta.');
  const tip = (text: string) => h('li', {}, text);
  const tips = h(
    'section',
    { class: 'card ph-tips' },
    h('h4', {}, 'Como posicionar'),
    h(
      'ul',
      {},
      tip('Deite o celular de lado, apoiado firme (copo, livros ou tripé), a uns 2 m de você.'),
      tip('Na altura da cintura ou do peito, apontado para onde você joga.'),
      tip('A imagem precisa mostrar você da cintura para cima e o espaço onde a raquete se move.'),
      tip('Câmera de trás: imagem melhor. Luz acesa na sua frente, não atrás de você.'),
      tip('Celular e PC no mesmo Wi-Fi. Deixe esta página aberta e a tela ligada; pode deixar transmitindo entre as partidas.'),
    ),
  );
  root.replaceChildren(h('main', { class: 'ph-page' }, head, h('p', { class: 'ph-code' }, 'Código ', h('b', {}, code)), frame, status, stats, startBtn, controls, rotate, tips));

  const portrait = window.matchMedia?.('(orientation: portrait)');
  let wake: { release(): Promise<void> } | null = null;
  const keepAwake = async () => {
    const nav = navigator as Navigator & { wakeLock?: { request(type: 'screen'): Promise<{ release(): Promise<void> }> } };
    if (wake || !nav.wakeLock || document.visibilityState !== 'visible') return;
    try {
      wake = await nav.wakeLock.request('screen');
      (wake as unknown as EventTarget).addEventListener?.('release', () => (wake = null));
    } catch {
      /* sem bloqueio de tela: a dica pede para deixar a tela ligada */
    }
  };

  const render = () => {
    const st = sender.state;
    let dot = 'busy';
    let text = '';
    switch (st) {
      case 'desligado':
        dot = 'idle';
        text = 'Toque em "Ligar câmera" e permita a câmera.';
        break;
      case 'abrindo-camera':
        text = 'Ligando a câmera...';
        break;
      case 'aguardando-pc':
        text = 'Esperando o PC. Deixe o jogo aberto no PC, na tela do QR code.';
        break;
      case 'conectando':
        text = 'Ligando ao PC...';
        break;
      case 'transmitindo':
        dot = 'ok';
        text = 'Mandando o vídeo para o PC.';
        break;
      case 'caiu':
        dot = 'warn';
        text = sender.error ?? 'A conexão com o PC caiu. Tentando de novo...';
        break;
      case 'parado':
        dot = 'warn';
        text = sender.error ?? 'Câmera desligada.';
        break;
      case 'erro':
        dot = 'bad';
        text = sender.error ?? 'Algo deu errado.';
        break;
    }
    status.className = `ph-status ${dot === 'bad' ? 'bad' : dot === 'ok' ? 'ok' : dot === 'warn' ? 'warn' : ''}`.trim();
    status.replaceChildren(h('span', { class: `dot ${dot === 'idle' ? '' : dot}`.trim() }), h('span', {}, text));
    const idle = st === 'desligado' || st === 'parado' || st === 'erro';
    startBtn.style.display = idle ? '' : 'none';
    const lbl = startBtn.querySelector('.lbl');
    if (lbl) lbl.textContent = st === 'erro' ? 'TENTAR DE NOVO' : 'LIGAR CÂMERA';
    controls.style.display = idle || st === 'abrindo-camera' ? 'none' : '';
    if (video.srcObject !== sender.stream) video.srcObject = sender.stream;
    placeholder.style.display = sender.stream ? 'none' : '';
    video.classList.toggle('mirror', sender.facing === 'user');
    rotate.style.display = !idle && portrait?.matches ? '' : 'none';
    if (st !== 'transmitindo') stats.textContent = '';
    if (st === 'transmitindo' || st === 'aguardando-pc' || st === 'conectando') void keepAwake();
  };
  sender.onChange(render);
  portrait?.addEventListener?.('change', render);

  const begin = () => {
    startBtn.disabled = true;
    sender
      .start()
      .catch(() => undefined)
      .finally(() => {
        startBtn.disabled = false;
        render();
      });
  };
  startBtn.addEventListener('click', begin);
  switchBtn.addEventListener('click', () => void sender.switchCamera());
  stopBtn.addEventListener('click', () => {
    sender.close();
    void wake?.release().catch(() => undefined);
    wake = null;
  });

  // O que está saindo de fato, a cada segundo (resolução e quadros enviados).
  setInterval(async () => {
    if (sender.state !== 'transmitindo') return;
    const s = await sender.sending();
    if (!s || sender.state !== 'transmitindo') return;
    const limit = s.limit === 'bandwidth' ? ' · Wi-Fi limitando' : s.limit === 'cpu' ? ' · celular sem fôlego (feche outros apps)' : '';
    stats.textContent = s.w ? `${s.w} x ${s.h} · ${Math.round(s.fps)} quadros/s enviados${limit}` : 'Começando a mandar...';
  }, 1000);

  document.addEventListener('visibilitychange', () => {
    if (document.visibilityState !== 'visible') return;
    // Em segundo plano o celular pode desligar a câmera e soltar a tela: liga de novo.
    void sender.recoverCamera();
    void keepAwake();
  });
  window.addEventListener('pagehide', () => sender.close());
  render();
}
