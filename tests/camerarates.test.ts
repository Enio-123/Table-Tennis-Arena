import { describe, expect, it } from 'vitest';
import { cameraChip, rateIssue, rateMessage, type CameraRates } from '../src/vision/cameraRates';
import { exposureFor, type CameraMode, type ExposureRange } from '../src/vision/CameraManager';
import { Keep30, type ExposureCamera } from '../src/vision/Keep30';

const R = (o: Partial<CameraRates>): CameraRates => ({ source: 30, mode: 30, page: 30, analyzed: 30, latencyMs: 26, ...o });

describe('onde os quadros da câmera se perdem', () => {
  it('tudo bem: 30 da câmera, 30 analisados', () => {
    expect(rateIssue(R({}))).toBeNull();
    expect(rateMessage(R({}))).toBeNull();
    expect(cameraChip(R({}))).toBe('Câmera 30 fps · 26 ms');
  });

  it('câmera em 15 de 30 (pouca luz): avisa e mostra o modo no indicador', () => {
    const r = R({ source: 15, page: 15, analyzed: 15 });
    expect(rateIssue(r)).toBe('escuro');
    expect(cameraChip(r)).toBe('Câmera 15 de 30 fps · 26 ms');
    expect(rateMessage(r)).toContain('Câmera em 15 de 30 quadros/s: está escuro para ela');
    expect(rateMessage(r)).toContain('Manter 30 quadros');
    expect(rateMessage({ ...r, keep30: 'testando' })).toContain('travando a exposição');
    expect(rateMessage({ ...r, keep30: 'sem-controle' })).toContain('não deixa travar');
    expect(rateMessage({ ...r, keep30: 'escuro-demais' })).toContain('escura demais');
  });

  it('câmera do celular: indicador "Celular" e avisos de Wi-Fi ou de luz, sem falar em travar exposição', () => {
    expect(cameraChip(R({ phone: true }))).toBe('Celular 30 fps · 26 ms');
    const wifi = R({ phone: true, source: 14, mode: 30, page: 14, analyzed: 14, keep30: 'sem-controle' });
    expect(cameraChip(wifi)).toBe('Celular 14 de 30 fps · 26 ms');
    expect(rateMessage(wifi)).toBe('Chegam só 14 dos 30 quadros/s do celular: aproxime o celular do roteador (Wi-Fi de 5 GHz se tiver) e feche outros apps nele');
    expect(rateMessage(wifi)).not.toContain('exposição');
    const dark = R({ phone: true, source: 15, mode: 15, page: 15, analyzed: 15 });
    expect(rateMessage(dark)).toContain('câmera do celular está em 15 quadros/s (pouca luz)');
    expect(rateMessage(R({ phone: true, source: 12, mode: 0, page: 12, analyzed: 12 }))).toContain('Chegam só 12 quadros/s do celular');
  });

  it('a câmera só oferece 15 (modo lento) é outro aviso', () => {
    const r = R({ source: 15, mode: 15, page: 15, analyzed: 15 });
    expect(rateIssue(r)).toBe('modo');
    expect(rateMessage(r)).toContain('só oferece 15 quadros/s');
    expect(cameraChip(r)).toBe('Câmera 15 fps · 26 ms');
  });

  it('sem saber o modo, poucos quadros da câmera = pouca luz (aviso antigo)', () => {
    expect(rateMessage(R({ source: 14, mode: 0, page: 14, analyzed: 14 }))).toContain('Câmera mandando só 14 quadros/s (pouca luz)');
  });

  it('a página não pega todos (computador ocupado) e a análise lenta são separados', () => {
    expect(rateIssue(R({ page: 18, analyzed: 18 }))).toBe('pagina');
    expect(rateMessage(R({ page: 18, analyzed: 18 }))).toContain('só está pegando 18 dos 30');
    const slow = R({ analyzed: 12 });
    expect(rateIssue(slow)).toBe('analise');
    expect(rateMessage(slow)).toContain('Análise lenta (12 quadros/s)');
    expect(cameraChip(slow)).toBe('Câmera 30 fps · análise 12/s');
  });
});

describe('tempo de exposição que cabe em um quadro', () => {
  it('30 quadros: um pouco abaixo de 33 ms (unidade de 100 µs), respeitando a faixa e o passo', () => {
    expect(exposureFor(30, { min: 1, max: 5000, step: 0 })).toBeCloseTo(316.7, 1);
    expect(exposureFor(30, { min: 10, max: 5000, step: 5 })).toBe(315);
    expect(exposureFor(30, { min: 10, max: 100, step: 5 })).toBe(100);
    expect(exposureFor(30, { min: 400, max: 5000, step: 0 })).toBe(400);
  });
});

class FakeCam implements ExposureCamera {
  state = 'ao-vivo';
  mode: CameraMode | null = { width: 1280, height: 720, frameRate: 30 };
  sourceFps = 15;
  exposureMode: string | null = 'continuous';
  range: ExposureRange | null = { min: 1, max: 5000, step: 0 };
  locks: number[] = [];
  unlocks = 0;
  /** Quadros depois de travar (simula a câmera respondendo). */
  fpsWhenLocked = 30;
  exposureRange(): ExposureRange | null {
    return this.range;
  }
  async lockExposure(fps: number): Promise<number> {
    this.locks.push(fps);
    this.sourceFps = this.fpsWhenLocked;
    return 316;
  }
  async unlockExposure(): Promise<void> {
    this.unlocks++;
    this.sourceFps = 15;
  }
}

async function run(k: Keep30, from: number, to: number, luma: (t: number) => { t: number; mean: number } | null = () => null): Promise<void> {
  for (let t = from; t <= to + 1e-9; t += 0.5) await k.tick(t, luma(t));
}

describe('Manter 30 quadros com pouca luz', () => {
  it('desligado: nunca mexe na câmera', async () => {
    const cam = new FakeCam();
    const k = new Keep30(cam);
    await run(k, 0, 10);
    expect(k.state).toBe('desligado');
    expect(cam.locks).toEqual([]);
  });

  it('câmera em 15 de 30 por 3 s: trava, mede 30 e imagem clara -> fica travada', async () => {
    const cam = new FakeCam();
    const k = new Keep30(cam);
    k.enabled = true;
    k.reset();
    await run(k, 0, 2.5);
    expect(cam.locks).toEqual([]);
    await run(k, 3, 3);
    expect(cam.locks).toEqual([30]);
    expect(k.state).toBe('testando');
    expect(k.wantsLuma(4.5)).toBe(true);
    await run(k, 3.5, 6, (t) => (t >= 4.5 ? { t: 4.5, mean: 90 } : null));
    expect(k.state).toBe('travada');
    expect(k.before).toBe(15);
    expect(k.after).toBe(30);
    expect(cam.unlocks).toBe(0);
  });

  it('travou e os quadros não subiram: destrava (sem-ganho)', async () => {
    const cam = new FakeCam();
    cam.fpsWhenLocked = 15;
    const k = new Keep30(cam);
    k.enabled = true;
    k.reset();
    await run(k, 0, 8, (t) => ({ t, mean: 90 }));
    expect(cam.locks.length).toBe(1);
    expect(cam.unlocks).toBe(1);
    expect(k.state).toBe('sem-ganho');
  });

  it('travou, quadros subiram, mas a imagem ficou escura demais: destrava', async () => {
    const cam = new FakeCam();
    const k = new Keep30(cam);
    k.enabled = true;
    k.reset();
    await run(k, 0, 8, (t) => ({ t, mean: 25 }));
    expect(cam.unlocks).toBe(1);
    expect(k.state).toBe('escuro-demais');
  });

  it('sem medida de brilho: aceita pelos quadros depois de esperar', async () => {
    const cam = new FakeCam();
    const k = new Keep30(cam);
    k.enabled = true;
    k.reset();
    await run(k, 0, 5);
    expect(k.state).toBe('testando');
    await run(k, 5.5, 8);
    expect(k.state).toBe('travada');
  });

  it('câmera sem controle de exposição, modo de 15, ou queda curta: não trava', async () => {
    const noCtl = new FakeCam();
    noCtl.range = null;
    const a = new Keep30(noCtl);
    a.enabled = true;
    a.reset();
    await run(a, 0, 6);
    expect(a.state).toBe('sem-controle');
    expect(noCtl.locks).toEqual([]);

    const userManual = new FakeCam();
    userManual.exposureMode = 'manual';
    const m = new Keep30(userManual);
    m.enabled = true;
    m.reset();
    await run(m, 0, 6);
    expect(m.state).toBe('ja-manual');
    expect(userManual.locks).toEqual([]);
    expect(rateMessage(R({ source: 15, page: 15, analyzed: 15, keep30: 'ja-manual' }))).toContain('ajustada em outro programa');

    const slowMode = new FakeCam();
    slowMode.mode = { width: 1280, height: 720, frameRate: 15 };
    const b = new Keep30(slowMode);
    b.enabled = true;
    b.reset();
    await run(b, 0, 10);
    expect(b.state).toBe('observando');
    expect(slowMode.locks).toEqual([]);

    const dip = new FakeCam();
    const c = new Keep30(dip);
    c.enabled = true;
    c.reset();
    await run(c, 0, 2);
    dip.sourceFps = 30;
    await run(c, 2.5, 4);
    dip.sourceFps = 15;
    await run(c, 4.5, 6.5);
    expect(dip.locks).toEqual([]);
  });

  it('desligar a opção com a exposição travada devolve o automático', async () => {
    const cam = new FakeCam();
    const k = new Keep30(cam);
    k.enabled = true;
    k.reset();
    await run(k, 0, 8, (t) => ({ t, mean: 90 }));
    expect(k.state).toBe('travada');
    k.enabled = false;
    await k.tick(9, null);
    expect(cam.unlocks).toBe(1);
    expect(k.state).toBe('desligado');
  });
});
