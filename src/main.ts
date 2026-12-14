import './ui/style.css';

/**
 * Duas páginas no mesmo endereço: o jogo (padrão) e, com ?celular=CÓDIGO, a
 * câmera do celular aberta pelo QR code. Cada uma carrega só o que usa: a do
 * celular não baixa o jogo 3D.
 */
function failed(err: unknown): void {
  console.error(err);
  document.getElementById('fade')?.classList.add('out');
  const box = document.createElement('div');
  box.className = 'error-box';
  box.setAttribute('role', 'alert');
  box.innerHTML = '<h3>Não foi possível abrir</h3><p>A página não terminou de carregar. Verifique a internet e recarregue.</p>';
  document.getElementById('ui')?.replaceChildren(box);
}

const phoneCode = new URLSearchParams(location.search).get('celular');
if (phoneCode !== null) {
  import('./phone/phoneSender').then((m) => m.startPhonePage(phoneCode), failed);
} else {
  import('./app/boot').then((m) => m.bootGame(), failed);
}
