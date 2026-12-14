import type { App, AppModules } from './App';
import { VisionSystem } from '../vision/VisionSystem';
import { CameraDriver } from '../game/drivers/CameraDriver';
import { openCalibration } from '../ui/calibrationScreen';
import { openRooms } from '../ui/roomsScreen';
import { keep30Text } from '../vision/cameraRates';
import type { CameraSmooth } from './Settings';
import type { SmoothMode } from '../game/drivers/Smoother2D';

/** Opção das Configurações -> desenho entre quadros no modo 2D. */
const SMOOTH: Record<CameraSmooth, SmoothMode> = { equilibrado: 'auto', liso: 'interpolacao', rapido: 'previsao' };

/**
 * Liga a câmera (um único VisionSystem para calibração e partidas), a
 * calibração e as salas online ao aplicativo. A câmera só fica ligada na
 * calibração e nas partidas com câmera; ao sair, ela é desligada.
 */
export function createModules(app: App): AppModules {
  let vision: VisionSystem | null = null;
  const getVision = () => {
    if (!vision) {
      vision = new VisionSystem();
      (window as unknown as { __ttaVision?: VisionSystem }).__ttaVision = vision;
      const v = vision;
      // Fechando a página com a exposição travada: devolve a automática à câmera.
      window.addEventListener('pagehide', () => v.camera.releaseOnUnload());
    }
    return vision;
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
        v.start(s.cameraId || v.profile.cameraId).catch((err: Error) => {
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
      return `câmera ${modo}  chegam ${Math.round(v.camera.sourceFps)}  página ${Math.round(v.camera.fps)}\nanálise ${Math.round(v.processedFps)}/s  ${Math.round(v.latencyMs)} ms  exposição ${keep30Text(v.keep30.state)}`;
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
        cameraId: () => a.settings.get().cameraId || v.profile.cameraId,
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
