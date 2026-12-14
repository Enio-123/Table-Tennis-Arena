import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

/**
 * Câmera virtual (app de webcam do celular) cujo quadro a cópia direta lê
 * escuro, com a imagem perfeita na tela: o jogo testa copiar pelo canvas e
 * fica com o jeito em que a análise enxerga a imagem.
 */
let store: Map<string, string>;

beforeEach(() => {
  store = new Map();
  vi.stubGlobal('document', { createElement: () => ({ playsInline: false, muted: false, autoplay: false, srcObject: null, videoWidth: 0, videoHeight: 0, addEventListener() {} }) });
  vi.stubGlobal('localStorage', { getItem: (k: string) => store.get(k) ?? null, setItem: (k: string, v: string) => void store.set(k, v), removeItem: (k: string) => void store.delete(k) });
});

afterEach(() => vi.unstubAllGlobals());

async function vision(luma: (mode: string) => number) {
  const { VisionSystem } = await import('../src/vision/VisionSystem');
  const v = new VisionSystem();
  const seen: string[] = [];
  (v as unknown as { request: () => Promise<unknown> }).request = async () => {
    seen.push(v.grabMode);
    return { luma: { mean: luma(v.grabMode), std: 40 } };
  };
  return { v, seen };
}

describe('cópia dos quadros para a análise', () => {
  it('cópia direta enxerga preto e o canvas enxerga a imagem: fica com o canvas e lembra da câmera', async () => {
    const { v, seen } = await vision((m) => (m === 'direto' ? 3 : 118));
    await v.checkGrab();
    expect(v.grabMode).toBe('canvas');
    expect(v.grabTest).toEqual({ direto: 3, canvas: 118, kept: 'canvas' });
    expect(seen).toEqual(['direto', 'canvas', 'canvas']);
    expect(JSON.parse(store.get('tta.camera.copia') ?? '{}')).toEqual({ '': 'canvas' });
  });

  it('quarto escuro de verdade (os dois jeitos escuros): não troca, e o aviso de luz continua valendo', async () => {
    const { v } = await vision(() => 22);
    await v.checkGrab();
    expect(v.grabMode).toBe('direto');
    expect(v.grabTest).toEqual({ direto: 22, canvas: 22, kept: 'direto' });
    expect(store.has('tta.camera.copia')).toBe(false);
  });

  it('imagem clara: nem testa', async () => {
    const { v, seen } = await vision(() => 120);
    await v.checkGrab();
    expect(v.grabMode).toBe('direto');
    expect(v.grabTest).toBeNull();
    expect(seen).toEqual(['direto']);
  });
});
