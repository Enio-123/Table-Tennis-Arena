import qrcode from 'qrcode-generator';
import { h, silver } from './dom';
import type { PhoneCamHost } from '../net/PhoneCam';

const SVG = 'http://www.w3.org/2000/svg';

/** QR code em SVG (quadrados nítidos, margem branca de 4 módulos para qualquer leitor). */
export function qrSvg(text: string, label: string): SVGSVGElement {
  const qr = qrcode(0, 'M');
  qr.addData(text);
  qr.make();
  const n = qr.getModuleCount();
  const m = 4;
  let d = '';
  for (let r = 0; r < n; r++) {
    for (let c = 0; c < n; c++) if (qr.isDark(r, c)) d += `M${c + m} ${r + m}h1v1h-1z`;
  }
  const svg = document.createElementNS(SVG, 'svg');
  svg.setAttribute('viewBox', `0 0 ${n + 2 * m} ${n + 2 * m}`);
  svg.setAttribute('shape-rendering', 'crispEdges');
  svg.setAttribute('role', 'img');
  svg.setAttribute('aria-label', label);
  const bg = document.createElementNS(SVG, 'rect');
  bg.setAttribute('width', '100%');
  bg.setAttribute('height', '100%');
  bg.setAttribute('fill', '#fff');
  const path = document.createElementNS(SVG, 'path');
  path.setAttribute('d', d);
  path.setAttribute('fill', '#000');
  svg.append(bg, path);
  return svg;
}

/** Erro de quem desiste do pareamento (a tela de origem mostra as outras saídas). */
export const PAIRING_CANCELLED = 'Câmera do celular cancelada. Escolha outra câmera ou tente de novo.';

/**
 * Tela do QR code: fica por cima de tudo até o vídeo do celular chegar ao PC.
 * Resolve quando o celular está ao vivo; rejeita se o jogador cancelar. Os
 * erros (rede, conexão direta, versão) aparecem na própria tela, e o QR
 * continua valendo para tentar de novo no celular.
 */
export function pairPhone(host: PhoneCamHost): Promise<void> {
  if (host.state === 'ao-vivo' && host.stream) return Promise.resolve();
  return new Promise<void>((resolve, reject) => {
    const url = host.url;
    const status = h('div', { class: 'pair-status', role: 'status', 'aria-live': 'polite' });
    const copyBtn = h('button', { class: 'btn' }, h('span', {}, 'Copiar link'));
    const cancelBtn = h('button', { class: 'btn' }, h('span', {}, 'Cancelar'));
    const link = h('p', { class: 'pair-link' }, url);
    const step = (n: number, text: string) => h('li', {}, h('b', {}, String(n)), h('span', {}, text));
    const panel = h(
      'div',
      { class: 'pair-panel' },
      h('div', { class: 'pair-qr' }, qrSvg(url, `QR code do link da câmera do celular, código ${host.code}`), h('p', { class: 'pair-code' }, 'Código ', h('b', {}, host.code))),
      h(
        'div',
        { class: 'pair-body' },
        h('h2', { id: 'pair-title' }, silver('Câmera do celular')),
        h('p', { class: 'pair-lead' }, 'Aponte a câmera do celular para o QR code e abra o link. O vídeo vai direto do celular para o PC pelo Wi-Fi.'),
        h(
          'ol',
          { class: 'pair-steps' },
          step(1, 'Celular e PC no mesmo Wi-Fi (o celular fora dos dados móveis).'),
          step(2, 'No celular, toque em "Ligar câmera" e permita a câmera.'),
          step(3, 'Deite o celular de lado, firme, a uns 2 m de você: a imagem precisa mostrar você da cintura para cima e o espaço da raquete.'),
        ),
        status,
        h('div', { class: 'pair-actions' }, copyBtn, cancelBtn),
        link,
        h('p', { class: 'pair-note' }, 'Primeira vez com o celular? Faça a calibração com ele: a cor da raquete muda de uma câmera para outra.'),
      ),
    );
    const root = h('div', { class: 'pair-overlay', role: 'dialog', 'aria-modal': 'true', 'aria-labelledby': 'pair-title' }, panel);

    let finished = false;
    const finish = () => {
      finished = true;
      unsub();
      root.remove();
    };
    const render = () => {
      if (finished) return;
      if (host.state === 'ao-vivo' && host.stream) {
        finish();
        resolve();
        return;
      }
      let dot = 'busy';
      let text = 'Abrindo...';
      switch (host.state) {
        case 'aguardando':
          text = 'Esperando o celular abrir o link...';
          break;
        case 'conectando':
          text = 'Celular encontrado. Ligando o vídeo...';
          break;
        case 'caiu':
        case 'erro':
          dot = 'bad';
          text = host.error ?? 'O celular não conectou.';
          break;
        default:
          break;
      }
      status.className = `pair-status ${dot === 'bad' ? 'bad' : 'wait'}`;
      status.replaceChildren(h('span', { class: `dot ${dot}` }), h('span', {}, text));
    };
    const unsub = host.onChange(render);
    copyBtn.addEventListener('click', () => {
      const done = (ok: boolean) => {
        const lbl = copyBtn.querySelector('span');
        if (lbl) lbl.textContent = ok ? 'Link copiado' : 'Copie o link abaixo';
      };
      if (navigator.clipboard?.writeText) navigator.clipboard.writeText(url).then(() => done(true), () => done(false));
      else done(false);
    });
    cancelBtn.addEventListener('click', () => {
      if (finished) return;
      finish();
      reject(new Error(PAIRING_CANCELLED));
    });
    root.addEventListener('keydown', (e) => {
      if (e.key === 'Escape') {
        e.stopPropagation();
        cancelBtn.click();
      }
    });
    document.body.append(root);
    render();
    cancelBtn.focus();
    host.open().catch(() => render());
  });
}
