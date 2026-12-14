import { App } from './App';
import { createModules } from './modules';

/** Mostra um erro que impede o jogo de abrir (sem esconder o motivo). */
export function fatal(message: string): void {
  const uiRoot = document.getElementById('ui') as HTMLElement;
  document.getElementById('fade')?.classList.add('out');
  const box = document.createElement('div');
  box.className = 'error-box';
  box.setAttribute('role', 'alert');
  box.innerHTML = '<h3>Não foi possível iniciar o jogo</h3>';
  const p = document.createElement('p');
  p.textContent = message;
  box.append(p);
  uiRoot.replaceChildren(box);
}

/** Abre o jogo 3D (menu, partidas, câmera). */
export function bootGame(): void {
  const canvas = document.getElementById('arena') as HTMLCanvasElement;
  const uiRoot = document.getElementById('ui') as HTMLElement;
  const fade = document.getElementById('fade') as HTMLElement;
  let app: App | null = null;
  try {
    app = new App(canvas, uiRoot, fade);
  } catch (err) {
    console.error(err);
    fatal('Este navegador não conseguiu iniciar o WebGL. Atualize o navegador ou ative a aceleração de hardware nas configurações.');
  }
  if (app) {
    app.modules = createModules(app);
    void app.boot();
    // Acesso para os testes automáticos de ponta a ponta.
    (window as unknown as { __tta?: App }).__tta = app;
  }
}
