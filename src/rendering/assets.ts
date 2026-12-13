import * as THREE from 'three';
import { GLTFLoader, type GLTF } from 'three/examples/jsm/loaders/GLTFLoader.js';

/**
 * Carrega um modelo. Arquivos .json trazem o GLB em base64 (formato aceito
 * por qualquer hospedagem estática, inclusive a prévia); o GLB é decodificado
 * e lido sem novas requisições.
 */
export async function loadModel(url: string): Promise<GLTF> {
  const loader = new GLTFLoader();
  if (!url.endsWith('.json')) return loader.loadAsync(url);
  const res = await fetch(url);
  if (!res.ok) throw new Error(`HTTP ${res.status} ao baixar ${url}`);
  const pack = (await res.json()) as { format: string; data: string };
  if (pack.format !== 'glb-base64') throw new Error(`Formato de modelo desconhecido: ${pack.format}`);
  const bin = atob(pack.data);
  const bytes = new Uint8Array(bin.length);
  for (let i = 0; i < bin.length; i++) bytes[i] = bin.charCodeAt(i);
  return loader.parseAsync(bytes.buffer, '');
}

/** Cache simples de modelos já carregados (mesma URL = mesma promessa). */
const cache = new Map<string, Promise<GLTF>>();
export function loadModelCached(url: string): Promise<GLTF> {
  let p = cache.get(url);
  if (!p) {
    p = loadModel(url);
    cache.set(url, p);
  }
  return p;
}

export function disposeObject(o: THREE.Object3D): void {
  o.traverse((c) => {
    const m = c as THREE.Mesh;
    if (m.isMesh) {
      m.geometry.dispose();
      const mats = Array.isArray(m.material) ? m.material : [m.material];
      for (const mat of mats) mat.dispose();
    }
  });
}
