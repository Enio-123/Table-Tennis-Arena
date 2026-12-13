import type { App, AppModules } from './App';
import { VisionSystem } from '../vision/VisionSystem';
import { CameraDriver } from '../game/drivers/CameraDriver';
import { openCalibration } from '../ui/calibrationScreen';
import { openRooms } from '../ui/roomsScreen';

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
        v.motion.handedness = s.handedness;
        const d = new CameraDriver(v, game.predictor, game.solver, { handedness: s.handedness, preview: s.cameraPreview, mode: s.cameraMode === '3d' ? '3d' : '2d' });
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
    showCalibration: (a, then) => {
      const v = getVision();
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
