import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/** Vídeo falso: guarda o aviso de quadro novo para o teste chamar. */
class FakeVideo {
  playsInline = false;
  muted = false;
  autoplay = false;
  srcObject: unknown = null;
  videoWidth = 1280;
  videoHeight = 720;
  currentTime = 0;
  rvfc: ((now: number, meta: { presentedFrames?: number; captureTime?: number }) => void) | null = null;
  async play(): Promise<void> {}
  addEventListener(): void {}
  requestVideoFrameCallback(cb: FakeVideo['rvfc']): number {
    this.rvfc = cb;
    return 1;
  }
}

class FakeTrack {
  applied: MediaTrackConstraints[] = [];
  stopped = false;
  constructor(
    private settings: Record<string, unknown>,
    private caps: Record<string, unknown> = {},
  ) {}
  getSettings() {
    return this.settings;
  }
  getCapabilities() {
    return this.caps;
  }
  async applyConstraints(c: MediaTrackConstraints): Promise<void> {
    this.applied.push(c);
  }
  stop() {
    this.stopped = true;
  }
  addEventListener(): void {}
  get label() {
    return 'Webcam falsa';
  }
}

function fakeStream(track: FakeTrack) {
  return { getVideoTracks: () => [track], getTracks: () => [track] } as unknown as MediaStream;
}

let store: Map<string, string>;
let video: FakeVideo;

beforeEach(() => {
  video = new FakeVideo();
  store = new Map();
  vi.stubGlobal('document', { createElement: () => video });
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
  vi.stubGlobal('window', { isSecureContext: true });
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  vi.stubGlobal('requestAnimationFrame', () => 0);
});

afterEach(() => {
  vi.unstubAllGlobals();
});

function stubGum(impl: (c: MediaStreamConstraints) => Promise<MediaStream>) {
  const calls: MediaStreamConstraints[] = [];
  vi.stubGlobal('navigator', { mediaDevices: { getUserMedia: (c: MediaStreamConstraints) => (calls.push(c), impl(c)) } });
  return calls;
}

describe('CameraManager: pedido à câmera e quadros medidos', () => {
  it('pede primeiro um modo de pelo menos 24 quadros; sem ele, volta ao pedido antigo', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const track = new FakeTrack({ width: 1280, height: 720, frameRate: 15 });
    const calls = stubGum(async (c) => {
      const v = c.video as MediaTrackConstraints;
      if ((v.frameRate as ConstrainDoubleRange)?.min) throw Object.assign(new Error('x'), { name: 'OverconstrainedError' });
      return fakeStream(track);
    });
    const cam = new CameraManager();
    await cam.start();
    expect(calls.length).toBe(2);
    expect((calls[0].video as MediaTrackConstraints).frameRate).toEqual({ min: 24, ideal: 60 });
    expect((calls[1].video as MediaTrackConstraints).frameRate).toEqual({ ideal: 60 });
    expect(cam.state).toBe('ao-vivo');
    expect(cam.mode).toEqual({ width: 1280, height: 720, frameRate: 15 });
  });

  it('câmera que aceita 24+: fica no primeiro pedido (com o aparelho escolhido)', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const track = new FakeTrack({ width: 960, height: 540, frameRate: 30 });
    const calls = stubGum(async () => fakeStream(track));
    const cam = new CameraManager();
    await cam.start('abc');
    expect(calls.length).toBe(1);
    expect((calls[0].video as MediaTrackConstraints).deviceId).toEqual({ exact: 'abc' });
    expect(cam.mode?.frameRate).toBe(30);
  });

  it('câmera salva não está ligada: abre a padrão do sistema em vez de dizer que não há câmera', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const track = new FakeTrack({ width: 1280, height: 720, frameRate: 30 });
    const calls = stubGum(async (c) => {
      const v = c.video as MediaTrackConstraints;
      if (v && typeof v === 'object' && v.deviceId) throw Object.assign(new Error('x'), { name: 'OverconstrainedError' });
      return fakeStream(track);
    });
    const cam = new CameraManager();
    await cam.start('webcam-que-sumiu');
    expect(cam.state).toBe('ao-vivo');
    expect(cam.missingId).toBe('webcam-que-sumiu');
    // Tentou os 3 pedidos com a câmera salva e depois abriu a padrão (primeiro pedido, sem aparelho).
    expect(calls.length).toBe(4);
    expect((calls[3].video as MediaTrackConstraints).deviceId).toBeUndefined();
    // Sem câmera nenhuma: aí sim avisa, oferecendo o celular.
    stubGum(async () => {
      throw Object.assign(new Error('x'), { name: 'NotFoundError' });
    });
    const none = new CameraManager();
    await expect(none.start('webcam-que-sumiu')).rejects.toThrow('use o celular como câmera');
    expect(none.state).toBe('erro');
  });

  it('erro que não é de modo (permissão) não tenta de novo e vira mensagem clara', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const calls = stubGum(async () => {
      throw Object.assign(new Error('negado'), { name: 'NotAllowedError' });
    });
    const cam = new CameraManager();
    await expect(cam.start()).rejects.toThrow('bloqueou a câmera');
    expect(calls.length).toBe(1);
    expect(cam.state).toBe('erro');
  });

  it('mede os quadros da câmera pelo contador do vídeo, mesmo quando a página pega menos', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    stubGum(async () => fakeStream(new FakeTrack({ width: 1280, height: 720, frameRate: 30 })));
    const cam = new CameraManager();
    await cam.start();
    // Página ocupada: um aviso a cada 50 ms (20/s), mas a câmera entregou 1,5 quadro nesse tempo (30/s).
    for (let i = 0; i <= 40; i++) video.rvfc!(1000 + i * 50, { presentedFrames: Math.round(i * 1.5) });
    expect(cam.fps).toBeCloseTo(20, 0);
    expect(cam.sourceFps).toBeGreaterThan(29);
    expect(cam.sourceFps).toBeLessThan(31);
  });

  it('trava e destrava a exposição pelo navegador, e destrava sozinho se a página fechou travada', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const caps = { exposureMode: ['manual', 'continuous'], exposureTime: { min: 1, max: 5000, step: 0 } };
    const track = new FakeTrack({ width: 1280, height: 720, frameRate: 30 }, caps);
    stubGum(async () => fakeStream(track));
    const cam = new CameraManager();
    await cam.start();
    expect(cam.exposureRange()).toEqual({ min: 1, max: 5000, step: 0 });
    const v = await cam.lockExposure(30);
    expect(v).toBeCloseTo(316.7, 1);
    const last = track.applied[track.applied.length - 1] as MediaTrackConstraints & { advanced: Record<string, unknown>[] };
    expect(last.advanced[0]).toEqual({ exposureMode: 'manual', exposureTime: v });
    // O pedido de modo continua o mesmo (não troca de resolução ao mexer na exposição).
    expect(last.frameRate).toEqual({ min: 24, ideal: 60 });
    expect(store.get('tta.camera.exposicaoTravada')).toBe('1');
    await cam.unlockExposure();
    expect((track.applied[track.applied.length - 1] as { advanced: Record<string, unknown>[] }).advanced[0]).toEqual({ exposureMode: 'continuous' });
    expect(store.has('tta.camera.exposicaoTravada')).toBe(false);

    // A página fechou travada: na próxima abertura, devolve o automático antes de tudo.
    store.set('tta.camera.exposicaoTravada', '1');
    const track2 = new FakeTrack({ width: 1280, height: 720, frameRate: 30 }, caps);
    stubGum(async () => fakeStream(track2));
    const cam2 = new CameraManager();
    await cam2.start();
    expect((track2.applied[0] as { advanced: Record<string, unknown>[] }).advanced[0]).toEqual({ exposureMode: 'continuous' });
    expect(store.has('tta.camera.exposicaoTravada')).toBe(false);
    expect(cam2.exposureLocked).toBe(false);
  });

  it('destravar confere a câmera: se ela continuar no manual, tenta do jeito obrigatório', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const caps = { exposureMode: ['manual', 'continuous'], exposureTime: { min: 1, max: 5000, step: 0 } };
    const settings: Record<string, unknown> = { width: 1280, height: 720, frameRate: 30, exposureMode: 'continuous' };
    const track = new FakeTrack(settings, caps);
    // Esta câmera ignora o pedido "advanced" de voltar ao automático e só aceita o obrigatório.
    track.applyConstraints = async (c: MediaTrackConstraints & { advanced?: Record<string, unknown>[]; exposureMode?: string }) => {
      track.applied.push(c);
      if (c.advanced?.[0]?.exposureMode === 'manual') settings.exposureMode = 'manual';
      if (c.exposureMode === 'continuous') settings.exposureMode = 'continuous';
    };
    stubGum(async () => fakeStream(track));
    const cam = new CameraManager();
    await cam.start();
    await cam.lockExposure(30);
    expect(cam.exposureMode).toBe('manual');
    await cam.unlockExposure();
    expect(cam.exposureMode).toBe('continuous');
    expect(store.has('tta.camera.exposicaoTravada')).toBe(false);
    // Câmera que não sai do manual de jeito nenhum: a marca fica para a próxima abertura tentar de novo.
    track.applyConstraints = async (c: MediaTrackConstraints) => {
      track.applied.push(c);
      settings.exposureMode = 'manual';
    };
    await cam.lockExposure(30);
    await cam.unlockExposure();
    expect(store.get('tta.camera.exposicaoTravada')).toBe('1');
  });

  it('vídeo do celular: entra como câmera, informa o que o celular prometeu e não é parado ao trocar', async () => {
    const { CameraManager, PHONE_CAMERA_ID } = await import('../src/vision/CameraManager');
    const caps = { exposureMode: ['manual', 'continuous'], exposureTime: { min: 1, max: 5000, step: 0 } };
    const track = new FakeTrack({ width: 640, height: 360 }, caps);
    const cam = new CameraManager();
    await cam.startExternal(fakeStream(track), () => 'Câmera do celular (traseira)', () => ({ width: 1280, height: 720, frameRate: 60 }));
    expect(cam.state).toBe('ao-vivo');
    expect(cam.isExternal).toBe(true);
    expect(cam.deviceId).toBe(PHONE_CAMERA_ID);
    expect(cam.label).toBe('Câmera do celular (traseira)');
    expect(cam.mode).toEqual({ width: 1280, height: 720, frameRate: 60 });
    // A exposição é do celular: o PC não oferece travar.
    expect(cam.exposureRange()).toBeNull();
    expect(cam.exposureMode).toBeNull();
    // Caiu: mostra o motivo e continua sendo a câmera do celular (para voltar sozinho).
    cam.failExternal('A conexão com o celular caiu.');
    expect(cam.state).toBe('erro');
    expect(cam.error).toBe('A conexão com o celular caiu.');
    expect(cam.isExternal).toBe(true);
    // Voltou e depois o jogo largou a câmera: a trilha do celular segue viva (conexão para a próxima partida).
    await cam.startExternal(fakeStream(track), () => 'Câmera do celular (traseira)', () => null);
    cam.stop();
    expect(track.stopped).toBe(false);
    expect(cam.isExternal).toBe(false);
  });

  it('a hora dos quadros nunca volta (a hora de captura do vídeo da rede oscila) e nota o vídeo parado', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    const cam = new CameraManager();
    let now = 5000;
    vi.spyOn(performance, 'now').mockImplementation(() => now);
    await cam.startExternal(fakeStream(new FakeTrack({ width: 1280, height: 720 })), () => 'Celular', () => null);
    const times: number[] = [];
    cam.onFrame((t) => times.push(t));
    const capture = [4900, 4933, 4920, 4966, 4960, 5000];
    for (let i = 0; i < capture.length; i++) {
      now = 5000 + i * 33;
      video.rvfc!(now, { captureTime: capture[i], presentedFrames: i });
    }
    for (let i = 1; i < times.length; i++) expect(times[i]).toBeGreaterThan(times[i - 1]);
    expect(cam.frameAgeMs).toBe(0);
    now += 2000;
    expect(cam.frameAgeMs).toBe(2000);
    vi.restoreAllMocks();
  });

  it('sem controle de exposição: não oferece travar', async () => {
    const { CameraManager } = await import('../src/vision/CameraManager');
    stubGum(async () => fakeStream(new FakeTrack({ width: 1280, height: 720, frameRate: 30 }, { exposureMode: ['continuous'] })));
    const cam = new CameraManager();
    await cam.start();
    expect(cam.exposureRange()).toBeNull();
    await expect(cam.lockExposure(30)).rejects.toThrow('não deixa');
  });
});
