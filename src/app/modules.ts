import type { App, AppModules } from './App';
import { VisionSystem, type PhoneVideo } from '../vision/VisionSystem';
import { PHONE_CAMERA_ID } from '../vision/CameraManager';
import { PhoneCamHost } from '../net/PhoneCam';
import { makeSignal } from '../net/config';
import { pairPhone } from '../ui/phonePairing';
import { CameraDriver } from '../game/drivers/CameraDriver';
import { openCalibration } from '../ui/calibrationScreen';
import { openRooms } from '../ui/roomsScreen';
import { keep30Text } from '../vision/cameraRates';
import type { CameraSmooth, Settings } from './Settings';
import type { SmoothMode } from '../game/drivers/Smoother2D';

/** Opção das Configurações -> desenho entre quadros no modo 2D. */
const SMOOTH: Record<CameraSmooth, SmoothMode> = { equilibrado: 'auto', liso: 'interpolacao', rapido: 'previsao' };

/** O vídeo do celular como câmera do jogo (o que a câmera do celular prometeu vem da mensagem dele). */
function phoneVideo(host: PhoneCamHost): PhoneVideo {
  return {
    stream: host.stream!,
    label: () => (host.info ? `Câmera do celular (${host.info.facing === 'user' ? 'frontal' : 'traseira'})` : 'Câmera do celular'),
    mode: () => {
      const i = host.info;
      return i ? { width: i.w, height: i.h, frameRate: i.fps } : null;
    },
  };
}

/**
 * Liga a câmera (um único VisionSystem para calibração e partidas), a
 * calibração e as salas online ao aplicativo. A câmera só fica ligada na
 * calibração e nas partidas com câmera; ao sair, ela é desligada.
 */
export function createModules(app: App): AppModules {
  let vision: VisionSystem | null = null;
  let phoneHost: PhoneCamHost | null = null;

  /**
   * Câmera do celular: uma conexão por página, aberta na primeira vez que o
   * celular é escolhido. Continua ligada entre calibração e partidas (o
   * celular não precisa parear de novo); se cair, o jogo mostra o motivo e
   * volta a analisar sozinho quando o celular reconectar.
   */
  const getPhoneHost = () => {
    if (phoneHost) return phoneHost;
    const host = new PhoneCamHost(() => makeSignal());
    phoneHost = host;
    (window as unknown as { __ttaPhone?: PhoneCamHost }).__ttaPhone = host;
    host.onChange(() => {
      const v = vision;
      if (!v || phoneHost !== host || !v.camera.isExternal) return;
      if (host.state === 'ao-vivo' && host.stream) {
        if (v.camera.stream !== host.stream) void v.attachPhone(phoneVideo(host)).catch(() => undefined);
      } else if ((host.state === 'caiu' || host.state === 'erro') && v.camera.state !== 'erro') {
        v.camera.failExternal(host.error ?? 'O vídeo do celular parou.');
      }
    });
    return host;
  };
  /** Trocou para uma webcam: avisa o celular para parar. */
  const closePhone = () => {
    phoneHost?.close(true);
    phoneHost = null;
  };

  const getVision = () => {
    if (!vision) {
      vision = new VisionSystem();
      (window as unknown as { __ttaVision?: VisionSystem }).__ttaVision = vision;
      const v = vision;
      v.phone = {
        connect: async () => {
          const host = getPhoneHost();
          await pairPhone(host);
          return phoneVideo(host);
        },
      };
      // Fechando a página com a exposição travada: devolve a automática à câmera.
      // O celular não recebe aviso: ele espera e volta sozinho quando o jogo abrir de novo.
      window.addEventListener('pagehide', () => {
        v.camera.releaseOnUnload();
        phoneHost?.close(false);
      });
    }
    return vision;
  };

  /**
   * Câmera escolhida: a das Configurações ou, sem escolha, a da calibração (a
   * do celular só quando escolhida de propósito: "Câmera padrão" é a webcam).
   */
  const chosenCamera = (s: Settings, v: VisionSystem): string => {
    const id = s.cameraId || (v.profile.cameraId !== PHONE_CAMERA_ID ? v.profile.cameraId : '');
    if (id !== PHONE_CAMERA_ID) closePhone();
    return id;
  };

  return {
    cameraFactory: () => {
      const v = getVision();
      if (!v.calibrated) return null;
      return (game) => {
        const s = app.settings.get();
        v.reach = s.reach;
        v.keep30.enabled = s.keep30Auto;
        v.motion.handedness = s.handedness;
        const d = new CameraDriver(v, game.predictor, game.solver, {
          handedness: s.handedness,
          preview: s.cameraPreview,
          mode: s.cameraMode === '3d' ? '3d' : '2d',
          smooth: SMOOTH[s.cameraSmooth] ?? 'auto',
        });
        v.start(chosenCamera(s, v)).catch((err: Error) => {
          d.failure = err.message;
        });
        const dispose = d.dispose.bind(d);
        d.dispose = () => {
          dispose();
          v.stop();
        };
        return d;
      };
    },
    isCalibrated: () => getVision().calibrated,
    cameraStats: () => {
      const v = vision;
      if (!v || v.camera.state !== 'ao-vivo') return null;
      const m = v.camera.mode;
      const modo = m ? `${m.width}x${m.height} a ${Math.round(m.frameRate)}` : '?';
      const phone = v.camera.isExternal;
      const exp = phone ? 'no celular' : keep30Text(v.keep30.state);
      return `${phone ? 'celular' : 'câmera'} ${modo}  chegam ${Math.round(v.camera.sourceFps)}  página ${Math.round(v.camera.fps)}\nanálise ${Math.round(v.processedFps)}/s  ${Math.round(v.latencyMs)} ms  exposição ${exp}  cópia ${v.grabMode}`;
    },
    showCalibration: (a, then) => {
      const v = getVision();
      v.keep30.enabled = a.settings.get().keep30Auto;
      a.scenePaused = true;
      openCalibration(v, {
        mount: (el) => a.mount(el),
        addFrameHook: (fn) => {
          a.frameHooks.add(fn);
          return () => a.frameHooks.delete(fn);
        },
        cameraId: () => chosenCamera(a.settings.get(), v),
        setCameraId: (id) => a.settings.set('cameraId', id),
        heightCm: () => v.profile.heightCm,
        onDone: (saved) => {
          a.scenePaused = false;
          if (saved && then) {
            then();
            return;
          }
          v.stop();
          if (saved) a.toast('Calibração salva. Agora é só jogar com a câmera.');
          a.showMenu();
        },
        playWithMouse: () => {
          a.scenePaused = false;
          v.stop();
          a.useMouse();
        },
      });
    },
    showRooms: (a) => openRooms(a),
    listCameras: () => getVision().camera.listDevices(),
  };
}
