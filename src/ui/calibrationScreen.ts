import { h, silver } from './dom';
import { CalibrationEngine, PHONE_CAMERA_INSTR, STEPS, type CameraInfo, type StepEval } from '../vision/CalibrationEngine';
import type { VisionSystem } from '../vision/VisionSystem';
import { saveProfile } from '../vision/profile';
import { PHONE_CAMERA_ID } from '../vision/CameraManager';
import { drawPreview } from './preview';

export interface CalibrationHost {
  mount(el: HTMLElement): void;
  addFrameHook(fn: (dt: number) => void): () => void;
  cameraId(): string;
  setCameraId(id: string): void;
  heightCm(): number;
  onDone(saved: boolean): void;
  playWithMouse(): void;
}

/** Tela de calibração: passo a passo à esquerda, imagem da câmera com marcações à direita. */
export function openCalibration(vision: VisionSystem, host: CalibrationHost): void {
  const engine = new CalibrationEngine(vision.calibrated ? vision.profile : null);
  engine.setHeight(vision.calibrated ? vision.profile.heightCm : host.heightCm());
  vision.setProfile(engine.profile, vision.calibrated);

  const canvas = h('canvas', { width: 960, height: 540, 'aria-label': 'Imagem da câmera com o rastreamento' });
  const preview = h('div', { class: 'preview' }, canvas);
  // Qual câmera está em uso, com a troca entre webcam e celular logo abaixo da imagem.
  const onPhone = () => host.cameraId() === PHONE_CAMERA_ID;
  const camName = h('span', { class: 'cam-name' });
  const switchBtn = h('button', { class: 'mini-btn' }, h('span', {}, onPhone() ? 'Usar a webcam' : 'Usar o celular como câmera'));
  const camBar = h('div', { class: 'cam-bar' }, camName, switchBtn);
  const ctx = canvas.getContext('2d')!;
  const bars = h('div', { class: 'steps', 'aria-hidden': 'true' });
  const title = h('h3', {});
  const instr = h('p', { class: 'instr' });
  const extra = h('div', {});
  const measures = h('div', { class: 'measures' });
  const verdict = h('div', { class: 'verdict wait' });
  const meter = h('div', { class: 'meter' }, h('i', {}));
  const body = h('div', { class: 'calib-body' }, bars, title, instr, extra, measures, verdict, meter);

  const btn = (label: string, fn: () => void) => {
    const b = h('button', { class: 'btn' }, h('span', {}, label));
    b.addEventListener('click', fn);
    return b;
  };
  const prevBtn = btn('Passo anterior', () => {
    engine.go(engine.index - 1);
    render();
  });
  const skipBtn = btn('Pular', () => {
    engine.skip();
    render();
  });
  const redoBtn = btn('Refazer', () => {
    engine.go(engine.index);
    render();
  });
  const nextBtn = h('button', { class: 'btn-main' }, h('span', { class: 'lbl' }, 'PRÓXIMO'));
  nextBtn.style.width = '260px';
  nextBtn.addEventListener('click', () => {
    if (engine.index === STEPS.length - 1) finish();
    else {
      engine.next();
      render();
    }
  });
  const actions = h('div', { class: 'actions', style: 'flex-wrap:wrap' }, nextBtn, prevBtn, skipBtn, redoBtn);
  const back = h('button', { class: 'back-btn' }, h('span', {}, 'VOLTAR'));
  let closed = false;
  /** Abre a calibração de novo (outra câmera ou nova tentativa), sem voltar ao menu. */
  const reopen = () => {
    if (closed) return;
    closed = true;
    unhook();
    vision.listeners.delete(onTrack);
    openCalibration(vision, host);
  };
  const switchCamera = () => {
    host.setCameraId(onPhone() ? '' : PHONE_CAMERA_ID);
    reopen();
  };
  switchBtn.addEventListener('click', switchCamera);
  const close = (saved: boolean) => {
    if (closed) return;
    closed = true;
    unhook();
    vision.listeners.delete(onTrack);
    host.onDone(saved);
  };
  back.addEventListener('click', () => close(false));
  const screen = h('div', { class: 'screen sub calib dim' }, h('div', { class: 'head' }, back, h('h2', {}, silver('Calibração'))), h('div', { class: 'body' }, body), preview, camBar, actions);
  screen.addEventListener('keydown', (e) => {
    if (e.key === 'Escape') close(false);
  });
  host.mount(screen);

  let last: StepEval | null = null;
  const camInfo = (): CameraInfo => ({
    width: vision.camera.width,
    height: vision.camera.height,
    fps: vision.camera.fps,
    processedFps: vision.processedFps,
    latencyMs: vision.latencyMs,
    delegate: vision.delegate ?? '',
    label: vision.camera.label,
    id: vision.camera.deviceId,
    poseModel: vision.poseModel ?? '',
    sourceFps: vision.camera.sourceFps,
    modeW: vision.camera.mode?.width,
    modeH: vision.camera.mode?.height,
    modeFps: vision.camera.mode?.frameRate,
    keep30: vision.keep30.state,
    phone: vision.camera.isExternal,
    grab: vision.grabMode,
  });

  function render(): void {
    const st = engine.step;
    bars.replaceChildren(
      ...STEPS.map((s, i) => {
        const r = engine.results[s.id];
        const cls = i === engine.index ? 'cur' : r === 'ok' || r === 'aviso' ? 'done' : r === 'falhou' ? 'fail' : '';
        return h('i', { class: cls, title: s.title });
      }),
    );
    title.textContent = `${engine.index + 1}/${STEPS.length} · ${st.title}${st.required ? '' : ' (opcional)'}`;
    instr.textContent = st.id === 'camera' && onPhone() ? PHONE_CAMERA_INSTR : st.instr;
    extra.replaceChildren();
    if (st.id === 'altura') {
      const input = h('input', { class: 'text-input', type: 'number', min: 120, max: 220, value: engine.heightCm, 'aria-label': 'Altura em centímetros' });
      input.addEventListener('change', () => {
        engine.setHeight(Number(input.value));
        host.setCameraId(host.cameraId());
      });
      extra.append(h('div', { class: 'field', style: 'margin-bottom:12px' }, input, h('output', {}, 'cm')));
    }
    skipBtn.style.display = st.required ? 'none' : '';
    (prevBtn as HTMLButtonElement).disabled = engine.index === 0;
    const lbl = nextBtn.querySelector('.lbl')!;
    lbl.textContent = engine.index === STEPS.length - 1 ? 'CONCLUIR' : 'PRÓXIMO';
    updateEval(last);
  }

  function updateEval(ev: StepEval | null): void {
    const st = engine.step;
    const res = engine.results[st.id];
    const passed = res === 'ok' || res === 'aviso';
    if (ev) {
      measures.replaceChildren(...ev.measures.flatMap(([k, v]) => [h('span', { class: 'm' }, k), h('span', { class: 'mv' }, v)]));
      verdict.className = `verdict ${ev.status === 'ok' ? 'ok' : ev.status === 'falhou' ? 'bad' : ev.status === 'aviso' ? 'wait' : 'wait'}`;
      verdict.replaceChildren(h('span', { class: `dot ${ev.status === 'ok' ? 'ok' : ev.status === 'falhou' ? 'bad' : ev.status === 'aviso' ? 'warn' : 'busy'}` }), ev.message);
      (meter.firstChild as HTMLElement).style.width = `${Math.round(ev.progress * 100)}%`;
    }
    const lastStep = engine.index === STEPS.length - 1;
    nextBtn.disabled = lastStep ? !engine.canFinish() && !passed : !passed && st.required;
    if (lastStep && !engine.canFinish()) {
      verdict.append(h('span', { style: 'display:block;margin-top:6px;color:#ff9aa4' }, ` Falta aprovar: ${engine.missingRequired().join(', ')}.`));
    }
  }

  function finish(): void {
    if (!engine.canFinish()) return;
    const prof = engine.finish(camInfo());
    saveProfile(prof);
    vision.setProfile(prof, true);
    host.setCameraId(prof.cameraId);
    close(true);
  }

  const onTrack = () => {
    if (closed) return;
    const ev = engine.feed(vision.latest, camInfo(), performance.now() / 1000);
    last = ev;
    const wants = engine.wants();
    if (Object.keys(wants).length) void vision.request(wants);
    updateEval(ev);
  };
  vision.listeners.add(onTrack);
  let camText = '';
  const unhook = host.addFrameHook(() => {
    const live = vision.camera.state === 'ao-vivo';
    const t = live
      ? `Câmera: ${vision.camera.label || 'padrão do sistema'}${vision.camera.missingId ? ' (a câmera salva não está ligada; usando esta)' : ''}`
      : onPhone()
        ? 'Câmera: celular (QR code)'
        : 'Câmera: abrindo...';
    if (t !== camText) camName.textContent = camText = t;
    drawPreview(ctx, vision.camera.state === 'ao-vivo' ? vision.camera.video : null, vision.latest, { box: engine.step.box, paddleWrist: engine.profile.paddleWrist });
  });

  render();
  verdict.replaceChildren(h('span', { class: 'dot busy' }), 'Abrindo a câmera e carregando os modelos de visão...');
  vision
    .start(host.cameraId())
    .then(() => {
      const wants = engine.wants();
      if (Object.keys(wants).length) void vision.request(wants);
    })
    .catch((err: Error) => {
      verdict.className = 'verdict bad';
      const phoneNow = onPhone();
      const retry = btn(phoneNow ? 'Mostrar o QR de novo' : 'Tentar de novo', reopen);
      // Sem webcam (ou ela falhou): o celular é a outra câmera; com o celular, a webcam.
      const other = btn(phoneNow ? 'Usar a webcam' : 'Usar o celular', switchCamera);
      const mouse = btn('Jogar com o mouse', () => {
        close(false);
        host.playWithMouse();
      });
      verdict.replaceChildren(h('span', { class: 'dot bad' }), err.message);
      extra.replaceChildren(h('div', { style: 'display:flex;flex-wrap:wrap;gap:10px;margin:10px 0' }, retry, other, mouse));
    });
}
